# Issue #2975 长程任务 P0 修复（2027-01-02）

## 1. 取证

- 会话：`session_mydnpwea4a1c326f5a`（13 条消息，`lastSeq=3000`，最后活动 `2027-01-02T03:50:31Z`）。
- 会话报告：单轮最多 iteration 43 / 51 round、启动 3 次子代理；长程任务不会死锁，但存在会直接打断整轮的问题。
- GitHub Issue：[cocosoft/Liri#2975](https://github.com/cocosoft/Liri/issues/2975)（`bug`、`P0`），先建 Issue 后修复。

## 2. P0-1：子代理模型路由错配

### 现场

```
03:38:12.634 info  AgentTool 描述符解析完成 {subagentType:"verification", modelOverride:null}
03:38:12.844 warn  provider 聊天失败 {provider:"DeepSeek", error:"... you passed gpt-4o-mini"}
03:38:12.847 info  trace:ai_call {model:"gpt-4o-mini", status:400, isError:true}
03:38:12.874 warn  reActLoop:all-tools-failed (consecutiveInvalidTurns:1 / max:3)
```

### 根因

1. `verification` 预设同时有 `modelTaskType: 'agent'` 与 `modelOverride.routeKey: 'chat'`；`AgentTool` 和 `ChatOrchestrator` 将非 coding 的预设一律按 `modelTaskType` 派生，忽略了显式 `routeKey: 'chat'`。
2. `AgentTool.runDirectCallLLM` 与 `SubAgentEngine.resolveAgentLlmClient` 在覆盖模型 `getByModel()` 未命中时会回退到路由 Provider，但仍把原覆盖模型名发给该 Provider；覆盖模型无归属映射时同样回退，无法证明 Provider 支持该模型。

### 修复

- `shared/utils/routeTaskPreset.ts`：新增 `resolvePresetModelTaskType(preset, fallback)`，显式 `modelOverride.routeKey` 优先。
- `AgentTool.ts`（子代理预设解析）与 `ChatOrchestrator.ts`（普通轮）统一使用该函数；`verification` 走 `CHAT`。
- 新增 `packages/tool-agent/src/tool-agent/AgentTool/agentModelSelection.ts`：
  - 覆盖模型命中 Provider ⇒ 使用覆盖模型与对应 Provider；
  - 覆盖模型有归属映射但供应商不可用 ⇒ `AI_CRED_1001` 可读失败；
  - 覆盖模型无归属映射 ⇒ 可读失败，**不再回退路由 Provider**；
  - 无覆盖模型 ⇒ 使用路由模型及其 Provider。
- `AgentTool.ts` 直调路径与 `SubAgentEngine.ts` 引擎路径共用该守卫；请求、用量记账使用同一实际模型。
- `modelRoutingGuard` 判据下沉到 `packages/infra/src/utils/aiContract/modelRoutingGuard.ts`，app 原入口改为 re-export，tool-agent 与 app 共用同一实现；`AiProviderRegistryLike` 增补可选映射查询能力。

### 回归

- `app/tests/tools/AgentTool/agentModelSelection.test.ts`：命中 / 有映射但不可用 / 无映射 / 空覆盖。
- `app/tests/tools/AgentTool/agentPresetChatRoute.test.ts`：`verification` 走 `CHAT` 且引擎收到 chat 模型。
- `app/tests/tools/AgentTool/agentModelOverrideProvider.test.ts`：直调与引擎两条路径均不回落、不调用 Provider。
- `app/tests/chat/issue1619RoutingPresets.test.ts`：显式 `routeKey` 覆盖派生任务类型的纯函数边界。

## 3. P0-2：只读 bash 在 data 目录被写授权拒绝

### 现场

```
03:38:28.481 warn  tools:bash:landlock-exec bash: exec_failed {sandboxDenied:"write"}
03:38:36.407 error BashTool bash: sandbox_init_denied
  完整性标签自检未通过（%USERPROFILE%\.pyapp\data\logs: 目标属数据目录（data），禁止授予 Low 写权限…）
03:38:36.415 warn  reActLoop:turn_blocked (consecutiveBlockedTurns:1 / max:2)
```

命令为 `cd /d ...data\logs && node -e "<只读扫描>"`；`node -e` 不被静态只读分析器判定为只读，进入 Windows 写授权后，`windowsWritableDirs()` 含 cwd `data\logs`，被 `matchControlPlaneTarget` 整条拒绝。

### 修复

- 安全边界不变：data / sessions / memory / permissions 仍**绝不**授予 Low 写权限。
- `packages/tool-runtime/src/tool-runtime/bash/bashWindowsSandbox.ts`：`WindowsWriteIsolationDeps` 新增 `controlPlaneGrantPolicy: 'fail' | 'skip'`（默认 `fail`，保持既有调用方语义）。
  - `'skip'` 时从可写授权清单剔除控制面目录并记录 `bash: windows-grant-skip-control-plane` 告警；
  - 命令仍在 Low IL 写隔离下执行，只是对这些目录没有写权限（写入由 MIC 拒绝）。
- `bashLandlockExec.ts`：Windows bash 执行传入 `controlPlaneGrantPolicy: 'skip'`；`BashExecDeps` 增补测试注入用 `winDataDir`。

### 回归

- `app/tests/tools/bashWindowsSandbox.test.ts`：
  - `execBashCommand` 以 `data/logs` 为 cwd 执行 `node -e`：进入 Low IL helper、不授权 data/logs、不回退 plain；
  - `runWithWindowsWriteIsolation` skip 策略：剔除 data/logs、其余目录正常授权并恢复；
  - 默认 fail 策略保持原拒绝语义。

## 4. 验证

- P0 定向回归：**111 pass / 0 fail**（7 files，456 expect）。
  - 含 `agentModelSelection`、`agentPresetChatRoute`、`agentModelOverrideProvider`、`issue1619RoutingPresets`、`bashWindowsSandbox`、`windowsGrantTargetFilter`、`modelRoutingGuard`。
- 直调 / 子代理引擎补充回归：**14 pass / 0 fail**（9 files）。
- 类型检查：`app`、`packages/infra`、`packages/tool-agent`、`packages/tool-runtime` 均通过。
- ESLint（改动文件）：0 error；仅既有 complexity / unused / any 告警。
- `lint:infra`：R1–R47 合规、层内环 0；`lint:fn-size`：未增长。
- 更广泛既有套件仍有基线失败（如 `tests/tools/AgentTool` 全量 48 fail、`longTaskRoutingHint` 4 fail）；抽查 `agentTasksModelName` 用 HEAD 版本亦失败，确认非本轮引入。

## 5. 状态与遗留

- 本轮 P0 修复与上一轮（后台 AI 回退、edgeTTS 冷却、provider-sync 告警去重、写循环相似度、只读 WMI/CIM 放行等）已于 2027-01-02 提交（commit `d8b25e335d`）。
- P1：长任务可见进度心跳、大工具结果截断显式告知、只读 PowerShell 包裹快速路径已随同一提交修复，详见 `issue-2975-p1-remediation-20270102.md`。
- 真机复验需重启后端后执行（本轮未启动/重启 daemon）。
- 任意 `node -e` / 非只读脚本仍进入 Low IL 写隔离，固定 1–2s 是保障写隔离的安全成本，不视为缺陷。
