# kernel MemoryCache null 值往返修复方案

- Issue: [#933](https://github.com/cocosoft/Liri/issues/933) `[bug][kernel] MemoryCache 缓存 null 值时 get 返回 undefined（与 has 不一致），因 null 被当作缺失哨兵`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/utils/Performance.ts`
  - `packages/kernel/tests/MemoryCache.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 缓存 `null` 后 `has===true` 但 `get===undefined` | `TtlCache.get()` 用 `null` 同时表示缺失/值与 `MemoryCache.get()` 的 `val ?? undefined` 把合法 null 值转为 undefined |
| `MemoryCache<string \| null>` 无法区分已缓存 null 与缺失 | 同上，读取语义丢失 |
| `set/get` 往返语义被破坏 | 未以 `has` 判断命中，而直接依赖 `get` 的 null 哨兵 |

**成功标准**：缓存 `null` 后 `has===true`、`get===null`；缺失/过期仍 `has===false`、`get===undefined`；`0`/`''`/`false` 等 falsy 值原样返回；TTL 过期清理语义不变。

## 2. 实施原则

- `MemoryCache.get(key)` 先 `this.cache.has(key)`（其内部会清理过期条目），命中则返回 `this.cache.get(key) as T`，否则返回 `undefined`；
- 不改 `TtlCache` 的既有公开契约（缺失返回 null）；
- TDD：先写失败回归测试确认 RED，再最小修复。

## 3. 任务分解

### Task 1（RED）：新增 MemoryCache 往返回归测试

新增 `packages/kernel/tests/MemoryCache.test.ts`：

1. `new MemoryCache<string | null>({ maxAge: 1000 })`：`set('k', null)` 后 `has('k')===true`、`get('k')===null`、`get('missing')===undefined`；
2. 缓存 `0` / `''` / `false` 均原样返回；
3. `set('exp', 'v', -1)` 立即过期后 `has('exp')===false`、`get('exp')===undefined`。

先运行 `cd packages/kernel && bun test tests/MemoryCache.test.ts` 确认 RED。

### Task 2（GREEN）：按 has 判定命中后再取值

修改 `Performance.ts` 中 `MemoryCache.get()`：

```ts
get(key: string): T | undefined {
  if (!this.cache.has(key)) return undefined;
  return this.cache.get(key) as T;
}
```

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #933`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖 null 值往返、falsy 值、过期清理；
- 既有 TtlCache/SessionCache/Performance 测试不回归；
- 不改 `MemoryCache` 其他方法（set/remove/clear/size/destroy）。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| `has` 与 `get` 两次查询间过期（同毫秒边界） | 同步调用无 await；即使边界到点 `get` 返回 null cast T，`has` 判定时未过期也属有效读取窗口 |
| `T` 不含 null 时 `get` 返回 null 的可能 | 仅在外部绕过类型写入 null 时发生；类型要求 `T` 可含 null 才返回 null，符合类型契约 |
| 性能 | 多一次 Map has 查询，O(1)，缓存访问可忽略 |

## 6. 明确不做

- 不改 `TtlCache.get()` 返回 null 的公开契约（兼容其它调用方）；
- 不重写 `MemoryCache` 为新的 Map 实现。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/utils/Performance.ts`：`MemoryCache.get` 改为先 `this.cache.has(key)` 判定命中再返回缓存值。
- 回归测试（`packages/kernel/tests/MemoryCache.test.ts`）新增 2 例，覆盖 null/falsy 值往返与过期清理。
- 修复前 RED：`set('k', null)` 后 `get('k')` 返回 undefined（期望 null）。
- 修复后验证：
  - `cd packages/kernel && bun test`：199 pass / 0 fail（27 files）
  - `cd packages/kernel && bun run typecheck`：通过
