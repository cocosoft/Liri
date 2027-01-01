# 并行会话与隔离整体解决方案（对标 DSH / Codex 修订版）

> 日期：2027-01-01（v2，对标分析后修订）
> 关联问题：#2826（切换/新建会话中止在飞任务）、#2684、#2690、#2701、#2748、#2823、#2825
> 关联专题（隔离加固）：[session-isolation-solution-20270101.md](./session-isolation-solution-20270101.md)
> 参考实现：
> - DSH 源码：`E:\PY\Documents\CODES\REF\BA_REF\deepseek-harness-master`（运行时 `@deepseek-ai/dsh@0.4.0-rc.2`）
> - Codex 源码：`E:\PY\Documents\CODES\REF\BA_REF\codex-main`
> 目标：真实支持 N 个会话同时执行长任务，互不中断、互不干扰（执行/状态/审批/文件/资源隔离）

---

## 0. 背景与现状诊断

用户反馈「长任务需要并行会话，N 个会话同时进行；但切换会话时在跑的任务会被中断」。这不是单点 Bug，而是**现有架构仍以“单活动会话 + 客户端连接即生命周期”为中心**的必然结果。

### 0.1 两条直接中断路径（已真机证实）

1. **新建会话 → 立即中止旧流**
   - `client/src/stores/root-store/sessionSlice.ts:1095-1101` `createChatSession` 调用 `chatCoordinator.stopAndFlush()`；
   - `chatCoordinator.stopAndFlush()` → `chat.stopMessage()` → `stopMessageImpl()`（`chat-message-actions.ts:419-460`）执行 `controller.abort()` + `POST /stop-stream`；
   - 后端 `chat-handlers.ts:167-184` 收到 stop 后 `abortSessionStream(sessionId,'user')`，旧回合立刻 canceled。
2. **切换已有会话 → 30 秒后自动中止**
   - `switchChatSession`（`sessionSlice.ts:1222-1251`）→ `detachAndFlush()` → `detachStreamImpl` 只中止本地 SSE 读取；
   - 后端 `createGracefulDetach({ graceMs: CLIENT_DISCONNECT_GRACE_MS=30_000, onAbort: abortSessionOnClose, hasSubscribers })`；
   - 30 秒后原会话没有 attach 订阅者 ⇒ `shouldAbortWhenGraceExpires(!hasSubscribers)` 为 true ⇒ `abortSessionOnClose` 中止本轮；
   - `SessionLifecycleManager.switchSession`（`:441-456`）在 #2701 后只是“不主动 abort”，仍然依赖 30s 宽限，不是真正的后台持续运行。
   - 日志实证：`23:59:17.328Z SSE 客户端断开，进入后台继续` → `23:59:47.330Z attach 宽限期结束且无人接入，中止本轮` → `req.on(close) 触发 — 中止会话流`。

### 0.2 仍然存在的全局/单会话假设

- 前端 chat store 仍是当前会话单切片：`messages / isStreaming / isSending / error / streamingStatus / executionPhase / activeStreamSessionId` 只有一个（`chat-message.types.ts:9-97`）；
- `stopMessageImpl` 仍以当前 UI `messages[0]` / `activeStreamSessionId` 为目标；`stopAndFlush` 用于新建会话；`detachStream` 直接 abort 本地 fetch；
- `SessionLifecycleManager.currentId` 是后端唯一 current 概念；切换/恢复/attach 大量依赖 current 和单页面视图；
- `useNotificationSSE` 通过 `session:resumed/continued` 刷新“当前会话”；切走后的原会话无订阅者，最终被宽限计时器杀掉；
- 审批、权限放行缓存、临时目录、工作区 cwd 隔离不完整：工作区可写文件仍是共享 cwd，两个会话同时改仓库会互相覆盖；
- 调度/预算/资源准入没有“按会话并行 + 公平配额”的模型。

---

## 1. 对标分析：DSH 与 Codex 如何做多会话

> 以下结论均来自本机参考源码与官方文档，不是泛泛推测；文件位置随结论列出。

### 1.1 DSH（DeepSeek Harness）

| 维度 | DSH 事实 | 代码/文档证据 |
|---|---|---|
| 会话/执行者注册 | `ctx.sessions` / `ctx.agents` 按 `sessionId` 寻址；同一 Session 有独立 Agent/运行态；`SessionController` 用 `Map<SessionId, Promise>`（resumes/claims）与 `inOrder(sessionId)` 串行化同一会话的创建/恢复 | `@deepseek-ai/dsh-api-session-controller/src/agent.ts:118-120, 166-198, 322-331` |
| 单会话并发/写锁 | 同一会话单写者：恢复/创建时若已有写句柄返回 `session/writer-held`；一个 Session 同时只有一个 active Agent/turn，跨会话可并行 | `agent.ts:188-205`；Session Controller README「恢复会话时若已有写句柄占用，返回 session/writer-held」 |
| **执行与客户端引用解耦** | 客户端用显式 `SessionReference`（`sessions.retain` / `release`）持有 Session；生命周期判据统一为 `refCount == 0 && inflight == 0`，**禁止模块级 Session 缓存/全局 current id**；引用只保活本地 Session 数据/作用域/历史流，**不保活也不杀死 Host Agent** | `docs/defensive-patterns/conversation-and-session.zh.md:87-128`；Session Controller README `Client 引用` 段 |
| 客户端多会话运行态 | 客户端 `SessionManager` 按 sessionId 保留每会话快照、投影、草稿、未读/消费状态；`SessionEventStream` 每会话独立 follow / reconnect / 补齐 seq 缺口；`sessions.retain(...,{connection:true})` 可同时保活多个会话连接 | `dsh-api-session-controller/src/client/sessions/manager.ts`、`client/sessions/session.ts`；README:64,90-92 |
| 全局面板/订阅 | Host 维护 `SessionControlController`：一条 Host-wide control stream 先发全量 `baseline`（所有 Session 的 projection 值），再推增量帧；重连用 baseline 替换 | `dsh-api-session-controller/src/control.ts:16-81`；README:60-64 |
| 事件/投影单一读路径 | 所有会话派生值必须经 `ProjectionDefinition` 计算并发布；客户端读投影而非拉日志；冷列表只读 projection cache，不打开冷 Session 日志；禁止第二套缓存/拉取路径 | `docs/defensive-patterns/conversation-and-session.zh.md:7-85` |
| Turn/Step/Inbox | `agent/followup` 进 inbox，Driver 领取 queued prompt → `turn/start` → `step/start` → `assistant-stream` → `tool/call` → `step/end` → `turn/end`；实时 `agent/*` 与持久 `session/event` 分离，持久事件是回放事实 | `docs/agent-lifecycle.zh.md:8-92` |
| 重启/崩溃续跑 | 可选 bundle `dsh-session-auto-resume`：Host 标记每个正在运行回合的普通会话，下次启动**恢复每个被中断会话**并发一条记录在日志里的 continue 消息；若上次启动后很快又崩溃（反复崩溃），把这些会话列在 Web 恢复卡片等待用户决定；不依赖 currentSession | `@deepseek-ai/dsh-session-auto-resume/README.zh.md`；`src/index.ts`、`src/domain.ts`、`client/RecoveryCard.tsx` |
| 工作区隔离（worktree） | `dsh-experimental-worktree`：worktree 是**Session 启动前请求**的插件记录（`plugin:worktree/request` / `created` / `cancel`），经 `sessionWorktree` 投影；`agent/pre-step` 会在 worktree 创建/恢复完成前 hold 住消息；工作目录变化通过 `workingDirectory`/`workspace-root/change` 投影；worktree 被删可 restore 或脱离 | `dsh-experimental-worktree/src/session-worktree.ts:83-125, 226-326, 379-458`；`dsh-working-directory`；`dsh-workspace-changes` |
| 后台任务模型 | `ctx.jobs` 后台作业注册表：**按 session 归属**（owned-job access 由 owner session id 围栏）；每 job 独立输出环形缓冲、游标、取消（按 job id + reason）、等待（wait 不取消作业）；可把前台 job **detach 提升为后台 roster** 并广播；job/session 生命周期独立持久化 | `dsh-jobs/src/index.ts:52-199`；`docs/subsystems/jobs.zh.md`；`docs/persistence-changes/2026-09-30-job-session-lifecycle.zh.md` |
| 子代理/团队 | 独立 subagent session/agent-tree、mailbox、agent-team；与主会话隔离但同一 Session 树归属 | `dsh-subagent-*`、`dsh-agent-team`、`dsh-tool-agent-team` |

**DSH 给本方案的关键启示：**
1. **客户端“持有/订阅”与“Host 执行”彻底分离**：UI 切走/释放引用不会杀任务；只有显式停止/Job cancel 才停。
2. **显式引用计数替代全局 currentSession**：每会话独立 Session 对象/生命周期，`refCount==0 && inflight==0` 才回收；不存在“全局当前会话”。
3. **Host-wide control stream（baseline + 增量）+ 每会话 follow/replay**：全局面板/侧栏徽标与当前视图解耦；重连自动补齐。
4. **事件/投影唯一事实源**：列表、计数、状态、费用、任务卡等派生值由 Projection 提供，避免 Liri 当前“多处自行聚合/计数漂移”类缺陷（#2811/#2821/#2825）。
5. **worktree 是会话生命周期的一部分（pre-step hold）**，不是可选的工具层补丁；断点恢复时也能知道会话应在哪个工作目录。
6. **重启自动恢复“每个被中断会话”**，反复崩溃降级为恢复卡片，而非全部静默中断/手工继续。

### 1.2 Codex（OpenAI Codex）

| 维度 | Codex 事实 | 代码/文档证据 |
|---|---|---|
| 线程注册表 | `ThreadManager` 持有 `ThreadRegistry`：`LiveThreads = HashMap<ThreadId, Arc<CodexThread>>`，RwLock 保护成员/发布原子性；每个 Thread 有独立 session、`active_turn`、持久化、资源；`start_thread_inner` 启动独立 thread，`start_thread_until` 由调用方决定生命周期并追踪清理 | `codex-rs/core/src/thread_manager/registry.rs:24-78`；`thread_manager.rs:790-794,1511-1521,1882-1990`；`thread_manager/managed.rs:18-107` |
| 单线程单写者 | `LocalThreadStore` 用 per-thread writer lock（`live_writer_locks` / `acquire_writer_lock`）保护 rollout 写入；`resume_thread` 先取锁再恢复历史，拒绝重复 live recorder；不同 app/CLI 同时写同一 thread 会报 `already has an active writer`（Codex 自身也有 writer 泄漏 issue #37403） | `codex-rs/thread-store/src/local/live_writer.rs:71-190`；`thread-store/src/store.rs`；开源 issue #37403 |
| App-server 多客户端协议 | 客户端以 JSON-RPC 管理 `thread/*` 与 `turn/*`：`thread/start`、`turn/start`、`thread/resume` 等；ThreadId 是寻址钥匙，可并行多个 thread；**重新接入运行中的 thread**：`thread/resume` 成功后先对本轮 unfinished item 发 `item/started`（含流式助手文本与最近 20,000 字符命令输出），再发新 live 事件（best effort） | `openai/codex` `codex-rs/app-server/README.md` →「Rejoining a running thread」；`app-server/src/request_processors/turn_processor.rs` |
| 线程并发/队列/中断 | 每 thread 有 active_turn；输入队列/steer/interrupt 按 thread 作用域；子代理按 agent tree/thread 树关联，agent-tree 可整体 suspend/shutdown 并跟踪失败 | `core/src/thread_manager/shutdown.rs:119-191,256-317`；`core/src/thread_manager.rs`；`core/src/state/turn.rs` |
| 持久化/历史 | Rollout/JSONL/状态库按 thread 独立；分页历史、turn metadata pages、线程列表按 account/cwd 过滤；本地线程列表/搜索不激活冷会话 | app-server README；`thread-store/src/local/*`；`core/src/thread_manager/registry.rs` |
| **Managed worktree** | `WorktreeManager` 在 `$CODEX_HOME/worktrees` 为 thread 创建标准 Git worktree：`git worktree add --detach --no-checkout <root> <headSha>` 后 `reset --hard`（detached HEAD，不污染分支）；返回 `ManagedWorktree{root,cwd,sourceRoot,sourceCwd,headSha,branch}`；配置根可覆盖、默认自动清理开启、`keep_count` 默认 15；仓库根 `.worktreeinclude` 可把忽略文件（如 `user.bazelrc`）带入 worktree | `codex-rs/worktree/src/lib.rs:27-160`；`worktree/src/settings.rs:12-90`；仓库根 `.worktreeinclude` |
| Worktree 使用/同步/清理（官方文档） | 新 thread 可选 Worktree（可选起始分支，包括本地未提交改动）→ 独立副本，默认 detached HEAD；可在 worktree 上建分支/推送 PR，或用「Sync with local」按 Apply/Overwrite 同步回本地 checkout；多个 worktree 可同步到同一 feature branch；清理：超过 4 天或超过 10 个 worktree 且非 pinned/非加入侧栏，归档或启动时清理；**清理前保存快照，重开 thread 可 restore**；非 Git 项目 automation 直接跑项目目录 | OpenAI Docs 《Worktrees》 |
| Cloud tasks 隔离 | 每个 cloud task 单独 provision 一个 **sandboxed cloud container**（带指定代码/依赖环境），可后台并行运行、由不同设备/服务触发 | OpenAI Docs 《Codex cloud》 |
| 多代理/隔离 | `SessionIsolation` 扩展、`ServiceTierAcceptance`、子代理线程与独立会话；`start_thread_until` 强制显式 session isolation；agent tree 有暂停/驱逐/恢复 | `core/src/thread_manager/managed.rs:40-48`；`core/src/thread_manager/shutdown.rs` |

**Codex 给本方案的关键启示：**
1. **Thread registry + 单写者 + 持久历史** 是多线程并发的基础：不同 thread 并行，互不共享 active turn/日志。
2. **Reconnect/rejoin running turn**：客户端不是执行拥有者，重新接入靠 `thread/resume` + unfinished item replay + 后续 live 事件；不需要“客户端持有 SSE 才活着”。
3. **Managed worktree 的完整产品闭环**（创建/起始分支/detached/sync/apply/overwrite/自动清理/清理前快照可恢复）值得直接对标；Liri 的工作区隔离要做到同等完整度。
4. **Cloud container per task** 是更强的天然隔离；本地方案可用 worktree/shadow + temp/port/process/quota 逼近，若是执行主机架构可扩展到容器。
5. **不要照搬 Codex 的跨 app 单写者锁冲突**：Codex `already has an active writer` 说明如果多个客户端/CLI 各自直接写同一 thread 会互斥冲突。Liri 应让 **daemon 成为唯一 writer/执行 owner**，所有 UI/CLI 都是它的只读订阅者+受控命令客户端。

### 1.3 三方对标矩阵与 Liri 现状差距

| 维度 | DSH | Codex | Liri 现状 | 本方案采纳 |
|---|---|---|---|---|
| 会话身份与注册 | `sessionId`+`ctx.sessions/agents` 映射；单会话单写 | `ThreadId`+`HashMap<ThreadId, Arc<CodexThread>>`；单写者锁 | 执行按 sessionId，但 UI/生命周期依赖全局 `current`/单切片 | 引入 `SessionRunRegistry` + 单写者 daemon；彻底去 current 依赖 |
| 执行生命周期归属 | Host Agent 独立于客户端 `SessionReference` | App-server/线程 runtime 独立于连接；resume 可 rejoin 运行中 thread | HTTP SSE 请求绑定执行；`req.on(close)` 30s 无人 attach 即 abort；新建会话主动 stop | 执行泵脱离 HTTP/SSE；连接只是 sink；仅显式 stop/预算/关闭可中止 |
| 客户端多会话视图 | 显式 retain/release、多 session 同时持有、每 session 独立 journal/follow | 每 thread 独立事件流/历史，可 resume/replay | 单 `messages/isStreaming/error` 全局切片；切换 abort 本地 fetch | 按 sessionId 分桶 View/Runtime store + 引用计数/hub；切走不 abort |
| 重连/回放 | Host control baseline + 每会话 follow/seq 补齐 | `thread/resume` unfinished item replay + live 事件 | `session:resumed/continued` 只刷 current；approval 后页面脱离实时流 | 全局面板 baseline+增量；每会话事件/帧从 seq 重放；审批/续跑后自动 reattach 或增量刷新 |
| 状态读取事实源 | Projection 单一读路径；冷列表读 cache；禁第二套缓存 | Turn metadata pages / rollout/state DB 分层；列表不激活冷会话 | 多处自行聚合（计数/overview/任务卡/消息状态），曾出多源漂移 | 会话派生值统一 Projection/服务端字段；前端只读发布值 |
| 审批/交互隔离 | `dsh-user-approval`/`dsh-user-questions` 按会话；inbox/queue per session | 审批请求按 thread/turn 关联，重连 replay；per-thread inbox/steer | inbox 有 sessionId，但 UI 多处全局状态/审批后脱离 | 按 sessionId 索引审批/问题/摘要/状态；后台会话徽标与处理入口 |
| 工作区隔离 | Session 启动前 worktree 请求 + `agent/pre-step` hold + `sessionWorktree` 投影 + workspace-changes | Managed Git worktree：detached HEAD、起始分支/本地改动、`Sync with local` Apply/Overwrite、`.worktreeinclude`、keep_count/4 天清理、清理前快照可恢复；非 Git 直接跑 | 共享 cwd；仅 temp 叶子隔离（#2813） | 采纳 DSH 生命周期化 + Codex 完整闭环；非 Git 用 shadow/overlay/lease |
| 长任务后台化 | `ctx.jobs` session-owned job + 前台→后台 detach + 输出环 + 单 job cancel | cloud task 独立容器后台并行；本地后台 terminal/agent tree | 长任务绑定当前会话 SSE；切走 30s 死；无独立后台任务台账 | 引入 session-owned background job/后台任务中心；长命令可 detach |
| 重启/崩溃恢复 | `session-auto-resume` 标记并自动恢复每个被中断会话；反复崩溃→恢复卡片 | Thread store/writer 恢复；agent tree suspend/shutdown 跟踪；resume/replay | 手动继续/重试；graceful 仅单活跃流| 启动自动恢复**所有**被中断会话；反复崩溃进入恢复卡片；per-session 恢复状态 |
| 清理/保留 | worktree restore/leave；job 生命周期 | worktree 保留数量/时长、pinned/侧栏豁免、快照恢复；| 无 worktree；session temp 24h | 采纳 Codex 清理策略 + 快照恢复；pinned/显式保留 |
| 多客户端一致性 | 引用计数/连接计数；Host 唯一 writer | 单 writer lock（但跨 app 冲突是反例） | 无显式多客户端模型，UI 为唯一连接假设 | daemon 唯一 writer；多客户端只读订阅/受控命令；SSE/事件重放保证收敛 |

---

## 2. 方案目标、非目标与核心不变量

### 2.1 目标

1. N 个会话并发执行长任务；切换/新建会话、打开其他页面、刷新/短暂断线不再中止已有任务；
2. 严格隔离：消息/事件/流/错误/审批/权限缓存/临时文件/工作区写入/进程端口/预算按会话；
3. 资源可控：全局并发/模型 provider/工具/预算上限 + 每会话配额，公平排队；
4. 背景可见：后台运行/待审批/完成未读/失败徽标与通知、后台任务中心；
5. 可恢复：daemon 重启/崩溃后所有活跃会话按各自检查点恢复，不依赖 currentSession；
6. 工作区隔离完整：每会话独立 worktree/overlay + 变更审阅/应用/冲突 + 清理/快照恢复。

### 2.2 非目标

- 同一会话内并发多个用户 turn（同 session 单 active turn，跨 session 并行）；
- 多租户安全边界（单机用户权限；会话级沙箱/隔离仍需）；
- 首期不做完整 remote/cloud 执行（可留 ExecHost/容器后端扩展点）。

### 2.3 核心不变量（对标后强化）

| 编号 | 不变量 | 来源/理由 |
|---|---|---|
| PS-1 | 执行所有权归 daemon `SessionRunRegistry`；turn 接纳后不因连接关闭/UI 切换/新建会话中止 | DSH Host Agent 独立于引用；Codex server-side thread runtime |
| PS-2 | 切换/新建只改视图；显式 stop 是唯一用户中止入口 | 修复 #2826；对标 DSH Session 引用不杀 Host Agent |
| PS-3 | 同会话串行（daemon 唯一 writer/单 active turn），跨会话并行受配额限制 | DSH writer-held/inOrder；Codex per-thread writer lock |
| PS-4 | 订阅 ≠ 生命周期：SSE/attach 可断可重连；`hasSubscribers` 不得作为 abort 条件 | DSH SessionReference/Codex resume rejoin |
| PS-5 | 状态按 sessionId 分桶；禁止全局 current session/模块级缓存作为业务依据 | DSH defensive 规则（refCount==0&&inflight==0） |
| PS-6 | 显式 stop(sessionId, reason) 单目标、可归因 | DSH Job cancel / EC 契约 |
| PS-7 | 会话派生值只从 Projection/服务端权威字段读；不维护第二套计算 | DSH projection 单一读路径（治 #2811/#2820/#2821/#2825 根） |
| PS-8 | 工作区写隔离按会话：worktree/overlay/lease；写前准入（pre-step hold）；清理前保存快照 | DSH pre-step hold + Codex WorktreeManager/清理快照 |
| PS-9 | 会话预算/并发配额独立；挂起释放槽；失败/超限只影响自己 | 本地版 cloud container per task 配额理念 |
| PS-10 | 重启恢复所有会话而非 current；反复崩溃进入每会话恢复卡片 | DSH session-auto-resume |

---

## 3. 目标架构（对标后）

```
┌──────────────────────── 前端（每客户端） ─────────────────────────┐
│ SessionRefRegistry（retain/release 按 sessionId，禁止全局 current）  │
│ SessionViewState[sessionId] / SessionRuntimeState[sessionId]       │
│ Per-session event stream（follow/replay/seq 补齐）+ 全局面板 baseline │
│ 审批/问题/后台任务中心：按 sessionId 索引，全局徽标只汇总             │
│ 命令：send(sessionId) / stop(sessionId) / approve(inboxId)          │
└───────────────────────────────────────────────────────────────┘
                               ▲ 只读订阅 + 受控命令
┌──────────────────────── 服务端 daemon（唯一 writer/owner） ────────┐
│ SessionRunRegistry（sessionId → run/turn/writer/abort/subscribers）  │
│ 执行泵脱离 HTTP：生成器后台运行；HTTP/SSE/attach 仅 sink             │
│ SessionControl：全量 baseline + projection 增量帧（所有会话）         │
│ Projection/Event Store：events.jsonl + projection 单一真源           │
│ SessionJobRegistry：后台 job（session-owned、输出环、cancel/detach）  │
│ RunScheduler：全局并发信号量 + 公平队列 + provider/预算预留           │
│ WorkspaceIsolation：pre-step worktree/overlay + lease + 变更快照      │
└───────────────────────────────────────────────────────────────┘
```

### 3.1 服务端：执行与连接/写者分离（对标 DSH Agent + Codex ThreadManager）

1. **`SessionRunRegistry` + 唯一 writer**
   - `ActiveTurnRecord { sessionId, turnId, runId, state, abortController, workspaceLease, quota, subscribers }`；
   - daemon 是全部会话的唯一 writer；UI/CLI 不直接写会话 rollout/事件/检索游标（避免 Codex `already has an active writer` 跨客户端互斥问题）；
   - 同会话单 active turn（session mutex + inOrder 队列），跨会话多 run 并发。
2. **执行泵脱离 HTTP/SSE**（核心修复 #2826）
   - `/v1/chat/stream`、续跑等入口：通过准入创建 run 后由 daemon 后台泵推进；
   - HTTP/SSE/attach 全部只是 `SubscriberSink`；`req.on('close')` 只移除 sink，不调用 `abortSessionStream`/`abortSessionOnClose`；
   - 只有 `/stop-stream`（reason=user）、预算/安全硬闸门、daemon 关闭超时（先 checkpoint，reason=daemon_restart）可结束；
   - `streamDisconnectGrace` 仅用于帧缓冲保留/重连补帧，不参与“杀不杀任务”。
3. **会话注册表与恢复**
   - 所有 live session 由注册表管理，`switchSession` 仅更新 UI 聚焦偏好，不参与执行/epoch 决策；
   - `drainActiveStreamsForShutdown` 升级为对 `SessionRunRegistry` 全量并行 checkpoint，重启按每会话恢复（Phase 5）。
4. **全量控制流 + 每会话事件流**
   - 增加 Host-wide `session/control`：首次全量 baseline（所有会话 projection 状态/计数/运行态/待审批/未读），后续增量帧；侧栏/任务中心/全局状态条直接消费；
   - 每会话 `events` follow 支持 `from_seq` 重放与 seq 缺口修复（吸收 DSH `SessionEventStream` 与 Codex `thread/resume replay`）；
   - 审批续跑/系统续跑不再依赖“当前页碰巧收到 `session:resumed`”；全量控制流保证所有客户端看到状态，当前视图可按 sessionId reattach 或增量刷新。
5. **Projection 单一读路径（对标 DSH）**
   - 会话计数、消息摘要、用量/费用、任务卡状态、待审批数、标题等派生值注册为服务端 Projection/权威字段；
   - 客户端列表读投影/缓存值，禁止组件自行二次聚合（修复 #2811/#2821 这类多源不一致的根因）；
   - 冷列表只读缓存/摘要，不打开完整会话日志。

### 3.2 前端：按会话引用/状态分桶（对标 DSH SessionReference + Codex resume）

1. **SessionRefRegistry（替代全局 current/单切片）**
   - 每个打开的会话/组件持有 `retain(sessionId, source)`，释放时 `release`；生命周期判据 `refCount==0 && inflight==0`；禁止模块级 Session 对象缓存/全局 current 作为业务数据源；
   - `ChatRouter/activeSessionId` 只表示“当前渲染哪个视图”，不参与订阅/执行/停止决策。
2. **View / Runtime 两层 per-session store**
   - `SessionViewStore[sessionId]`: messages、分页游标、草稿、滚动、未读；
   - `SessionRuntimeStore[sessionId]`: isStreaming、status、error、phase、待审批、重连/恢复状态；
   - 所有 `messages[0]`/全局 `isStreaming`/`error` 读取点迁到 selectors。
3. **ChatRuntimeHub：后台订阅常驻**
   - 切换会话：不 abort 本地流/不 stop；保留后台会话事件/帧订阅（或通过全量控制流 + 按需 attach），更新对应 session store；
   - `createChatSession`：不再调用 `stopAndFlush()`，只创建/切换新会话视图；旧会话继续执行；
   - `stopMessage(sessionId)` 必须显式目标，禁止从 `messages[0]` 反推；只有用户点停止/任务中心取消才发 `/stop-stream`；
   - `detachStream` 不再 abort 运行中流；只对已结束/已释放视图做本地缓存回收入口。
4. **恢复与审批续跑**
   - `session:resumed/continued` 升级为按 sessionId 更新 runtime + 刷新该会话视图；审批/拒绝/回答后自动 reattach 或从 `from_seq` 增量追平（参考 Codex`thread/resume` replay 与 DSH follow）；
   - 后台会话完成/待审批/失败触发通知、未读角标、侧栏状态；后台任务中心列出 running/queued/awaiting_approval。
5. **多客户端/多标签**
   - 服务端按订阅者连接维护；审批用 inboxId CAS；一个客户端关闭不影响其他客户端与任务执行；同一会话的“停止”需显式二次确认/权限。

### 3.3 工作区隔离（对标 DSH pre-step worktree + Codex Managed Worktree）

**目标状态：** 每会话写任务有独立可恢复工作区，生命周期与 Session 绑定，而非手动工具补丁。

1. **会话创建/首轮前选择隔离模式**
   - 只读任务：共享只读工作区（零拷贝）；
   - Git 写任务：会话专属 worktree；
   - 非 Git 写任务：shadow workspace / overlay（Codex 非 Git 直接跑项目目录，但 Liri 有并行写隔离要求，因此用 shadow/文件 lease 补足）。
2. **Worktree 生命周期（吸收 DSH pre-step hold + Codex WorktreeManager）**
   - 会话记录 `SessionWorktreeRequest`（含 `sourceRoot/sourceCwd/baseRevision/branch/created/cancel/restore`），经 `sessionWorktree` 投影给客户端；
   - 创建：在 `<dataRoot>/worktrees/<sessionId>`（对标 Codex `$CODEX_HOME/worktrees`）执行 `git worktree add --detach --no-checkout <root> <headSha>` + `reset --hard`（detached HEAD，不污染分支），保留相对 `cwd`；支持 base 分支/当前分支未提交改动；`.worktreeinclude` 控制需带入的被忽略文件（如 `.env` 样本、`user.bazelrc`）；
   - 写工具准入：在 `agent/pre-step`/工具执行前检查 worktree 就绪；未就绪时 hold 住该消息/工具并提示，创建成功才放行（吸收 DSH `WorktreeService` holdCreation/holdRestoration）；
   - 工作目录投影：工具 cwd/会话 `workingDirectory` 一律解析到该 worktree；沙箱可写目录按 session/worktree 授权。
3. **结果回写/同步（吸收 Codex Sync with local）**
   - 会话结束/任意时刻：可查看该会话 diff/变更（`dsh-workspace-changes` 思路），支持：
     - 在 worktree 建分支/推送 PR/继续工作；
     - `Apply`（按最近共享 commit 生成 patch 应用到主 checkout，保留主 checkout 历史）；
     - `Overwrite`（明确确认后用源 checkout 文件/历史覆盖目标 checkout，用于重置冲突）；
     - 多会话可同步到同一 feature branch（Git 限制：同分支只能在一个 worktree checkout）；冲突显式列出。
   - 非 Git shadow：按文件 diff Apply，冲突拒绝并展示。
4. **清理与恢复（吸收 Codex 策略 + DSH restore）**
   - 保留策略：pinned/已加入侧栏不清理；超过保留数量（默认 keep_count 15，环境可配）或超过 4 天且无关联活跃会话时，在归档/启动时清理；
   - 清理前保存 worktree 快照；重开该会话显示 restore 入口；
   - worktree 被外部删除：会话 pre-step 检测并 hold，提供 restore 或脱离 worktree 继续（DSH `MissingSessionWorktree` 思路）。
5. **工作区账本与多工作区补齐（2027-01-01 对标 DSH `Workspace.sessionIds`）**
   - **现状缺口（已核实）**：同工作区多会话、多工作区数据层与后台并发已有基础；但 `Project.sessionIds` 账本历史未回填（实测 73 个项目文件账本为空，45 个会话仅 5 个带 `metadata.projectId`），前端仍主要靠会话 metadata 过滤；前端一次只聚焦一个项目视图；同工作区多会话共享同一 `sandboxPath`，尚无自动 per-session worktree/lease。
   - **目标补齐**：
     1. **账本单一事实源**：以会话 `metadata.projectId`（`workspaceId` 兜底）自动对账 `Project.sessionIds`；创建/删除/跨项目迁移同步 attach/detach；列表/统计/项目页以账本为权威，不再各自扫描 metadata 自算；
     2. **多工作区视图**：项目首页/侧栏支持按工作区展开多会话（含运行中/待审批/未读徽标），切换项目不中断后台会话；所有工作区汇总状态由 `session/control` 驱动；
     3. **同工作区会话隔离**：Git 写任务按会话 worktree（复用 `WorkspaceGit`、pre-step hold、base/本地改动带入、`.worktreeinclude`）；非 Git 写任务 shadow/overlay + 路径 lease；清理前快照可恢复；
     4. **执行层面**：run/job 按 sessionId 归属，daemon 唯一 writer，跨工作区并发不吃同一把锁（Phase 1/5 继续）。
   - **已实施（2027-01-01）**：`ProjectStore.reconcileSessionIds` + `GET /v1/projects` 惰性对账（本地身份；保留账本既有顺序、追加缺失、移除失效项）；`/v1/workspaces/:id/sessions` 改用 `projectId ?? workspaceId` 过滤；前端 `projectSessionLedger` 读路径接入项目会话计数/项目侧栏账本排序；项目首页新增「多工作区会话」视图（按账本展示各工作区会话及运行中/待审批/未读徽标，可直达目标会话）；补单测。待续：自动 worktree/lease。

6. **其他隔离**
   - 文件写 lease（非隔离模式/共享目录）：同路径只允许一个会话持 lease，冲突显式返回占用者；
   - 会话 temp 叶子 `temp/sessions/<sid>` 已有；output/attachments 按会话子目录；注入 `LIRI_SESSION_ID`/TMP/TEMP；
   - 端口分配器（每会话/任务端口段）与进程组/Job Object 回收（只杀目标会话子进程）；
   - 权限放行缓存 key 加 sessionId，不跨会话复用；审批/审计按会话记录。

### 3.4 后台任务模型（吸收 DSH jobs + Codex cloud 隔离）

- 引入 `SessionJobRegistry`（可复用/扩展现有 tool background 能力）：
  - job 由 owner `sessionId` 围栏；`start/spec` 同步返回 job id；每 job 有输出环形缓冲、游标、状态 (`running/stopping/killed/settled`)；
  - 支持按 job cancel（reason）、wait（不取消 job）、list 按会话；
  - 长耗时工具/命令/自动化可从前台 **detach 为后台 job**（广播 `detached`），前台继续其他步骤；后台任务中心展示；
  - 会话关闭/归档需要先按策略处理/取消/保留其 jobs；daemon 关闭时记录并恢复待处理 jobs。
- 与 `SessionRunRegistry` 的分工：run = 一次 LLM/tool turn 执行；job = 该 run 内被后台化的长进程/子任务（bash/terminal/automation），二者都按 sessionId 归属与授权。
- Cloud/remote：对标 Codex cloud per-task container 作为未来执行后端接口（ExecHost/容器）的隔离最高档；本地方案先用 worktree+沙盒+配额，接口预留 `session.executionTarget`。

### 3.5 并发调度、配额与公平性

1. **两级调度**：同会话单 active turn；跨会话全局 `RunScheduler`（`maxParallelSessions` 默认 4，可配；FIFO+优先级/置顶；排队态可见）；
2. **挂起释放槽**：审批/用户问题/后台 job wait 时释放执行槽，不阻塞其他会话；恢复后重新入队；
3. **provider/工具限流**：按 provider/model 并发+速率排队；工具执行全局并发/单会话超时；后台 compaction 低优先级；
4. **预算**：会话级 `maxTurns/maxTokens/maxCost/maxToolCalls/maxWallTime` + 全局日预算；预留+结算，超限只停该会话并归因；
5. **资源**：进程/Job Object、CPU/memory 水位、磁盘/worktree 配额，daemon 级熔断。

### 3.6 生命周期、重启恢复与可观测性

1. **优雅关闭**：对 `SessionRunRegistry` 所有活跃 run 并行保存检查点；超时以 `daemon_restart` 中止并落盘；不因一个会话拖死全局；
2. **自动恢复（吸收 DSH session-auto-resume）**：
   - 启动时对所有“运行中被中断”的会话（除去待审批/已显式暂停）按检查点自动续跑，并发一条记入日志的继续消息；
   - 若上次启动后很快再次崩溃（防崩溃循环），不自动重跑，改为每会话恢复卡片/列表等待用户决定（继续/放弃/查看）；
   - 不再依赖单一 `currentSession` 或手工“继续生成”；
3. **状态与观测**：
   - 全量控制流推送每会话 run/job 状态；侧栏徽标（运行中/排队/待审批/完成未读/失败）、后台任务中心、通知；
   - 日志/事件/metadata 带 `sessionId/turnId/runId/jobId/workspaceLeaseId`；每会话独立轨迹/用量/费用（读 Projection，不前端二次聚合）；
   - 提供每会话运行时长、排队时长、token/费用、worktree 占用与清理统计。

---

## 4. 分阶段实施计划（对标调整）

### Phase 0 — 止血（P0，立即）— ✅ 已实施（2027-01-01）
- `createChatSession` 改用 `detachAndFlush`/仅切视图，禁止 `stopAndFlush`（已删除无调用方的 `chatCoordinator.stopAndFlush`）；
- running 会话切换/新建只解除本地订阅，不再向 `/stop-stream` 发停止；服务端 `streamDisconnectGrace` 默认进入后台继续、**不再 30s 无 attach 自动 abort**，旧宽限倒计时字段从 `/streaming` 移除（`graceMs<=0` 显式关闭仍可回退立即中止）；
- 回归：`streamDisconnectGrace`（Phase 0 语义）、`chatStreamExecutionHandler`（断开后续跑 complete 而非 fail）、`session-slice-race`（新建只 detach 不 stop）；client/app tsc 0 错；
- 验收：#2826 不再复现；显式 stop 仍经 `stopMessage → /stop-stream` 立即取消。
- 说明：Phase 0 仍是「本地解除订阅 + 服务端后台继续」的过渡态；前端后台会话状态分桶/自动重连/全量控制流由 Phase 1–2 完成。

### Phase 1 — 服务端执行/写者/控制流解耦（对标 DSH Agent + Codex ThreadRegistry）
> 进展（2027-01-01 首批垂直切片）：已落地 Host-wide `session/control`（`/v1/events` 连接下发全量 baseline + run 生命周期/会话事件驱动增量帧，按 revision 合并）；前端新增按 sessionId 分桶的 `sessionControlStore`（服务端权威运行态，驱动侧栏流式/实时状态徽标，含 daemon 重启 epoch 隔离）与 `sessionRuntimeStore`（本地流式/阶段/错误分桶，StatusFloatBar 消费，切换/停止/暂停/清空同步收口）；`streamAttachHub` 增加 run 生命周期观测，活跃 attach run 计入 `streaming` 避免启动瞬间误报空闲。后台执行泵完全迁入 `SessionRunRegistry`、per-session 事件流 replay 端到端收口与审批释放调度槽仍待后续切片。
- `SessionRunRegistry` 后台执行泵；HTTP/SSE/attach 仅 sink；移除 transport close abort；
- daemon 唯一 writer；移除 UI 直接写会话/rollout 的路径（避免 Codex active-writer 跨客户端冲突）；
- Host-wide `session/control` baseline+增量；每会话 `events/follow` 重放与 seq 修复；
- 审批挂起释放调度槽；显式 stop/job cancel 接口；
- 验收：N=3 会话并行长任务 + 审批挂起 + 随机切换，均 completed/可续；无 30s grace abort。

### Phase 2 — 前端 SessionReference/Runtime 分桶（对标 DSH SessionReference + Codex resume replay）
- `SessionRefRegistry` retain/release；`SessionViewStore`/`SessionRuntimeStore` per session；
- ChatRuntimeHub 后台订阅、切换/新建不 abort；`stopMessage(sessionId)` 显式；
- 全量控制流驱动侧栏/徽标/后台任务中心/通知；审批/错误/草稿/分页全按 sessionId；
- 重连/审批续跑后自动 attach 或增量追平（参考 `thread/resume` replay）；不在“未接入实时输出”卡死；
- 验收：切换/新建/刷新/多标签不串状态；后台完成未读正确；审批只在对应会话续跑。

### Phase 3 — 投影/状态单一事实源与存量修复（对标 DSH Projection）
- 会话计数/标题/用量/费用/任务卡/审批摘要统一由服务端 Projection/权威字段提供；
- 冷列表读缓存摘要；禁止组件自行重新聚合（治 #2811/#2821 多源漂移、#2820 瞬态块、#2825 重复投影）；
- 清理 `messages.jsonl` 重复/空行与审批续跑上下文重建问题（#2823/#2825）；
- 验收：列表/详情/当前/概览/轮次摘要同源一致；刷新/重连无重复/无空 read 路径。

### Phase 4 — 工作区隔离与后台 Job（对标 DSH pre-step worktree + Codex WorktreeManager/jobs）
- `SessionWorktreeRequest` + `sessionWorktree` 投影 + `agent/pre-step` hold；Git worktree 创建/恢复/脱离；
- 非 Git shadow/overlay + 文件写 lease；temp/output/端口/进程组按会话；
- Apply/Overwrite/Sync 与 diff/冲突 UX；清理策略/快照恢复/`.worktreeinclude` 等价配置；
- `SessionJobRegistry`：session-owned 后台 job、输出环、cancel/wait/detach、任务中心；
- 验收：并行写不同/相同文件不丢失/冲突显式；长命令 detach 后切会话继续跑；worktree 清理后可 restore。

### Phase 5 — 调度配额、自动恢复与长稳压测（对标 DSH auto-resume + Codex cloud 配额）
- 全局调度/公平队列/provider 限流/预算预留；
- 全会话并行 graceful shutdown checkpoint + 启动自动恢复所有被中断会话 + 崩溃循环恢复卡片；
- 每会话独立预算/配额/资源监控；可选 ExecHost/容器后端扩展点（cloud 级隔离）；
- N=3~8 并行压测、1 小时长稳、SSE/frame/worktree/job 清理无泄漏；
- 验收：daemon 重启所有活跃会话可按检查点恢复；单会话超限只停自己；并发资源不雪崩。

---

## 5. 代码触点清单（更新）

| 层 | 文件/位置 | 现状 | 对标改动 |
|---|---|---|---|
| 会话新建 | `client/src/stores/root-store/sessionSlice.ts:1095-1101` | `stopAndFlush()` 杀旧流 | 仅创建/切视图；不再停其他会话（#2826） |
| 会话切换 | `sessionSlice.ts:1222-1251` | detach abort + 依赖 30s grace | 保持后台订阅；显式引用/多会话视图（DSH SessionRef/Codex resume） |
| 前端状态 | `client/src/stores/chat/chat-message.types.ts:9-97` | 单会话全局切片 | per-session View/Runtime；禁止全局 current 作为事实源 |
| 流动作 | `client/src/stores/chat/chat-message-actions.ts:419-543` | stop 以当前会话为目标；detach abort fetch | `stopMessage(sessionId)` 显式；detach 不杀 running |
| 前端 SSE | `client/src/hooks/useNotificationSSE.ts:162-197` | resumed/continued 只刷当前 | 按 sessionId 更新 + 全量 control baseline/增量 + replay |
| 服务端流 | `app/src/infrastructure/http/handlers/chatStreamingHandlers.ts`、`chat-handlers.ts:167-184` | 执行绑定 HTTP res；close→grace→abort | `SessionRunRegistry` 后台泵；sink 订阅；单写者 daemon |
| 宽限 | `streamDisconnectGrace.ts:41-43,148-160` | 无订阅者 30s abort | 仅帧保留/重放，不决定执行存活 |
| 切换 | `SessionLifecycleManager.ts:432-489` | currentId/epoch/流决策 | 执行按 sessionId；switch 只做读/UI 偏好 |
| 订阅 Hub | `streamAttachHub.ts` | 单 run 旁路缓冲 | 多会话 run/多订阅/replay；全量 control stream |
| 投影/事件 | events.jsonl / messages.jsonl / checkpoints / locks | 已有按 session 目录但漂移/重复（#2823/#2825） | Projection 单一读路径；修 upsert/去重/读重建；冷列表读 cache |
| 工作区 | Bash/PowerShell/file_write/RollbackIntegration/sandbox | 共享 cwd；仅 temp 叶子隔离 | Worktree request/pre-step hold/ManagedWorktree/Sync/清理快照/lease |
| 后台 job | 缺独立 session-owned job 注册表 | 长工具绑当前流 | DSH jobs 模型：owner/输出环/cancel/wait/detach/任务中心 |
| 调度/预算 | reactToolLoop/tokenBudget/compaction/RuntimeHealth | 无并行准入/配额 | RunScheduler + 会话/全局预算预留；挂起释放槽 |
| 关闭/恢复 | `bootstrap/drainStreams.ts`、`mainRuntimeGuard.ts:420-495` | 活跃流集合 | 注册表级并行 checkpoint；启动自动恢复所有会话/恢复卡片 |

---

## 6. 验收与测试矩阵（增补对标项）

### 6.1 并行/不中断
- 切换/新建会话不中断（#2826）：A 长任务运行中新建 B、切到 C 停留 >60s，A 仍 `completed`；
- N=3/5 会话并行长任务/工具：事件隔离、各自完成、无跨 session 消息/状态；
- 显式 stop 单目标：只停 A，B/C 完成；reason 可归因。

### 6.2 订阅/重连/恢复（对标 DSH/Codex）
- 刷新/断网 5s/25s 重连：自动 replay/tail 补齐，无重复/无丢失；
- 审批挂起→批准/拒绝→续跑：前端自动 reattach/增量刷新，任务卡与消息终态一致（不残留“未接入实时输出”）；
- 多客户端/多标签同一会话：只读视图收敛一致；审批 CAS 幂等；不出现 Codex 式 active-writer 冲突；
- daemon 重启：所有活跃会话各自 checkpoint + 自动恢复；反复崩溃进入每会话恢复卡片；待审批会话不误自动执行。

### 6.3 工作区隔离（对标 Codex/DSH）
- Git 会话 A/B 并行：各自 worktree（detached HEAD），改不同文件均可 Apply 到本地，无丢失；
- 同文件冲突：显式冲突/lease 提示，不静默覆盖；支持 Apply/Overwrite/Sync；
- 初始分支/本地改动带入 worktree；`.worktreeinclude` 等价 ignored 文件带入；
- worktree 超过保留阈值/归档清理后快照存在，重开可 restore；pinned/侧栏保留不清理；
- 非 Git 写任务 shadow/lease 隔离；temp/output/端口/进程组互不干扰；
- worktree 被外部删除：pre-step 检测 hold，可恢复或脱离。

### 6.4 后台任务/资源/UI
- 长 bash/服务 detach 为后台 job：切会话/刷新继续跑，任务中心可查看输出/cancel；
- 会话预算超限只停该会话；全局并发/ provider 限流排队可见且公平；
- 侧栏徽标/后台任务中心/通知/未读准确；会话 A 错误不影响 B 输入；
- N=3~8 并行 1 小时长稳：RSS/CPU/磁盘/worktree/job 缓冲不泄漏。

---

## 7. 风险、兼容与开放决策（对标后更新）

| 风险/决策 | 建议默认 | 依据/备选 |
|---|---|---|
| 客户端模型 | 引入 SessionReference/retain-release + per-session store；禁止模块级 current | DSH defensive 规则；迁移期兼容 existing hooks |
| 写者模型 | daemon 唯一 writer；UI/CLI 只读订阅+受控命令（stop/approve/send） | 避免 Codex active-writer 跨 app 冲突 |
| 全量控制流 vs 每会话流 | Host-wide control baseline+增量 + 每会话 follow/replay | 同 DSH SessionControl + Codex resume |
| 工作区隔离默认 | Git 写任务按会话 worktree（detached HEAD + base/本地改动带入）；只读共享；非 Git shadow/lease | DSH pre-step hold + Codex WorktreeManager；非 Git 无 worktree 时 Liri 补 shadow |
| Worktree 保留/清理 | 默认 `keep_count=15`、auto cleanup；pinned/侧栏/活跃不清理；清理前快照可恢复 | Codex settings/docs；阈值可配 |
| 变更应用 | 显式 diff + Apply/Overwrite/Sync；冲突显式；多会话可同步同分支 | Codex Sync with local；不静默默认覆盖 |
| 后台 job | session-owned registry + 前台可 detach + 输出环 + per-job cancel | DSH jobs；长命令/自动化受益 |
| 重启策略 | 启动自动恢复所有被中断普通会话；崩溃循环→恢复卡片；待审批停住等待 | DSH session-auto-resume；不依赖 current |
| 关闭后无客户端 | daemon 存活则任务继续到完成（受配额），不因 0 客户端中止 | 与 DSH/Codex server-side run 对齐；提供显式 stop |
| Cloud/容器 | 首期本地 worktree/shadow + 沙盒/进程/配额；预留 ExecHost/容器后端 | Codex cloud per-task container；企业/强隔离后续 |
| 历史数据/存量 | 迁移/读时修复重复投影、title/count/usage；投影只读发布值 | 已暴露 #2811/#2817/#2821/#2825 |

---

## 8. 参考源码/文档索引（本机）

**DSH**（`E:\PY\Documents\CODES\REF\BA_REF\deepseek-harness-master`）：
- `docs/defensive-patterns/conversation-and-session.zh.md`：SessionReference/refCount 回收、禁止全局 current/模块缓存、Projection 单一读路径
- `docs/agent-lifecycle.zh.md`：inbox → turn/start → step → assistant-stream → tool/result → turn/end；持久 session/event vs 实时 agent/*
- `docs/subsystems/jobs.zh.md`、`docs/persistence-changes/2026-09-30-job-session-lifecycle.zh.md`：session-owned 后台 jobs
- `packages/api/session-controller`（`src/agent.ts`、`src/control.ts`、`src/client/sessions/*`）：按 sessionId 注册/claim/inOrder、Host-wide control baseline+增量、客户端 retain/follow
- `packages/session/session-auto-resume`、`packages/session/session-checkpoint-policy`：重启自动恢复/崩溃循环恢复卡片
- `packages/workspace/experimental-worktree`（`src/session-worktree.ts`）：worktree request/投影/pre-step hold/restore
- `packages/workspace/workspace-changes`：会话工作区变更追踪

**Codex**（`E:\PY\Documents\CODES\REF\BA_REF\codex-main`）：
- `codex-rs/core/src/thread_manager.rs`、`thread_manager/registry.rs`、`thread_manager/managed.rs`、`thread_manager/shutdown.rs`：ThreadRegistry HashMap<ThreadId>、单 thread 运行/写者、agent tree suspend/shutdown
- `codex-rs/thread-store/src/local/live_writer.rs`、`thread-store/src/store.rs`：per-thread writer lock、resume 历史
- `codex-rs/app-server/README.md`：thread/resume rejoin running thread、unfinished item replay（`item/started`、最近 20k 命令输出）、thread/turn 协议
- `codex-rs/worktree/src/lib.rs`、`settings.rs`、`.worktreeinclude`：ManagedWorktree（detached HEAD/创建/清理配置）
- OpenAI Docs: Worktrees（parallel threads、Sync with local Apply/Overwrite、清理/快照恢复）、Codex cloud（每个 cloud task 独立 sandboxed container、后台并行）

> 说明：本方案把 DSH 的“服务端执行所有权 + 显式引用 + 单一投影 + 自动恢复/worktree 生命周期”和 Codex 的“线程注册表 + 单写者 + 断线重放 + Managed Worktree 产品闭环 + cloud 隔离模型”合并，剔除 Codex 跨客户端 writer lock 冲突的反面模式，并以 Liri 的会话/审批/工具现状落地分阶段改造。
