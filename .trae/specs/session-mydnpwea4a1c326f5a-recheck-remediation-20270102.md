# session_mydnpwea4a1c326f5a 重启后复检问题修复（2027-01-02）

## 1. 取证

- 会话记录新增至 `seq=2444`、11 条消息（`events.v2.jsonl` / `.messages.v1.json`）。
- 重启后日志确认上一批修复已生效：`missing format.json`、`ui:queued-inputs`、`ConfigMutationConflictError`、`SESSION_INVARIANT_VIOLATION` 均为 0；powershell 工具成功执行。
- 复检记录指向的新问题：
  - 后台 AI 链路（cron / 知识库编译 / 记忆梦境 / 演化）无可用 Provider；
  - edgeTTS 403 每次请求 5 分片 × 2 条 error；
  - `provider-sync` 启动期凭据缺失告警重复 4 轮；
  - `reactToolLoop:file_write_loop_detected` 仅因跨文件头部相似误报；
  - 只读 `Get-CimInstance` / `Get-WmiObject` 被 PowerShell 安全分析器一刀切拒绝。

## 2. 根因与修复

### 2.1 后台 AI 链路退化

- 实测 DB 路由：`scheduled` / `quick` / `summary` 指向 SiliconFlow 的 Qwen 模型，该 Provider 凭据缺失未注册 ⇒ `getByModel(model)` 返回 `undefined`；`default` / `knowledge_compile` 路由指向可用的 DeepSeek 模型。
- `getDefaultAiModel`（知识库编译）此前读 `aiService.getDefaultModel()`，该值来自 `AIService` 旧内存配置且从未从 DB 回填，恒为空。
- 修复：
  - 新增 `packages/infra/src/utils/aiContract/providerFallback.ts`：统一「首选任务路由 → Provider → 默认路由回退 →（可选）默认 Provider」解析，回退显式告警；日志由调用方注入，避免 infra utils 反向依赖 monitoring 形成层内环。
  - 接入 `app/src/tasks/cron/startCronEngine.ts`（回退后的 model 同时透传给 `CronExecutor`，避免把 Qwen 模型名发给 DeepSeek）、`MemoryDreamService`、`PersonalityReflector`、`AdaptationEvolutionService`。
  - `app/src/entrypoints/aiOpsPortImpl.ts` 的 `getDefaultAiModel` 改为经 DB `knowledge_compile` 路由解析，失败再回退 `default` 路由。
  - 知识库编译调度器 `runOnStart` 同时受用户配置与默认模型可用性约束。
- 真机 DB 探针结果：`scheduled`/`quick`/`summary` 回退到 `deepseek-v4-flash` + DeepSeek Provider；`knowledge_compile` 直接命中 DeepSeek。
- 测试：`app/tests/ai/providerFallback.test.ts`。

### 2.2 edgeTTS 403 重复错误

- 修复：`EdgeTTSProvider` 在握手失败后进入 60s 冷却窗口，窗口内后续分片快速失败、不再建立 WebSocket；同一窗口内失败日志只上报一次（由分片层汇总为首条错误），仍返回结构化失败结果。
- 测试：`app/tests/voice/edgeTTS.test.ts` 新增冷却窗口用例。

### 2.3 provider-sync 启动期重复告警

- 修复：`ProviderSyncService` 按 provider id 对「凭据缺失」告警做 60s 去重；同步成功后清除该 provider 的去重状态。
- 测试：`app/tests/ai/providerSyncIdempotent.test.ts` 新增重复同步只告警一次用例。

### 2.4 文件产出循环检测跨文件误报

- 修复：`ToolResultPostProcess._detectFileWriteLoop` 在「头部相同」之外增加全文行集合 Jaccard 相似度（阈值 0.5）；相同样板 import/头部但正文不同的临时脚本不再触发，内容真正相同/高度相似的多文件仍触发。
- 测试：`app/tests/chat/toolResultWriteLoopSimilarity.test.ts`（为避免被支持等级台账误判为 `file_write` 专属证据，文件名不含 `fileWrite` 前缀）。

### 2.5 只读 WMI/CIM 诊断被误拒

- 修复：`powerShellSecurityAnalyzer` 仅拒绝 WMI/CIM 写操作与方法调用（`Set-*` / `Invoke-*` / `New-*` / `Remove-*`），放行 `Get-CimInstance` / `Get-WmiObject` 只读查询，与既有只读命令白名单及权限测试口径对齐。
- 测试：`app/tests/tools/powerShellWmiReadOnly.test.ts`。

## 3. 验证

- `app` / `packages/infra` / `packages/dream` / `packages/service` / `packages/tool-runtime` typecheck 通过；
- 本轮定向回归：**52 pass / 0 fail**（7 files）；
- `lint:infra` 通过（R1–R47，层内环 0）；
- `lint:fn-size` 未增长；
- 已知非本轮改动导致的存量失败：`providerManagerOwnerScope.test.ts` 静态 SQL 计数、`balanceRecurringWarn.test.ts` 的 `LIRI_HOME` 重定向、`memoryDreamKnowledgeSync.test.ts` 旧版单数值水位；均与本轮修改文件无交集。

## 4. 仍未处理的体验项

- 只读 PowerShell 包裹（单条、可证明只读）已通过 `bashReadOnly.ts` 走快速路径（P1，随 commit `d8b25e335d` 修复）；任意 `node -e` / 非只读脚本仍按非只读处理，每次 grant/revoke 约 1–2s 是写隔离的安全成本。
- SiliconFlow / 智谱AI 的 DB 供应商为 `__stored__` 占位但凭据文件无条目；当前通过回退默认模型保证后台链路可用，若用户希望严格使用这些模型，需要到「模型管理 → 供应商」重新填写 API Key。
