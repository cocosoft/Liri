# Issue #2975 长程任务 P1 修复（2027-01-02）

## 1. 取证

来源：`session_mydnpwea4a1c326f5a` 长程任务实测报告（P1 部分）。

- 单 turn 可达 4.7 分钟无用户可见输出：`chatStream:完成 durationMs:280844, contentLength:8539`。
- 大工具结果静默裁剪：`tool_result:context_replaced { toolName:"bash", fullChars:37788, limit:30000, previewChars:7844, reason:"single_budget" }`。
- Windows 沙箱固定开销：`node -e` / `powershell -Command` 等任意脚本每次 1–2s grant/revoke。
- 噪音项：edgeTTS 403、`provider-sync` 重复告警、权限默认放行 warn、历史污染清洗。

## 2. 修复

### 2.1 长任务可见进度心跳

### 根因

`ChatOrchestrator.streamMessage` 只在“单个 `next()` 超过心跳间隔”时补发可见 status；工具轮
`streamMessageToolLoop` 每 5s 产出 `execution_phase`（只驱动浮动进度栏），旧计时把任何 chunk
都算作活动 ⇒ 可见心跳计时被持续复位，长工具轮中永不出现“仍在运行”。

### 修复

- 新增 `app/src/chat/orchestrator/streamActivityVisibility.ts`：
  - `execution_phase`、`context_state`、`usage`、`done` 不算用户可见输出；
  - `status` 且命中 `isTransientStatusType`（AI_THINKING / TOOL_RUNNING / TOOL_COMPLETED /
    TOOL_FAILED）不算可见输出；
  - 真正文本 / thinking / tool_call / 可见状态算可见。
- `ChatOrchestrator.ts`：
  - `lastActivityAt` 改为 `lastVisibleActivityAt`；
  - 等待超时分支按“距上次可见输出”计算；
  - 收到非可见 chunk 后也检查间隔，达到 `STREAM_HEARTBEAT_MS`（默认 45s）即补发
    `⏳ 仍在运行…（已 N 秒无新输出）`；可见 chunk 才复位计时。
- 心跳仍纯前端可见、不落库、不入模型请求、不复位看门狗。

### 回归

- `app/tests/chat/orchestrator/streamActivityVisibility.test.ts`：可见性判据。
- `app/tests/chat/orchestrator/streamHeartbeatToolProgress.test.ts`：仅产出非可见状态块时仍补发心跳。
- `app/tests/chat/orchestrator/streamHeartbeat.test.ts`：既有静默心跳 / 连续输出用例保持通过。

### 2.2 大工具结果截断显式告知

### 修复

- `packages/tool/src/tool/services/ToolResultPersister.ts`：
  - `buildPathRefNotice` 增加详情参数：明确写出“已截断”、原文/预览字符数、触发预算
    （单条或单轮聚合）及完整内容路径；旧无参文案保持兼容；
  - 上下文侧替换提示与持久化侧改写都使用带详情的通知，保证模型能直接看到；
  - 上下文侧 metadata 增加 `toolResultTruncated`、`toolResultTruncationReason`、
    `toolResultLimit`，完整内容仍落盘并可通过 `file_read` 读取；
  - `tool_result:context_replaced` 由 info 提升为 warning，并带 `path`；
    持久化侧新增 `tool_result:persisted_truncated` warning。

### 回归

- `app/tests/tools/ToolResultPersister.test.ts`：通知含“已截断”/原文字符数/预算标签，
  metadata 标记正确，warning 级别被调用；既有预览 / 持久化 / 幂等用例保持通过。

### 2.3 Windows 沙箱固定开销

- 复用既有 PowerShell 只读分析器，新增 `packages/tool-runtime/src/tool-runtime/bash/bashReadOnly.ts`：
  - 对可证明只读的单条 `powershell/pwsh -Command`（允许只读 `cd` 前缀）走 Bash 只读快速路径，
    跳过 Low IL grant/revoke；
  - `-EncodedCommand`、多段命令、写 cmdlet、任意 `node -e` 脚本维持原有进入沙箱行为。
- `BashTool.ts` 的执行门控、`sandboxCoversAsk` 与 `isReadOnly` 接入同一判据。
- P0 的 `controlPlaneGrantPolicy: 'skip'` 已覆盖 data 目录 cwd 场景（不再因 data/logs 被授权门禁拒绝）。
- 回归：`app/tests/tools/bashPowerShellReadOnlyFastPath.test.ts`，既有 PowerShell 包装/审批/沙箱测试保持通过。

### 2.4 噪音项

- edgeTTS 403 冷却/日志去重、provider-sync 凭据缺失告警去重、写循环相似度、只读 WMI/CIM 放行已在前一轮工作区修复。
- 权限默认放行告警现有 `defaultAllowWarnedTools` 已按工具去重；历史污染清洗是旧数据残留，不改发送前防御逻辑。

## 3. 验证

- P1 定向回归：**106 pass / 0 fail**（11 files）。
- P1 补跑（工具轮 / 看门狗 / PowerShell / 审批路径）：**58 pass / 0 fail**（6 files）。
- P0 回归：**111 pass / 0 fail**（7 files）。
- 类型检查：`app`、`packages/tool`、`packages/tool-runtime` 通过（`packages/infra`、`tool-agent` 前置轮已通过）。
- ESlint（改动文件）：0 error。
- `lint:infra`：R1–R47 合规、层内环 0；`lint:fn-size`：未增长。
- 既有更广套件基线失败仍在（如 `tests/tools/AgentTool` 全量、`longTaskRoutingHint`），抽查用 HEAD 版本可复现，非本轮引入。

## 4. 仍未改变的客观约束

- 任意 `node -e` / 非只读 `powershell -Command` 仍进入 Low IL 写隔离，固定 1–2s 是保障写隔离的安全成本；
  本轮未用“猜测只读”方式跳过，以免把任意脚本误判为只读导致越界写。
- 235 万 inputTokens / 62s 子代理 / 48% 上下文等是大任务工作量指标，不是预算或死锁缺陷；压缩阈值、
  token 预算停止与循环检测在本会话中均健康。
- 已于 2027-01-02 提交（commit `d8b25e335d`）；后端尚未重启，需重启后真机会话复验。
