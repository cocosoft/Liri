# kernel SessionCache 零容量上限修复方案

- Issue: [#728](https://github.com/cocosoft/Liri/issues/728) `[bug][kernel] SessionCache maxEntriesPerSession<=0 时仍写入条目，容量上限 0 失效`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/cache/SessionCache.ts`
  - `packages/kernel/tests/SessionCache.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `maxEntriesPerSession=0` 时仍存储条目（size=1） | `set()` 在容量检查时 `session.size >= max` 成立但空 session 无 oldestKey 可删，随后仍 `session.set` 写入 |
| 负数/NaN 容量行为异常 | 未归一化 `maxEntriesPerSession`；负数同样触发空淘汰后写入，NaN 比较恒 false 永不淘汰 |
| 与 `TtlCache` 零容量边界语义不一致 | 缺少构造期归一化与 `<=0` 早退 |

**成功标准**：`maxEntriesPerSession <= 0`（含非有限值归一为 0）时 `set` 不创建/不写入条目（`sessionSize=0`、`get=undefined`、`has=false`）；正容量保持更新已有 key 不误淘汰、新增 key 达上限 FIFO 淘汰、TTL/undefined 值命中语义不变。

## 2. 实施原则

- 构造期将 `maxEntriesPerSession` 归一为有限非负整数（非有限值归 0）；
- `set()` 开头容量 `<= 0` 直接返回；
- 不改 `get`/`has`/`getEntry`/`getOrSet`/`getEntry` 清理逻辑。

## 3. 任务分解

### Task 1（RED）：新增零容量回归测试

在 `packages/kernel/tests/SessionCache.test.ts` 新增用例：

- `maxEntriesPerSession: 0`：`set('s','a',1)` 后 `sessionSize('s')===0`、`get('s','a')===undefined`、`has('s','a')===false`；
- `-1` 与 `Number.NaN` 同样不缓存；
- 既有容量更新/FIFO/undefined 值命中用例保持通过。

先运行 `cd packages/kernel && bun test tests/SessionCache.test.ts` 确认 RED。

### Task 2（GREEN）：归一化容量并早退

修改 `SessionCache.ts`：

```ts
const rawMaxEntries =
  options.maxEntriesPerSession ?? SESSION_CACHE_MAX_ENTRIES;
this.options = {
  ttlMs: options.ttlMs ?? SESSION_CACHE_TTL_MS,
  maxEntriesPerSession: Number.isFinite(rawMaxEntries)
    ? Math.max(0, Math.floor(rawMaxEntries))
    : 0,
  cleanupIntervalMs:
    options.cleanupIntervalMs ?? DEFAULT_CLEANUP_INTERVAL,
};
...
set(...): void {
  if (this.options.maxEntriesPerSession <= 0) return;
  ...
}
```

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #728`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖 maxEntriesPerSession=0/-1/NaN；
- 既有正容量更新不误淘汰、新增 FIFO 淘汰、undefined 值命中用例不回归；
- 不改 `SessionCache` 公开签名与 TTL 默认值。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 非整数容量（如 2.5） | `Math.floor` 向下取整为 2，与整数条目上限语义一致 |
| `NaN`/`Infinity` 容量 | 归一为 0，不缓存条目，避免无界或异常容量 |
| 现有默认容量 500 | 缺省路径与原先逐字一致（500 有限正整数） |

## 6. 明确不做

- 不改 `SessionCache` 的 TTL 过期精度与 `cleanupTimer` 逻辑；
- 不改 `packages/infra` 中同名 `SessionCache` 类。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/cache/SessionCache.ts`：构造期归一化 `maxEntriesPerSession`（有限非负整数，否则 0），`set()` 在容量 <=0 时直接返回。
- 回归测试（`packages/kernel/tests/SessionCache.test.ts`）新增 1 例，覆盖 0/-1/NaN 零容量边界。
- 修复前 RED：`maxEntriesPerSession=0` 时 `set` 后 `sessionSize` 为 1（期望 0）。
- 修复后验证：
  - `cd packages/kernel && bun test`：190 pass / 0 fail（26 files）
  - `cd packages/kernel && bun run typecheck`：通过
