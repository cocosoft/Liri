# session_mydnpwea4a1c326f5a 会话问题分析与修复（2027-01-02）

## 1. 取证范围

- 目标会话：`session_mydnpwea4a1c326f5a`（新内核 generation 2）。
- 会话记录：`C:\Users\csdnc\.pyapp\data\session-kernel\s_session_mydnpwea4a1c326f5a\` 的 `events.v2.jsonl`（1688 事件 / 4 turn）、`.messages.v1.json`（9 条消息）、`metadata.json`。
- 日志：`C:\Users\csdnc\.pyapp\data\logs\app.log`（2027-01-01T23:30Z–2027-01-02T01:30Z，6791 条）。
- 只读分析用户数据；未改写会话记录。

## 2. 已确认并修复的问题

### 2.1 新会话 metadata-only 窗口读链 500（missing format.json）

- 证据：会话创建于 00:01:49Z，`format.json` 落盘于 00:03:52Z；窗口内 `session format unsupported: missing format.json` 24 条、input-queue 500 24 条、gateway 元数据读取失败 40 条。
- 根因：`SessionGateway.createSession` 先写 metadata sidecar（`SessionMetadataSidecar` 会 `mkdir` 会话目录），内核 `format.json` 要等首次写打开才生成；读路径 `openReadOnly/stat/list` 对 `missingFormat` 直接抛错。
- 修复（新内核读路径，不改旧存储）：`JsonlSessionPersistence` 新增 `readReadableFormatGeneration`：当目录**没有任何事件日志文件**且缺 `format.json` 时视作空会话（generation=当前代、lastSeq=0）；一旦存在 `events*.jsonl(.gz)` 却缺 `format.json` 仍 fail-closed（`missing-format`）。
- 测试：`app/tests/session/kernelMissingFormatReadTolerance.test.ts`。

### 2.2 并发接管下流式收尾越权闭合别的 turn + 重复 turn/end 判违规

- 证据：turn 2 于 00:15:21Z 由 auto_takeover 以 `stop/superseded_by_auto_takeover` 收口；PDCA 接管轮 turn 3 启动后，流式 `_writeTurnEnd` 以「事件日志最大 turn」=3 抢先闭合，PDCA 在 00:17:47Z 收尾时再写同一 turn/end，00:17:51Z 被内核判 `SESSION_INVARIANT_VIOLATION`，但日志只留 `reason`。
- 根因：`streamFinalize._writeTurnEnd` 使用 `getStreamMaxTurn` 而非本流实际分配的 `turnNo`；`turnOwnership` 收口旧轮未登记内存终态；新内核把重复 `turn/end` 作为 `ILLEGAL_TRANSITION` 拒绝，而调用方仍按旧 `duplicate-turn-end` 做幂等。
- 修复：
  - `streamMessageFlow` 透传 `turnTrace.turnNo` → `ChatOrchestratorHost._finalizeStreamMessage` → `ChatStreamFinalize._writeTurnEnd`，只闭合本流 turn；
  - `turnOwnership` 收口旧轮后 `markTurnEnded`；
  - `kernelStreamAppend` 对「`turn/end` + `turn/end without open turn`」保持 `duplicate-turn-end` 幂等语义，同时保留结构化 violation。
- 观测修复：`SessionAppendFailure`/`ScopedStreamAppendResult` 新增 `violation`（与 `message`）；`eventLogStore` 日志输出 `violationCode/Seq/Turn/Detail`，不再丢失 `TURN_OVERLAP`、`ILLEGAL_TRANSITION` 等现场。
- 测试：`streamFinalizeDecisionTables.test.ts`、`turnOwnershipAutoTakeover.test.ts`、`eventLogStoreKernelIntegration.test.ts`、`kernelInvariantPersistence.test.ts`。

### 2.3 PDCA / 研究接管丢失会话模型，误用全局 Gemini 客户端

- 证据：会话 `metadata.model` 为 `2b3fdf83-…`（`deepseek-v4-flash`），主聊天 108 次 request/start 均 DeepSeek；PDCA 快速路径 `buildTAORContext(sessionId, defs, undefined)` 未带模型，TAOR 取全局 `llmClient`（Google Gemini，无 API Key），00:09–00:17Z 连续 6 次 `Gemini chat failed: ECONNREFUSED`，单次 63s，最终 `failedSteps=1`。
- 修复：新增 `chat/services/sessionModelResolution.ts`（按 DB UUID → `model_id` 解析，解析失败 fail-closed）；PDCA 快速路径与研究编排把解析后的会话模型随 TAOR options 下发；审批续跑复用同一解析实现；`taorContext.sendModelRequest` 经 `getClientForModel(model)` 选择正确 Provider。
- 测试：`app/tests/chat/PdcaLauncher-progress.test.ts` 新增模型透传断言。

### 2.4 PowerShellTool 硬编码 pwsh，导致工具 0 可用与错误归因误导

- 证据：本机 `where pwsh` 无输出，仅 `powershell.exe`；`powershellWindowsSandbox.ts` program 固定 `'pwsh'`，helper `CreateProcessAsUser failed (low IL token) (GetLastError=2)` 被报成「写隔离未就绪，请运行 build:win-sandbox」；本会话 powershell 失败 3 次、成功 0 次。
- 修复：新增 `shell/powerShellExecutable.ts`：Windows 依次解析 PATH `pwsh` → `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` → PATH `powershell`；`buildPowerShellInvocation` 与 `shellExecutor` 的 `pwsh` 分支统一使用；helper 的 `GetLastError=2` 单独归因 `program-not-found` / `POWERSHELL_EXECUTABLE_NOT_FOUND`，不再建议重建 helper。
- 测试：`app/tests/tools/powershellWindowsSandbox.test.ts` 新增程序解析与程序缺失归因用例。

### 2.5 ConfigManager 稀疏 config.json 下 mutate 哈希恒冲突

- 证据：3 次 `buddy:hatch` 冲突的 `expectedHash` 恒 `7e52a696…`、`actualHash` 恒 `33a57423…`；`topLevelKeysDelta` 全是「仅内存」默认键（ai/autoUpdate/channels/features…）。`verifyConfigHash` 已按文件顶层键裁剪，`mutateConfigFile` 预检仍用完整内存 hash 对稀疏文件 hash。
- 修复：抽取 `computeFileSubsetHash` 供 verify 与 mutate 共用；`mutateConfigFile` 预检改比较「内存配置按文件键裁剪后的 hash」与文件 hash，冲突对象/日志同口径。
- 测试：`app/tests/config/configMutationSparseConfig.test.ts`（稀疏文件连续两次 mutate 成功）。

### 2.6 队列轮询失败 toast 刷屏与业务文案被吞成「操作异常」

- 证据：`QueuedInputsBar` 5s 轮询、`toastStore` error 8s；`sessionInputQueueService` 抛出后端原文「读取会话输入队列失败」，`friendlyError` 无匹配 ⇒ 兜底 `errors.operationFailed`（zh「操作异常」）。
- 修复：
  - `QueuedInputsBar` 以 `refreshErrorReportedRef` 按「故障周期」去重：同一故障只 toast/上报一次，成功恢复后重置；不再每 5s 叠加提示；
  - `friendlyError` 对不含技术标记的中文业务文案直接透传，含异常类型/系统错误码的串仍走兜底。
- 测试：`client/src/tests/queuedInputsBar.test.tsx`、`client/src/tests/friendlyError.test.ts`。

## 3. 验证记录

- `app` typecheck、`client` typecheck、`packages/tool-runtime` / `infra` / `service` typecheck 通过；
- 架构门禁 `bun run scripts/lint-architecture.ts`：0 错 0 警；
- `app` 定向回归：session 全量 **742 pass / 0 fail**（189 files），config 全量 **207 pass / 0 fail**（24 files）；PowerShell/沙箱/流式收尾/回合所有权定向 **45 + 42 pass / 0 fail**；
- `client` 定向：`queuedInputsBar.test.tsx` + `friendlyError.test.ts` **6 pass / 0 fail**；
- `lint:error-handling:check` 通过（无新增静默 catch）。

## 4. 未纳入本次修复的环境/性能项

- `edgeTTS` 握手 403 为外部服务/网络问题，仍是每片一次重试与 error 日志；
- `windows-low-il` 每次调用仍存在 icacls grant/revoke 固定开销（性能优化独立评估）；
- `PriorityBasedFailover` 引擎仍未接入 TAOR 调用链；本次已消除「会话模型丢失导致误用错误 Provider」这一确定性根因，通用 Provider 故障转移另行评估。
