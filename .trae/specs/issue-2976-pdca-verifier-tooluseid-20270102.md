# Issue #2976 重启后复检 P0/P1 修复（2027-01-02）

## 1. 取证

- 会话 `session_mydnpwea4a1c326f5a` 已增长至 37 条消息、`lastSeq=7751`。
- 2027-01-02 12:43（本地）后端重启后的新窗口：
  - 旧堵点（子代理 gpt-4o-mini、data 目录写授权、后台 AI 降级等）未复发。
  - 04:53 的 PDCA 运行中，4 步计划只有 2 步进入执行，且均 `step_unverified`；依赖步骤被阻断。
  - 04:46–04:51 的 verification 子代理中，内层工具失败记录全部复用父级 `agent` 调用的 toolCallId。
- GitHub Issue：[cocosoft/Liri#2976](https://github.com/cocosoft/Liri/issues/2976)（`bug`、`P0`、`P1`）。

## 2. P0：PDCA 步骤验证器未注入 callModel

### 现场

- `04:53:09–04:53:13`：步骤内的 TAOR 工具 `powershell` / `glob` 均成功，随后：
  - `query:verifierAgent VerifierAgent 未设置 callModel，跳过验证`
  - `query:taorLoop 验证器升级：无法确定修改正确性`
  - `query:taorLoop TAOR loop token budget stop {reason:"verifier_escalate"}`
  - `tasks:planDrivenLoop 步骤目标未达成（结论标记）{verdict:"step_unverified",terminationReason:"verifier_escalate"}`
  - 后续 step-3/step-4 因 `前驱 step-1 执行失败` 硬依赖阻断。

### 根因

- `packages/query/src/query/TAORLoop.ts` 的 `_initRunState()` 只在 `taorConfig.verifierModel` 存在时调用
  `verifier.setCallModel(...)`。
- 未配置独立 verifier 角色时 `verifierModel` 为 null；`TAORLoopConfig` 约定"为 null 则共享主模型"，
  但实现没有回落到 `deps.callModel`。
- `VerifierAgent` 在无 callModel 时按 fail-closed 返回 ESCALATE；`TAORLoop` 随即以 `verifier_escalate`
  在首轮结束，PDCA 步骤无法产出 `[STEP_STATUS]` 结论标记。

### 修复

- `_initRunState` 改为：
  - 显式 `verifierModel` 优先；
  - 缺省使用 `deps.callModel` 作为验证器模型。
- 未放宽 `VerifierAgent` 自身的 fail-closed 语义：没有调用能力的裸实例仍返回 ESCALATE；
  修复的是 TAORLoop 的接线缺失。

### 回归

- `app/tests/query/taorVerifierCallModelFallback.test.ts`：
  - 未传 verifierModel ⇒ 验证器 callModel === deps.callModel；
  - 显式 verifierModel ⇒ 仍优先使用独立模型。
- `tests/query/verifierFailClosed.test.ts` 等既有 fail-closed 合同保持通过。

## 3. P1：子代理内层工具复用父级 toolCallId

### 现场

`call_00_CGIp8UImIsa5QL8Ysq530232` 同时是父级 `agent` 调用 ID，又出现在 04:47:04、04:50:29、
04:51:04、04:51:25、04:51:39 的 verification 子代理内层 `powershell:execution_failed` 记录中。

### 根因

`SubAgentEngine.executeToolCall()` 把继承的 `toolContext` 原样传入内层 `tool.execute()`，
未将当前内层调用的 `toolCall.id` 写入 `toolUseId`，导致所有内层工具看到父级 agent 调用的 ID。

### 修复

- `executeToolCall` 传入内层工具时使用新对象并覆盖 `toolUseId: toolCall.id`；
  不修改父级上下文对象，保留 `agentId` / `sessionId` / `subagentDepth` 等继承字段。
- 工具不存在时，错误文案补充当前子代理的可用工具（wire 名，最多列 30 个），帮助模型自纠，
  避免只看到 `Tool 'file_write' not found` 后继续重复误调。

### 回归

- `app/tests/tools/AgentTool/subAgentEngineToolUseId.test.ts`：
  - 父上下文 `toolUseId=parent-agent-call-id`、内层调用 `id=inner-tool-call-1` ⇒ 内层工具收到内层 id；
  - 未知工具错误包含 `Available tools: ...`，`failureKind=not_found`。

## 4. 观察项边界

- **file_write not found**：内置 verification 的 `disallowedTools` 已包含 `file_write`/`file_edit`/
  `write_project_file`；现有定义裁剪测试证明工具定义不会包含它们。本次通过可用工具提示改善自纠
  能力，不把“模型误调”误判成注册表缺失。
- **300s 超时**：同一时刻的 provider abort、SubAgentEngine 与 reactLoop 的“预期中断”属于子代理
  自身在途 LLM 请求被超时取消；日志不能证明父级 LLM 流被错误取消，本轮不修改超时/取消语义。
- **PowerShell node -e 引号丢失**：Windows PowerShell 5.1 向 native 程序传参的既有行为；环境提示已
  建议用 `file_write` 写临时脚本后执行，本轮不以放松安全或改写任意命令来绕过。
- **AgentTool 测试目录退出码 1**：本环境 HEAD 基线上已存在失败；本轮未将其当作新缺陷修复。

## 5. 验证

- #2976 新回归 + #2975 P0 套件：**123 pass / 0 fail**（10 files）。
- #2975 P1 套件：**106 pass / 0 fail**（11 files）。
- TAOR/验证器套件：128 pass / 6 fail；其中 6 fail 在 HEAD 版本同样复现（非本轮引入）。
- PDCA 前置依赖/步骤判定测试：61 pass / 3 fail；失败用例使用假 TAOR 循环，不经过 `TAORLoop._initRunState`，
  且本环境基线已存在。
- 类型检查：`app`、`packages/query`、`packages/tool-agent` 通过。
- 改动文件 ESLint 0 error；`lint:infra` R1–R47 合规；`lint:fn-size` 未增长。

## 6. 状态

- P0 接线（`TAORLoop` 验证器 callModel 回落）与两份回归测试已提交 `c8a4a7d743`；P1 生产接线（`SubAgentEngine` 内层 toolUseId + Available tools）已随前轮提交 `d8b25e335d`。
- 后端已重启（2027-01-02T05:17:04.448Z，PID 3296，`buildCommit=c8a4a7d743` = HEAD）；`/health` 与 `/v1/sessions?lite=true&paginated=1&limit=2` 均返回 200。
- 剩余真机复验：重启后重新触发一次 PDCA 步骤，确认验证器使用主模型、步骤产出结论标记并解除依赖阻断（见 §7 本轮验证记录）。

## 7. 收尾验证（2027-01-02 本轮）

- 提交：`c8a4a7d743` `fix(query,agent): wire verifier callModel fallback and subagent tool call ids (#2976)`（`packages/query/src/query/TAORLoop.ts` + `taorVerifierCallModelFallback.test.ts` + `subAgentEngineToolUseId.test.ts`）。
- 定向测试重跑：#2976 新回归 + #2975 P0 套件 **121 pass / 0 fail**（10 files，479 expect）；P1 相关套件 **48 pass / 0 fail**（10 files，242 expect）。
- 类型检查：app `tsc` 0；`packages/tool-agent` tsc 0；`packages/query` 独立 tsc 仍被既有 `packages/service/src/services/prompt/PromptVersionManager.ts` 的 `ImportMeta.dir` 配置错误阻塞（非本轮改动；app tsc 已覆盖 query）。
- 门禁：`lint:env-access`、`lint:arch`（0 error / 1 外部警告）、`lint:infra`、`lint:doc-code`、`lint:fn-size`、`lint:consts` 均通过。
- 运行态：停止旧 daemon（PID 21364）后，从 `app` 执行 `bun run src/main.ts daemon`；新 PID 3296，`/health` 200，`/v1/sessions?lite=true&paginated=1&limit=2` 200。
- 真机 PDCA 复验（独立临时会话 `session_mydz0hcr5ab4d3c1b6`，不触碰用户既有会话）：创建 temporary 会话后 `POST /v1/pdca/start`（只读小任务：报告 `app/package.json` 的 name/version），task `pdca_mydz0jol`。该临时会话工作区为空目录（`~/.pyapp/data/workspace/sessions/session_mydz0hcr5ab4d3c1b6`）且 `file_write` 进入人工审批 ⇒ 步骤产出失败（`ARTIFACT_MISSING` / `PDCA_GOAL_NOT_CONVERGED`），非验证器接线问题。
- 关键日志证据（2027-01-02T05:18:10Z–05:18:19Z）：`query:verifierAgent` 正常对步骤输出多轮 `REJECT` 反馈（cycleCount 1–3，含具体缺产物/待审批原因），**未出现** `VerifierAgent 未设置 callModel，跳过验证`、`verifier_escalate` 或 `step_unverified` ⇒ P0 接线在运行态生效。
- 待补真机确认：在有真实工作区与写授权的项目会话中复跑一次 PDCA 步骤，确认产出 `[STEP_STATUS]` 结论标记并解除依赖阻断（本次临时环境未达到该条件）。临时会话已清理（`POST /v1/sessions/batch-delete` → `deleted:1`）。
