# 会话系统对标 Codex/DSH 三十九阶段 sidechat 继承队列清理方案

**Goal:** 修复 Issue #63：sidechat fork 复制父会话事件前缀时继承了 `context/steering` queued 输入，导致 `ReActToolLoop.collectDurableSteering` 在侧会话首轮消费父会话排队输入（DSH `fork.ts` 对应 `agent.inbox.clear()`）。

**Architecture:**
- 在 `sideChatPolicy` 增加纯函数 `buildSideChatQueueCleanupEvents(prefixEvents)`：从父前缀 `deriveSessionInputQueue` 取 queued 项，生成 `context/steering status:'canceled'` 清理事件；
- legacy fork：复制/同构校验/开放 turn closer 之后，向子日志追加清理事件，失败回滚子会话；
- kernel fork：`seedKernelFork` 增加可选 `postSeedEvents` 参数（只追加，不计入 copied），`SessionGatewayKernelFork` / `kernelRuntimeProvider` / gateway 透传清理事件；
- 普通 fork 不追加清理事件，保持原有语义。

## Tasks

### Task 1：Issue #63 sidechat 继承输入队列清理
- [x] 写 RED 测试：清理事件纯函数、legacy sidechat fork 取消继承队列而普通 fork 保留、`seedKernelFork` 追加 postSeedEvents 且 copied 只计前缀。
- [x] 实现 `buildSideChatQueueCleanupEvents` + 双链接线。
- [x] GREEN：14 tests（sideChatInheritedQueue + sideChatPolicy + kernelFork）+ app/service typecheck + 门禁。

## 执行记录

| 任务 | 状态 | 提交 | 验证 |
|---|---|---|---|
| Task 1（#63） | done | 见紧随提交 | sideChatInheritedQueue 3 pass；sideChatPolicy 6 pass；kernelFork 5 pass；app/service typecheck 通过；error-handling/complexity 门禁通过 |
| 交付 | done | — | 推送 origin/main；关闭 GitHub issue #63；运行 worktree 同步并重启 daemon 验证 health 200 |
