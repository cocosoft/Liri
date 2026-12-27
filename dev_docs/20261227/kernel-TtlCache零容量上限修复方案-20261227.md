# kernel TtlCache 零容量上限修复方案

- Issue: [#702](https://github.com/cocosoft/Liri/issues/702) `[bug][kernel] TtlCache maxSize<=0 时仍写入条目，容量上限为 0 失效`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/spi/CacheService.ts`
  - `packages/kernel/tests/TtlCache.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `maxSize=0` 仍存储条目（size=1） | `set()` 在 `size >= maxSize` 时调用 `evict()`，但 `keysOrder` 为空时 `evict()` 不删除任何内容，随后仍 `cache.set()` |
| `maxSize` 为负/NaN 时行为异常 | 未归一化 `maxSize`；NaN 比较恒 false，永不淘汰 |
| 与「maxSize 最大条目数」契约不一致 | 缺少 `maxSize <= 0` 早退与构造期归一化 |

**成功标准**：`maxSize <= 0`（含非有限值归一后为 0）时 cache 不保存任何条目（`size=0`、`get=null`、`has=false`、`keysOrder` 为空）；正数容量保持既有 FIFO 淘汰、更新已有 key 不误淘汰语义。

## 2. 实施原则

- 构造期把 `maxSize` 归一为有限非负整数：`Number.isFinite ? Math.max(0, Math.floor) : 0`；
- `set()` 在容量 <=0 时直接返回；
- 不改 `get`/`has`/`delete`/`clear` 与 TTL 逻辑。

## 3. 任务分解

### Task 1（RED）：新增 TtlCache 回归测试

新增 `packages/kernel/tests/TtlCache.test.ts`：

1. `new TtlCache<string>(0)`：`set('k','v')` 后 `size()===0`、`get('k')===null`、`has('k')===false`；
2. `new TtlCache<string>(1)`：`set('a','1')`、`set('b','2')` 后 `size()===1`、`get('a')===null`、`get('b')==='2'`（FIFO 淘汰不回归）；
3. `new TtlCache<string>(Number.NaN)`：`set` 后不缓存（size=0）。

先运行 `cd packages/kernel && bun test tests/TtlCache.test.ts` 确认 RED。

### Task 2（GREEN）：归一化容量并早退

修改 `CacheService.ts`：

```ts
export class TtlCache<T = unknown> {
  private cache = new Map<string, TtlEntry<T>>();
  private keysOrder: string[] = [];
  private maxSize: number;

  constructor(
    maxSize: number = 1000,
    private defaultTtlMs: number = 300_000
  ) {
    this.maxSize = Number.isFinite(maxSize)
      ? Math.max(0, Math.floor(maxSize))
      : 0;
  }

  set(key: string, value: T, ttlMs?: number): void {
    if (this.maxSize <= 0) return;
    ...
  }
```

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #702`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖 maxSize=0、1、NaN；
- 既有 MemoryCache/Performance 等经 TtlCache 的调用不回归（默认 maxSize=1000）；
- 不改公开构造函数参数顺序与默认值。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 构造参数属性 `private maxSize` 被改为显式字段 | 保持构造函数签名 `(maxSize = 1000, defaultTtlMs = 300000)` 与属性名不变，仅归一化取值 |
| 非整数/NaN 容量 | 向下取整并钳制 ≥0；NaN/Infinity 归一为 0 不缓存，避免无界或异常 |
| 更新已有 key（正容量） | 保留既有 `if cache.has(key) delete` 后再容量检查逻辑，不受本次早退影响 |

## 6. 明确不做

- 不改 `MemoryCache` 的 maxSize 单位语义或清理策略；
- 不引入 LRU/定时清理。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/spi/CacheService.ts`：构造期归一化 `maxSize`（有限非负整数，否则 0），`set()` 在 `maxSize <= 0` 时直接返回。
- 回归测试（`packages/kernel/tests/TtlCache.test.ts`）新增 1 例覆盖 maxSize=0/1/NaN。
- 修复前 RED：`maxSize=0` 时 `size()` 返回 1（期望 0）。
- 修复后验证：
  - `cd packages/kernel && bun test`：185 pass / 0 fail（24 files）
  - `cd packages/kernel && bun run typecheck`：通过
