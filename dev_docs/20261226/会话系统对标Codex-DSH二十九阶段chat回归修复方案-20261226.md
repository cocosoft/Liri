# Liri 会话系统对标 Codex / DSH 二十九阶段 chat 回归修复记录（Phase 29，2026-12-26）

**Goal:** 修复 app `tests/chat` + `tests/http` 回归中的 4 个失败用例，确保会话启动恢复与工具失败分型测试与当前实现一致。

**Spec / 结果:**
- `bootstrap.ts` 在 DSH 对标 auto-resume 恢复时读取 `getSessionGateway().getSession(...)`；测试注入的精简网关无此方法 ⇒ 加 `typeof getSession === 'function'` 容错降级（无元数据默认 resume），不阻断启动恢复；
- `toolFailureKindWiring.test.ts` 的 `permission_denied` 源码计数断言过期：当前 ToolExecutionService 6 + toolPreflight 3（含 sidechat 只读守卫/不可信来源）+ permissionGate 3 = 12，更新断言并记录口径。

## 执行记录
| 任务 | 状态 | 提交 | 验证 |
|---|---|---|---|
| ChatBootstrap 容错 + failureKind 计数对齐 | done | 6ad183d0b | chat/http 全量 2568 pass；app typecheck 通过 |
