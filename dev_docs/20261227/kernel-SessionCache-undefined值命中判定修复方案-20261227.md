# kernel SessionCache undefined 值命中判定修复方案

- Issue: [#690](https://github.com/cocosoft/Liri/issues/690) `[bug][kernel] SessionCache 将 undefined 缓存值误判为不存在：has 返回 false 且 getOrSet 重复执行 factory`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/cache/SessionCache.ts`
  - `packages/kernel/tests/SessionCache.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 已缓存 `undefined` 时 `has()` 返回 false | `has()` 用 `this.get(...) !== undefined`（按值而非条目存在性判断） |
| 已缓存 `undefined` 时 `getOrSet()` 重复执行 factory | `getOrSet()` 用 `existing !== undefined` 判断命中 |
| 与 `has()` 文档契约不一致 | 文档为「判断指定缓存项是否存在且未过期」，存在 undefined 值也是已存在 |

**成功标准**：缓存条目存在且未过期即视为命中（即使 value 为 `undefined`）；`has` 返回 true、`get` 返回 undefined、`getOrSet` 直接返回已缓存值不调用 factory；未命中/过期时仍正确执行 factory、写入缓存并清理过期条目/空 session。

## 2. 实施原则

- 抽私有 `getEntry(sessionId, key): CacheEntry<T> | undefined` 统一命中与过期清理逻辑（get/has/getOrSet 复用，避免三处重复）。
- 不改 `set` 的容量淘汰/更新语义（#498 已修）与公开签名。
- TDD：先写失败回归测试确认 RED，再做最小修复。

## 3. 任务分解

### Task 1（RED）：新增 undefined 值回归测试

在 `packages/kernel/tests/SessionCache.test.ts` 新增：

1. `cache.set('s','k', undefined)` 后 `has('s','k') === true`、`get('s','k') === undefined`；
2. 已存在 undefined 值时 `getOrSet('s','k', factory)` 返回 undefined 且 `factory` 调用次数为 0；
3. 空缓存 `getOrSet('s','k', factory)` 两次：factory 只调用一次（返回值 undefined 被缓存）。

先运行 `cd packages/kernel && bun test tests/SessionCache.test.ts` 确认 RED。

### Task 2（GREEN）：按条目存在性判定

修改 `SessionCache.ts`：

- 新增私有 `getEntry`：取 session entry，过期则删除并回收空 session，返回 entry 或 undefined；
- `get()`：`return this.getEntry(sessionId, key)?.value;`
- `has()`：`return this.getEntry(sessionId, key) !== undefined;`
- `getOrSet()`：先 `const entry = this.getEntry(sessionId, key); if (entry) return entry.value;` 再 factory/set。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #690`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖已存在 undefined 值命中与首次写入 undefined 后再次命中；
- 既有容量更新不误淘汰、新增 FIFO 淘汰用例不回归；
- 不改 `getOrSet` 返回类型与 TTL 语义。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| `get()` 仍返回 `undefined` 表示值，调用方无法区分缺失与值为 undefined | 与 `Map`/泛型 T 的既有行为一致；需要存在性判断请用 `has()`（现语义正确） |
| 过期清理逻辑变化 | 统一到 `getEntry`，与既有 `get()` 清理条件（`Date.now() > expiresAt`）完全一致 |

## 6. 明确不做

- 不改变 `SessionCache` 的 TTL 精度（同一毫秒边界行为）与上限淘汰策略；
- 不改 `packages/infra` 中同名 `SessionCache` 类。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/cache/SessionCache.ts`：新增 `getEntry` 统一命中/过期清理，`get`/`has`/`getOrSet` 均按条目存在性判断。
- 回归测试（`packages/kernel/tests/SessionCache.test.ts`）新增 1 例，覆盖 undefined 值 `has`/`getOrSet` 命中与首次缓存。
- 修复前 RED：`has` 对已缓存 undefined 返回 false。
- 修复后验证：
  - `cd packages/kernel && bun test`：183 pass / 0 fail（23 files）
  - `cd packages/kernel && bun run typecheck`：通过
