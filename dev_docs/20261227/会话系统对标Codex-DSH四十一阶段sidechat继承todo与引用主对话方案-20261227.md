# 会话系统对标 Codex/DSH 四十一阶段 sidechat 继承 todo 与引用主对话方案

**Goal:** 推进两个较大的对标差距（GitHub feature issues #74、#75）：
1. sidechat fork 清理继承 todo 任务卡（对齐 DSH `fork.ts` `dropInheritedState`；plan/goal 已核实不继承）；
2. sidechat 助手回复支持「引用到主对话」（对齐 DSH `sidechat.insert`），并消除切会话后 composer 插入竞态。

**Architecture:**
- #74：`sideChatPolicy` 新增 `buildSideChatTodoCleanupEvents(prefixEvents)`，生成同 title/planId 的空任务卡 `assistant/todo`；legacy/kernel fork 清理事件序列同时追加队列取消与 todo 清理；`TaskCard` 对 `tasks.length===0` 返回 null；普通 fork 不清理。
- #75：`composerBridge` 支持目标 sessionId 暂存与按会话消费；新增纯函数 `buildSideChatParentQuote`；ChatMessage 在 sidechat 助手消息操作栏新增「引用到主对话」，切换父会话并写入引用块。

## Tasks

### Task 1（Issue #74）：sidechat 继承 todo 清理
- [x] 写 RED 测试：纯函数返回清空任务卡事件；legacy sidechat fork 追加清理且普通 fork 保留；kernel seed 可追加 todo postSeedEvents；TaskCard 空任务返回 null。
- [x] 实现 policy + legacy/kernel 双链接线 + TaskCard 空卡隐藏。
- [x] GREEN + 后端/客户端相关测试 + typecheck + 门禁。

### Task 2（Issue #75）：sidechat 引用到主对话
- [x] 写 RED 测试：`buildSideChatParentQuote` 引用格式/空内容/截断；composerBridge 按 session 暂存与匹配会话消费；组件接线断言/行为。
- [x] 实现 helper + session-aware composerBridge + ChatInput 注册 sessionId + ChatMessage 动作。
- [x] GREEN + client typecheck/build + 相关回归。

## 执行记录

| 任务 | 状态 | 提交 | 验证 |
|---|---|---|---|
| Task 1（#74）sidechat 继承 todo 清理 | done | 见紧随提交 | sessionSideChatInheritedTodo 3 pass + inheritedQueue/policy/kernelFork 14 pass；app/service typecheck 通过；TaskCard 空任务卡隐藏 |
| Task 2（#75）sidechat 引用到主对话 | done | 见紧随提交 | sideChatParentQuote 5 pass（含 composerBridge 按 session 暂存 + ChatMessage 接线）；browserWindow/i18n 回归通过；client typecheck/build 通过 |
| 回归与门禁 | done | — | 后端 17 tests、客户端 20 tests + TaskCard 回归；error-handling/complexity 门禁通过 |
| 交付 | done | — | 推送 origin/main；关闭 GitHub issues #74/#75；运行 worktree 同步并重启 daemon 验证 health 200 |
