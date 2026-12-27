# kernel SessionCache 更新已有 key 误淘汰修复方案

- Issue: [#498](https://github.com/cocosoft/Liri/issues/498) `[bug][kernel] SessionCache.set 在容量上限更新已有 key 时误淘汰最旧的其他缓存项`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/cache/SessionCache.ts`
  - `packages/kernel/tests/SessionCache.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 会话达到 `maxEntriesPerSession` 后更新已有 key，会误删最旧的其他缓存项 | `set()` 在检查容量时未判断 `session.has(key)`，无条件执行 `if (session.size >= max) 删除 oldestKey` |
| 更新后会话条目数少于上限 | 同上：已有 key 覆盖不会增加条目数，却先删了一条无关 key |

**成功标准**：更新已有 key 不触发淘汰、不影响会话内其他条目；仅新增 key 且已达上限时按 FIFO 淘汰最旧 key；原有 TTL 过期、清理、`getOrSet` 语义不变。

## 2. 实施原则

- 根因修复放在 `SessionCache.set()` 的容量检查：仅 `!session.has(key)` 时执行淘汰。
- 不改变公开 API、不改变「淘汰最旧（插入序）key」的既有上限行为。
- TDD：先写失败回归测试确认 RED，再做最小修复。

## 3. 任务分解

### Task 1（RED）：新增 SessionCache 回归测试

新增 `packages/kernel/tests/SessionCache.test.ts`：

1. `maxEntriesPerSession=2`，set `a`、`b` 后再次 set `b`（更新已有 key）：`a` 仍在、`b` 为新值、`sessionSize` 保持 2；
2. 同配置下新增第 3 个 key `c`：最旧 `a` 被淘汰、`b`/`c` 保留、`sessionSize` 为 2；
3. 更新已有 key 后 TTL/取值正常（可用显式 `ttlMs` 与短等待或仅验证值；避免不稳定定时断言）。

先运行 `cd packages/kernel && bun test tests/SessionCache.test.ts` 确认 RED。

### Task 2（GREEN）：仅新增条目时淘汰

修改 `SessionCache.set()`：

```ts
if (!session.has(key) && session.size >= this.options.maxEntriesPerSession) {
  const oldestKey = session.keys().next().value;
  if (oldestKey !== undefined) session.delete(oldestKey);
}
```

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #498`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖「更新已有 key 不误淘汰」「新增 key 仍 FIFO 淘汰」；
- 内核既有 149 条测试不回归；
- 不改动其他缓存/会话模块。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 更新已有 key 后是否应刷新其插入序 | 本缓存按插入序淘汰且 `get()` 不刷新顺序，行为保持一致；刷新顺序超出本次缺陷范围 |
| `maxEntriesPerSession<=0` 边界 | 不在本次范围，保持既有行为，避免扩大改动面 |

## 6. 明确不做

- 不改 `getOrSet` / `has` 对 `undefined` 值的判定语义；
- 不重构 `SessionCache` 为 LRU，不触碰 `packages/infra` 中同名类。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/cache/SessionCache.ts`：仅新增 key 且达到容量上限时淘汰最旧条目。
- 回归测试（`packages/kernel/tests/SessionCache.test.ts`）新增用例覆盖更新已有 key 不误淘汰、新增 key 仍按 FIFO 淘汰。
- 修复前 RED：新增用例失败（更新 `b` 后 `a` 被误删、`sessionSize` 变为 1）。
- 修复后验证：
  - `cd packages/kernel && bun test`：151 pass / 0 fail（16 files）
  - `cd packages/kernel && bun run typecheck`：通过
