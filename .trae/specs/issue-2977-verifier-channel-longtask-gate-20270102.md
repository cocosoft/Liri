# Issue #2977 复检：LRO 验证器通道与长任务误升级修复（2027-01-02）

## 1. 取证

- 会话 `session_mydnpwea4a1c326f5a` 已增长至 54 条消息、`lastSeq=11520`。
- 05:17（本地 13:17）代码/进程更新后，#2975、#2976 的旧修复已落地，旧堵点未复发；但：
  - 05:42 / 06:22 的 PDCA 步骤中，`query:verifierAgent 验证响应 JSON 解析失败 {responsePreview:"", failClosed:true}` 反复出现，随后 `verifier_escalate`、`step_unverified`、依赖步骤级联阻断。
  - 05:41 / 06:22 出现 `pdca:long_task_signal_escalation`，用户消息长度仅 11，`planSourceLength=3246`（其中 `assistantLength=3196`），随后强制分解。
- GitHub Issue：[cocosoft/Liri#2977](https://github.com/cocosoft/Liri/issues/2977)（`bug`、`P0`、`P1`）。

## 2. P0：LRO 步骤验证器复用 executor 通道，契约错配

### 根因

- `app/src/tasks/lro/stepExecution.ts` 的 `deps.callModel` 固定调用 `executor({ systemPrompt: EXECUTOR_ROLE.systemPrompt, userPrompt: execPrompt + conversationContext, tools: roleToolNames(EXECUTOR_ROLE), roleId: 'executor', ... })`，把传入 `msgs` 全部压成 userPrompt，并注入执行器工具。
- `TAORLoop`（#2976）在 `verifierModel` 缺省时回落至该 `deps.callModel`。
- `VerifierAgent` 构造的是 `system='你是一个严格的代码审查员。只输出 JSON。'` + `user=buildVerificationPrompt(...)`，要求纯 JSON、无工具；落到 executor 通道后角色提示词被吞、工具被挂载，模型返回空正文/非 JSON，验证失败 ESCALATE。

### 修复

- 新增 `app/src/tasks/lro/verifierCallModel.ts`：
  - 从 VerifierAgent 传入的消息中提取 systemPrompt 与 userPrompt，保留其契约；
  - 调用 executor 时显式传 `tools: []`、`taskType: 'chat'`、`roleId: 'verifier'`；
  - 复用 executor 的模型路由/预算/隔离能力，不经过执行器角色包装。
- `TAORLoop` 新增 `setVerifierModelFallback(fn)`：
  - 仅当 `verifierModel` 尚未显式配置时设置步骤级回落通道；
  - 已有显式 verifierModel（用户角色模型/工厂注入）不被覆盖。
- `stepExecution.executeSingleStep` 拿到步骤 loop 后注入上述独立验证器通道。

### 回归

- `app/tests/tasks/lroVerifierCallModel.test.ts`：executor 收到 `systemPrompt`/`userPrompt`、`tools:[]`、`roleId:'verifier'`、`taskType:'chat'`。
- `app/tests/tasks/lroStepVerifierChannel.test.ts`：`executeSingleStep` 真实注入独立通道并可由验证器调用。
- `app/tests/query/taorVerifierCallModelFallback.test.ts`：步骤级 fallback 不覆盖显式 verifierModel；缺省时生效。

## 3. P1：短消息/收尾句触发长任务误升级

### 根因

- `shouldEscalateLongTask` 只看 `longTask + !codeMode + userMessageCount>=2`；
- `onLongTaskSignal` 用助手的刚生成长报告作为 planSource 并传 `forceDecompose:true`；
- 用户本轮仅 11 字的复核/确认消息时，就会被扩成新 PDCA 任务并强制分解。

### 修复

- `app/src/chat/longTaskEscalation.ts`：
  - 新增 `LONG_TASK_ESCALATION_MIN_USER_CHARS = 20`；
  - 输入新增可选 `userMessageText` / `userMessageLength`；
  - 短于最小内容量的本轮用户消息不自动升级；
  - 命中既有 `isConversationalClosing`（继续/收尾/确认短句）不自动升级；
  - 未提供新字段时保持旧行为，兼容既有调用方。
- `app/src/chat/manager/pdcaLaunch.ts` 的 `onLongTaskSignal` 传入本轮最后一条用户消息文本与长度。

### 回归

- `app/tests/chat/longTaskRouting.test.ts`：新增「继续」「代码做了变更，请复检」不升级；达到最小长度的实质任务仍允许升级；既有升级/不升级用例保持通过。

## 4. 未修改项

- **P2 `step_unverified` 语义**：注释称不追溯改红，但运行时会触发硬依赖阻断；本例先修复验证器契约，不改变依赖/断言语义，待产品确认后统一。
- 05:18 窗口的 Inbox 审批阻塞问题在 06:15 后代码变更窗口中未见复发，当前代码已带 `resolveApprovalMode` / `auto-local` 接线；本轮不重复修改。

## 5. 验证

- #2977 新增/相关套件：**36 pass / 0 fail**（6 files）。
- #2975/#2976 + LRO 步骤回归：**159 pass / 0 fail**（16 files）。
- #2975 P1 套件：**107 pass / 0 fail**（11 files）。
- 类型检查：`app`、`packages/query`、`packages/tool-agent` 通过。
- 改动文件 ESLint 0 error；`lint:infra` R1–R47 合规；`lint:fn-size` 未增长。

## 6. 状态

- 本轮改动与此前 #2975/#2976 修复仍在共享工作区，**未提交、未重启后端**。
- 需重启后重新触发 PDCA 步骤，确认验证器使用独立无工具通道、能返回 JSON 并产出结论标记。
