# kernel TtlCache/SessionCache TTL NaN 修复方案

- Issue: [#1045](https://github.com/cocosoft/Liri/issues/1045) `[bug][kernel] TtlCache/SessionCache 的 ttlMs 为 NaN 时 expiresAt 变 NaN，缓存条目永不过期`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/spi/CacheService.ts`
  - `packages/kernel/src/core/cache/SessionCache.ts`
  - `packages/kernel/tests/TtlCache.test.ts`
  - `packages/kernel/tests/SessionCache.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `ttlMs: NaN` 条目永不过期 | `expiresAt = Date.now() + NaN = NaN`；`Date.now() > NaN` 恒 false |
| 默认 TTL 为 NaN 时所有条目永久存活 | 构造期直接保存 `defaultTtlMs` / `options.ttlMs`，未做 NaN 回退 |
| 与容量边界归一化语义不一致 | TTL 非法值未归一化 |

**成功标准**：单条 `set(..., NaN)` 与构造默认 TTL 为 NaN 时回退各自默认 TTL（TtlCache 300_000ms；SessionCache 5 分钟）；合法正数 TTL、Infinity（永不过期）与负数（立即过期）现有行为不变；容量/undefined 命中语义不变。

## 2. 实施原则

- `TtlCache` 构造：`defaultTtlMs` 为 NaN 时回退 `300_000`；`set()` 中 `ttlMs ?? defaultTtlMs` 为 NaN 时回退 `this.defaultTtlMs`；
- `SessionCache` 构造：`options.ttlMs` 为 NaN 时回退 `SESSION_CACHE_TTL_MS`；`set()` 中单条 `ttlMs ?? this.options.ttlMs` 为 NaN 时回退 `this.options.ttlMs`；
- 不改变 get/has 过期判定与容量淘汰逻辑；
- TDD：先写失败回归测试确认 RED。

## 3. 任务分解

### Task 1（RED）：新增 NaN TTL 回归测试

- `TtlCache.test.ts`：stub `Date.now`（try/finally 恢复）：
  - `new TtlCache(10, 1000).set('k','v',NaN)` 初值可命中，推进 1500ms 后 `has=false`、`get=null`；
  - `new TtlCache(10, NaN).set('k','v')` 初值可命中，推进 300_001ms 后 `has=false`；
- `SessionCache.test.ts`：stub `Date.now`：
  - `new SessionCache({ttlMs:NaN}).set('s','k','v')` 推进 5 分钟+1ms 后 `has=false`；
  - `new SessionCache({ttlMs:1000}).set('s','k','v',NaN)` 推进 1500ms 后 `has=false`、`get=undefined`。

先运行对应测试文件确认 RED。

### Task 2（GREEN）：TTL 归一化回退

按实施原则修改 `CacheService.ts` 与 `SessionCache.ts`。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #1045`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖 TtlCache 单条/默认与 SessionCache 单条/默认 NaN TTL；
- 既有容量上限/无缓存/undefined 命中/内存缓存用例不回归；
- 不改缓存公开签名与 get/has 语义。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 调用方用 NaN 期望永不过期 | NaN 非合法 TTL；永不过期语义应显式使用 Infinity（保持现有行为） |
| 负数 TTL | 保持现有立即过期语义（不归一化），避免破坏调用方逻辑 |
| 测试修改全局 Date.now | 每个用例 try/finally 恢复原始 Date.now，同步执行无并发干扰 |

## 6. 明确不做

- 不修改 `MemoryCache`（委托 TtlCache，自动受益）；
- 不调整 SessionCache 清理定时器间隔边界。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/spi/CacheService.ts` 与 `packages/kernel/src/core/cache/SessionCache.ts`：构造期与 set 期 TTL 为 NaN 时回退默认 TTL。
- 回归测试（`TtlCache.test.ts` / `SessionCache.test.ts`）各新增 1 例，覆盖单条与默认 NaN TTL 过期。
- 修复前 RED：推进时间后条目仍 has=true（永不过期）。
- 修复后验证：
  - `cd packages/kernel && bun test`：214 pass / 0 fail（30 files）
  - `cd packages/kernel && bun run typecheck`：通过
