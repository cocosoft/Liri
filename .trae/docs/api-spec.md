# 前后端接口清单

> **版本**: 2.13.1 | **更新**: 2026-12-25 | **状态**: 持续维护（发版前订正 + 缺口路径补录）
>
> 本文档是前后端通信的**唯一事实来源**。涉及前后端通信的开发、测试、调试场景时，**必须先查阅本文档**，确认接口是否存在、参数是否对齐，再进行编码。
>
> ✅ **2026-12-25 补录说明**：§3.35 已汇总当前前端在用但正文未逐条展开的接口路径（86 条），§3.36 汇总后端已注册但正文未逐条展开的路径（152 条）；方法/参数/返回以对应 handler 为准，后续接口改动仍需按 §0 在正文同步登记。

---

## §0 强制规则

1. **新增接口前**：必须先查本文档确认无重复，然后在本文件中新增条目。
2. **修改接口前**：必须先查本文档确认影响范围，所有调用方同步更新。
3. **前后端开发并行时**：以本文档为契约，先对齐接口定义再各自实现。
4. **PR Review 时**：检查是否涉及接口变更，如有变更必须同步更新本文档。
5. **已知缺口（标记 ❌）**：不可作为新功能参考模板，新增功能需同步补齐对应通道。

---

## §1 通信架构总览

```
┌──────────────────────────────────────────────────────────────┐
│  前端 (client/src/)                                           │
│  ┌──────────────────────┐  ┌───────────────────────────────┐ │
│  │ Tauri IPC (invoke)   │  │  HTTP (fetch/httpClient)      │ │
│  │ 优先级: 3 (兜底)     │  │  优先级: 1 (主通道)           │ │
│  └──────────┬───────────┘  └──────────────┬────────────────┘ │
│             │                              │                   │
│             │ Tauri Bridge                 │ HTTP + Bearer     │
│             ▼                              ▼                   │
│  ┌──────────────────────┐  ┌────────────────────────────────┐ │
│  │ Rust 侧车 (Tauri)    │  │ Node.js 后端 (app/src/)          │ │
│  │ client/src-tauri/    │  │ LocalHTTPService                │ │
│  │ 命令 → 内存 fallback │  │ :18990 + /v1/* routes          │ │
│  └──────────────────────┘  └────────────────────────────────┘ │
│                                                               │
│  前端调用链: HTTP → Tauri IPC → 内存 mock（3级降级）         │
└──────────────────────────────────────────────────────────────┘
```

- **主通道**: HTTP `http://127.0.0.1:{port}`（默认 18990），路径前缀 `/v1/`
- **降级通道**: Tauri IPC `@tauri-apps/api/core.invoke(method, args)`
- **事件通道**: SSE `/v1/events`、窗口事件 `window.emit('stream-chunk'/'stream-done'/'stream-error')`
- **认证**: HTTP 请求自动携带 `Authorization: Bearer {shared_secret}`（由 Tauri 侧车随机生成）
- **图例**: ✅ 前后端对齐 | ❌ 缺失（后端无实现或前端无调用方）

---

## §2 Tauri IPC 命令清单（Rust → 前端）

**定义位置**: [client/src-tauri/src/lib.rs](file:///e:/PY/Documents/CODES/PY_APP/client/src-tauri/src/lib.rs) `invoke_handler`

### §2.1 已注册命令（实际 35 个；下表保留核心命令，完整清单见下）

| # | 命令名 | 参数 | 返回值 | 前端调用方 |
|---|--------|------|--------|-----------|
| 1 | `start_backend` | 无 | `BackendStatus` | `chatService.startBackend` |
| 2 | `stop_backend` | 无 | `void` | `chatService.stopBackend` |
| 3 | `get_backend_status` | 无 | `BackendStatus` | `chatService.getBackendStatus` |
| 4 | ~~`get_backend_secret`~~ | — | 已移除（共享密钥改由 Rust 侧注入） | 无 |
| 5 | `set_backend_port` | `{ port: u16 }` | `void` | `SettingsPage.tsx` |
| 6 | `get_app_config` | 无 | `AppConfig` | `appConfigService.get` |
| 7 | `set_app_config` | `{ config: AppConfig }` | `void` | `appConfigService.set` |
| 8 | `set_backend_url` | `{ url: String }` | `void` | 无前端调用方 |
| 9 | `send_message` | `{ content, sessionId }` | `Message` | `chatService.sendMessage` (fallback) |
| 10 | `stream_message` | `{ content, sessionId }` + window | 事件流 | `chatService.streamMessage` (fallback) |
| 11 | `list_sessions` | 无 | `Vec<Session>` | `sessionService.list` (fallback) |
| 12 | `create_session` | `{ title }` | `Session` | `sessionService.create` (fallback) |
| 13 | `switch_session` | `{ id }` | `()` → 前端期望 `Session` ⚠️ | `sessionService.switch` (fallback) |
| 14 | `delete_session` | `{ id }` | `()` | `sessionService.delete` (fallback) |
| 15 | `get_current_session` | 无 | `Option<Session>` | `sessionService.getCurrent` (fallback) |
| 16 | `rename_session` | `{ id, title }` | `()` | `sessionService.rename` (fallback) |
| 17 | `list_models` | 无 | `Vec<ModelInfo>` (空数组) | 无前端调用方 |
| 18 | `list_tools` | 无 | `Vec<Tool>` | `toolService.list` (fallback) |
| 19 | `execute_tool` | `{ toolName, args }` | `Value` | `toolService.execute` (fallback) |
| 20 | `get_config` | `{ key }` | `Value` | `configService.get` (fallback) |
| 21 | `set_config` | `{ key, value }` | `()` | `configService.set` (fallback) |
| 22 | `list_config` | 无 | `HashMap` | `configService.list` (fallback) |

> ⚠️ `switch_session` Rust 返回 `()`，但前端 `tryTauri<Session>` 期望 `Session`，会触发 catch → fallback 到 memory mock。
>
> **2026-12-25 补记（`client/src-tauri/src/lib.rs` 实际 35 个）**：除上表核心命令外还注册了 `http_proxy`、`http_proxy_stream`、`http_proxy_cancel`、`get_session`、`get_session_messages`、`clear_all_sessions`、`browser_open`、`browser_navigate`、`browser_back`、`browser_forward`、`browser_reload`、`browser_close`、`browser_get_url`、`browser_read_page`。前端 `agentService` 已移除未注册的 `*_agent_*` Tauri fallback；`clipboardService`（调用不存在的 `exec_command` 与 `/v1/system/exec`）已删除。

### §2.2 窗口事件（Rust → 前端 Webview）

| 事件名 | 触发来源 | payload |
|--------|---------|---------|
| `stream-chunk` | `stream_message` LLM 增量 | `{ chunk: string, index: number }` |
| `stream-done` | `stream_message` 完成 | `{ session_id: string, done: true }` |
| `stream-error` | `stream_message` 出错 | `{ error: string }` |

---

## §3 HTTP API 清单（Node.js 后端 → 前端）

**定义位置**:
- 主路由: [LocalHTTPService.ts](file:///e:/PY/Documents/CODES/PY_APP/app/src/infrastructure/http/LocalHTTPService.ts)
- 子路由: [ModelManagementAPI.ts](file:///e:/PY/Documents/CODES/PY_APP/app/src/ai/ModelManagementAPI.ts)（通过 `tryHandleRoute` 挂载）

### §3.1 系统

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/health` | ✅ | `chatService.checkHealth`（免认证） |
| GET | `/v1/events` | ✅ | `sseService`（`client/src/services/sseService.ts`，SSE 事件总线）。伙伴域事件（2026-11-25）：`buddy:hatched`（`{name,species,personality,hatchedAt}`，首条用户消息自动孵化后广播）、`buddy:growth`（`{source,totalExperience,level,experience,experienceToNext}`，梦境完成/任务完成/互动后广播）、`buddy:updated`（`{name,species,personality}`，资料更新后广播） |
| POST | `/v1/events/external` | ✅ **2026-11-14 新增（默认关）** | 外部系统推送入口（D1）：头 `X-Liri-Signature: sha256=<hex>`（HMAC-SHA256，密钥 `LIRI_EXTERNAL_EVENT_SECRET`）、`X-Liri-Event-Id`（幂等键，必填）、`X-Liri-Thread-Id`（可选串行域）；body 为 JSON 对象。成功 `202 {success,eventId}`；`503 EXTERNAL_EVENTS_DISABLED`（流水线未启用）/ `401` 签名不符 / `409` 重复 / `429` 超速率 / `413` 超 64KB。未启用 `autonomy.policy.sources.external` 时端点恒 503（零行为） |
| POST | `/v1/system/sleep/resolve` | ✅ **2026-08-14 新增** | `systemService.resolveSleep`（休眠恢复用户决策，body `{ runMissed: boolean }`） |
| GET | `/v1/system/estop` | ✅ **2026-09-02 新增** | `systemService.getEstopStatus`（全局急停状态，响应 `{ engaged, state: { reason?, engagedAt? } \| null }`） |
| POST | `/v1/system/estop` | ✅ **2026-09-02 新增** | `systemService.engageEstop`（启用全局急停，body `{ reason? }`；暂停新消息/新 cron，不杀进行中的） |
| DELETE | `/v1/system/estop` | ✅ **2026-09-02 新增** | `systemService.disengageEstop`（解除全局急停） |
| POST | `/v1/system/shutdown` | ✅ **2026-11-12 新增** | 优雅关闭（先 `202 {status:"shutting_down"}`，再执行与 SIGINT/SIGTERM 相同的关闭链：flush 事件缓冲 + 为可中断会话写 `cleanShutdown` 标记后退出；宿主未接线 ⇒ `503`）。供 Windows 等"结束进程不投递信号"的平台使用 |

### §3.2 模型

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/models` | ✅ | `modelService.list`, `chatService.fetchModels` |
| GET | `/v1/models/orphans` | ✅ **2026-09-20 新增** | `modelService.listOrphanModels`（**供应商已被删除的模型（孤儿）**：handler `handleListOrphanModels` → `collectOrphanModels()`，判据"`provider_id` 为 UUID 且不在 `ai_providers`"；这类模型因无匹配供应商**不会出现在 `GET /v1/models`** 中，本端点供模型管理页「供应商缺失的模型」区块展示与重绑；**重绑**用既有 `PUT /v1/models/{id}` 传 `providerId`，**启用**用既有 `POST /v1/models/{id}/toggle`；返回 `{ data: [{ id, modelId, displayName, providerId, enabled, isCustom }] }`） |
| POST | `/v1/models/test` | ✅ | 无前端调用方 |
| POST | `/v1/models/probe` | ✅ **2026-08-19 新增** | `modelService.probeCapabilities`（模型能力静态探测：body `{ modelId, persist? }`（modelId 为模型名，默认 persist=true 写回 `model_registry.capabilities`）；返回 `{ data: { modelId, providerType, method: static\|skipped\|failed, tool_use, vision, persisted } }`；仅本地可静态探测 Provider（ollama `/api/show`、llamacpp `/props`），云端返回 skipped） |
| GET | `/v1/models/current` | ✅ | `modelSwitchService.getCurrent` |
|  | 响应新增 `isNonChat: boolean` 字段（v2.3） |  | 非聊天模型标记，前端据此显示警告 |
| POST | `/v1/models/switch` | ✅ | `modelSwitchService.switch` |
|  | 响应 `{ data: { modelId, modelName } }` |  | modelId=UUID, modelName=模型名 |
| GET | `/v1/models/tasks` | ✅ | `modelSwitchService.getTasks` / `getTasksWithSources` |
|  | 响应含 `sources: Record<task, 'user' \| 'seed'>`（N-46，2026-09-20） |  | `'user'` = 用户在本页显式保存过 ⇒ 该任务在 chat 类 route（chat/coding/translation/agent/scheduled）上**优先于**智能路由档位；`'seed'` = 系统播种 ⇒ 实际模型由档位决定。任务分工页据此显示「显式/跟随档位」徽章 |
|  | 响应含 `modelNames: Record<uuid, 显示名>`（N-47，2026-09-20） |  | 任务分工页据此把"已配置但不在下拉选项中的存量值"显示为真实名称（否则受控 select 静默回退显示"未设置"） |
| PUT | `/v1/models/tasks` | ✅ | `modelSwitchService.saveTasks` |
|  | 保存时对"有值键"写 `source='user'`、空串键 `deleteConfig`（N-46） |  | 空串 = 清除该任务配置（`default` 除外） |
| PUT | `/v1/models/default` | ✅ | `modelSwitchService.setDefaultModel` |

### §3.3 模型供应商（子路由: ModelManagementAPI）

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/providers` | ✅ | `providerService.list` |
| POST | `/v1/providers` | ✅ | `providerService.create` |
| GET | `/v1/providers/stats` | ✅ | `providerService.stats` |
| GET | `/v1/providers/status` | ✅ **2026-08-19 新增** | `modelService.providerStatus`（本地服务运行状态：仅 Ollama/llama.cpp；返回 `{ data: [{ providerType, running, detail?: { port?, model? } }] }`，ollama 走 `/api/tags`、llamacpp 走 `LlamaCppServerManager.getStatus`） |
| GET | `/v1/providers/{id}` | ✅ | `providerService.get` |
| PUT | `/v1/providers/{id}` | ✅ | `providerService.update` |
| DELETE | `/v1/providers/{id}` | ✅ | `providerService.remove` |
| POST | `/v1/providers/{id}/toggle` | ✅ | `providerService.toggle` |
| GET | `/v1/providers/{id}/test` | ✅ | `providerService.test` |
| GET | `/v1/providers/{id}/models` | ✅ | `providerService.fetchModels` |
| GET | `/v1/models/app-config` | ✅ | 无前端调用方 |
| GET | `/v1/models/app-config/{appType}` | ✅ | 无前端调用方 |
| PUT | `/v1/models/app-config/{appType}` | ✅ | 无前端调用方 |
| DELETE | `/v1/models/app-config/{appType}` | ✅ | 无前端调用方 |
| POST | `/v1/models/pricing/sync` | ✅ **2026-08-16 新增** | 无前端调用方（内置官方价格源同步：启动时自动执行 + 手动触发；进库前经 schema 校验，非法数据阻止写入；不覆盖 `pricingSource=manual` 的手工配置；响应 `{ data: { updated: number } }`） |

> **模型价格字段（2026-08-16 扩展）**：`GET /v1/models` 响应中 `pricing` 对象新增 `billingMode`（`token` / `per_request` / `token_and_per_request`）、`pricePerRequest`（美元/请求）、`timeBasedPricing`（分时价差数组 `[{ start, end, inputCostPerMillion?, outputCostPerMillion?, cacheReadCostPerMillion?, cacheWriteCostPerMillion? }]`，`end < start` 表示跨天时段）、`pricingSource`（`official`=官方价格自动同步 / `manual`=用户手工配置 / `default`=默认）。`POST /v1/models`（自定义模型创建）与 `PUT /v1/models/{id}`（模型更新）同样透传这 3 个字段；更新价格字段时 `pricingSource` 自动置为 `manual`（官方价格同步不再覆盖）。

### §3.3.1 llama.cpp 本地推理（2026-08-10 新增，llamacpp-integration）

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/llama/status` | ✅ | `llamaService.getStatus` |
| GET | `/v1/llama/config` | ✅ | `llamaService.getConfig` |
| PUT | `/v1/llama/config` | ✅ | `llamaService.saveConfig` |
| POST | `/v1/llama/restart` | ✅ | `llamaService.restart` |

### §3.4 用量与计费（子路由: ModelManagementAPI）

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/usage/summary` | ✅ | `usageService.summary` |
| GET | `/v1/usage/trend` | ✅ | `usageService.trend` |
| GET | `/v1/usage/models` | ✅ | `usageService.modelStats` |
| GET | `/v1/usage/providers` | ✅ | `usageService.providerStats` |
| GET | `/v1/usage/logs` | ✅ | `usageService.logs` |
| GET | `/v1/usage/cost/summary` | ✅ **v3 新增** | `usageService.getCostSummary` |
| GET | `/v1/usage/cost/records` | ✅ **v3 新增** | `usageService.getCostRecords` |
| GET | `/v1/usage/cost/range` | ✅ **v3 新增** | `usageService.getCostByDateRange` |
| GET | `/v1/usage/cost/report` | ✅ **v3 新增** | `usageService.getCostReport` |
| GET | `/v1/usage/cost/reconcile` | ✅ **v1.2 新增** | `usageService.getCostReconcile` |
| GET | `/v1/usage/balances` | ✅ **v3 新增** | `usageService.batchCheckBalance` |
| POST | `/v1/usage/balance` | ✅ **v3 新增** | `usageService.checkBalance` |
| GET | `/v1/balances` | ❌ 已移除（404，无 301 映射）→ 请使用 `/v1/usage/balances` | — |
| POST | `/v1/balance` | ❌ 已移除（404，无 301 映射）→ 请使用 `/v1/usage/balance` | — |
| GET | `/v1/pricing` | ✅ | `pricingService.list` |
| POST | `/v1/pricing` | ✅ | `pricingService.upsert` |
| DELETE | `/v1/pricing/{modelId}` | ✅ | `pricingService.remove` |

### §3.5 聊天

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| POST | `/v1/chat/completions` | ✅ | `chatService.sendMessage`, `chatService.streamMessage` |

> P0-1（2026-08-26）：请求体新增可选 `continue_from: { content, messageId? }`——流中断续写：后端把已生成内容作为 assistant 上下文注入，"请从中断处继续"，用于自动恢复而非从头重发。
> P1-1（2026-08-26）：SSE 事件 `__pyapp_error_code` 新增 `STREAM_INTERRUPTED`——前端据此识别"可恢复的流中断"并触发自动续写/重试。
> `work_mode`（2026-10-04，Spec [plan-do-mode.md](../specs/plan-do-mode.md)）：请求体可选字段，取值 `plan` | `do`，来源=会话 `metadata.workMode`（前端按当前会话派生，缺省 `plan`）；后端消费语义：`plan` 追加规划系统提示（不产出最终交付物），`do`/缺省行为不变；非法值 ⇒ **400** `INVALID_WORK_MODE`（fail loud，不静默忽略）。

#### §3.5.1 SSE 流式事件协议（P2-4 固化）

`POST /v1/chat/completions`（`stream:true`）以 SSE 返回，每行 `data: <JSON>`。前端解析：[parseSseChunk](client/src/services/chatService.ts)、[chat-message.slice.ts streamMessage](client/src/stores/chat/chat-message.slice.ts)。

**`__pyapp_type` 枚举**（后端 [chat-handlers.ts](app/src/infrastructure/http/handlers/chat-handlers.ts) 转发 `ChatStreamChunk.type`）：

| __pyapp_type | 关键字段 | 含义 |
|--------------|---------|------|
| `text` | `choices[0].delta.content`, `__pyapp_text_replace` | 流式文本增量；`__pyapp_text_replace=true` = **正文取代**（见下方约定） |
| `thinking` | `choices[0].delta.content` | 思考过程（前端 thinking 块） |
| `status` | `__pyapp_status_type` | 状态提示（`ai_thinking`/`retry`/`task_all_done`/`resume`/**`tool_retry`**） |
| `context_state` | `watermarkState` | 上下文水位（压缩/召回） |
| `error` | `__pyapp_error_code` | 流式错误（前端渲染错误块） |
| `tool_call` | `__pyapp_tool_status`, `choices[0].delta.tool_calls` | 工具调用块（status: running/completed/failed） |
| `question` | `__pyapp_question` | ask_user_question 交互（前端 question 块） |
| `todo` | `todoData` | 任务列表块 |
| `usage` | `choices[0].finish_reason`, `usage` | 用量统计 + finishReason（`length`=截断） |
| `execution_phase` | `executionPhase` | 执行阶段进度 |
| `tool_completed` | `tool_call_id`, `result_data`（含 `pendingApproval`） | 工具完成事件（生图/审批等待态） |

**约定**：
- `statusType` 联合类型已含 `tool_retry`（后端 CoreAPI.ts 与前端 chatService.ts 同步，改动需双端一致）
- 审批等待态通过 `tool_completed` + `result_data.pendingApproval === true` 传递，非 error 语义
- 请求体可选字段 `assistant_message_id`（P0 根治，2026-08-14）：前端流式消息 id（`crypto.randomUUID`），后端 `createAssistantMessage` 复用它作消息 id，使 `PUT /v1/sessions/{id}/messages/{mid}/blocks`（updateMessageBlocks）直接命中落盘，刷新后 blocks 与流式一致；缺省时后端自动生成 `msg-{timestamp}-{suffix}`
- 事件总线 `/v1/events`（`broadcastEvent` → 前端 `sseService.on`）与对话流内转发**并存**：长程任务等无活跃 chatStream 的场景走事件总线
- `session:paused`（根因 C）：崩溃恢复把会话标记 PAUSED 后主动推送 `{ sessionId, reason: 'crash_recovery', crashedAt }`，前端展示"会话已暂停"提示（[chat store index.ts](client/src/stores/chat/index.ts)）
- **正文取代（O2-4，2026-09-24）**：`text` 事件可带 `__pyapp_text_replace: true`，表示**该 delta 取代本消息此前已下发的正文**（续接/重试轮的首个 delta）。语义来源：后端每轮把 `assistantMessage.content` **整体替换**为本轮文本（[ReActToolLoop.ts](app/src/chat/ReActToolLoop.ts) `existingMsg.content = repairedContent`），前端派生层此前只 append ⇒ 出现重复段落且流内 ≠ 落盘（违反 `project_rules §1.6`「所见即所存」）。**双端契约（三处必须同批同步）**：① 后端发送 [reactEventsToChunks.ts](app/src/chat/reactEventsToChunks.ts) + resume 序列化 [chat-handlers.ts](app/src/infrastructure/http/handlers/chat-handlers.ts) `serializeResumeChunk`；② 前端**两处**解析 [chatService.ts](client/src/services/chatService.ts)（`parseSseChunk` 与主链路内联解析——历史上漏改一处曾致漂移，见 AB-9）；③ 派生层 [deriveConversationBlocks.ts](client/src/stores/chat/deriveConversationBlocks.ts) `resetTrailingTextBlock()`（清**尾部**正文块 + `content`）。持久化事件 `assistant/text` 同名字段（[eventPayloads.ts](app/src/chat/types/eventPayloads.ts)）保证刷新/轨迹回放与实时流一致。

### §3.6 会话

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/sessions` | ✅ | `sessionService.list` |
| POST | `/v1/sessions` | ✅ | `sessionService.create` |
| DELETE | `/v1/sessions` | ✅ | `sessionService.clearAll` |
| POST | `/v1/sessions/batch-delete` | ✅ | `sessionService.batchDelete`（**A′，2026-09-23**：按显式 id 列表批删；`ids` 非空数组且元素 `/^[A-Za-z0-9_-]{1,128}$/`、≤5000，否则 400；单个失败不中断，返回 `{success,deleted,failed}`；全失败 ⇒ 500。前端"清空历史"由此 1 个请求完成，作用域由前端按 id 判定，消除前后端口径不一致） |
| GET | `/v1/sessions/current` | ✅ | `sessionService.getCurrent` |
| GET | `/v1/sessions/{id}` | ✅ | `sessionService.get` |
| PUT | `/v1/sessions/{id}` | ✅ | `sessionService.rename` |
| PATCH | `/v1/sessions/{id}/meta` | ✅ M1-T1.3 | `sessionService.updateSessionMeta` / `sessionService.setPinned`（body `{ model?, provider_id?, workspace_id?, tasks_override?, pinned?, work_mode?, tool_profile?, workspace_path?, security_tier? }`；**`security_tier`（2026-12-19，P0 默认安全）**：取值 `workspace`（仅工作区：`auto-local`+`default`+沙箱 `standard`）\|`ask`（需确认：`ask`+`plan`+`standard`）\|`full`（全开：`ask`+`bypass`+沙箱 `full`，沙箱总开关仍开）；由 `resolveSecurityTier` 单一映射写入会话级 `approvalMode`/`permissionMode` 及会话级沙箱权限位 `sandboxPermissionLevel`（缺省跟随全局；**不修改**进程级 `sandbox.permissionLevel`，该值走 `PUT /v1/sandbox/config` 或 CLI `/permissions tier set`）；非法值或与显式 `approval_mode`/`permission_mode` 混用 ⇒ **400**；成功响应追加 `security_preset` 回显；**pinned-only 更新不 touch updatedAt**，防列表重排；`pinned` 必须严格 boolean，非法值 400；`work_mode` 取值 `plan`\|`do`（写入会话 `metadata.workMode`，配置类字段会 touch updatedAt），非法值 400；**`tool_profile`（P4b，2026-10-16）**：字符串数组，元素须为已登记能力标签（`tools/toolProfile.ts` 的 `TOOL_PROFILE_CATEGORIES` 键集，当前 `media`\|`coding`）⇒ 写入会话 `metadata.toolProfile`，经 `resolveToolProfileCategories()` 把对应工具类别追加进本会话可见白名单（TG-4）；非数组 / 含非字符串 / 含未登记标签 ⇒ **400**（fail loud，不静默忽略）；配置类字段会 touch updatedAt；**程序化写入口**——用户级可见性控制仍走 `PUT /v1/settings/tools`；驱动侧栏「固定到顶部」持久化 + 会话列表置顶排序 + 输入区 Plan/Do 切换；**`workspace_path`（2026-12-05）**：绝对路径 + 已存在目录，写入会话 `metadata.workspacePath`；`null` = **清除会话覆盖**（回落到项目目录 / 兜底目录）；流式中 / 严格边界会话 ⇒ **409**（`SESSION_STREAMING` / `WORKSPACE_STRICT`）；成功响应追加 `workspace`（同 `GET .../workspace` 载荷）并落 `session/workspace_changed` 事件） |
| GET | `/v1/sessions/{id}/workspace` | ✅ **2026-12-05 新增** | `sessionService.getWorkspaceInfo`（头部「工作目录」chip）。返回 `{ effectiveCwd, source: 'session'\|'project'\|'bare-default', configuredWorkspace, projectId, roots, status: 'ok'\|'missing', strict, isStreaming }`；与工具实际 cwd / 系统提示同源解析（`chat/services/sessionWorkspaceInfo`）；会话不存在 / 跨身份 ⇒ 404 |
| DELETE | `/v1/sessions/{id}` | ✅ | `sessionService.delete`（**M2-T2.2** 级联：会话删除 → 引擎中止 ✓ → 孤儿审批项关闭（pending/processing → dismissed，/v1/inbox 不残留可答复项）→ 检查点/事件日志/协商状态清理 ✓；通道为 bot 级长连接，无 per-session 订阅需退订） |
| POST | `/v1/sessions/{id}/switch` | ✅ | `sessionService.switch` |
| GET | `/v1/sessions/{id}/messages` | ✅ | `sessionService.getMessages` / `sessionService.loadConversation`（KB-LONG-SESSION：支持 `?limit&before` 分页——`limit>0` 取末尾 limit 条并返回 `{ messages, hasMore }`，`before` 为 lastEventSeq 游标加载更早；不传 limit 返回数组全量，兼容旧格式） |
|  | **读源（N-52 修复，2026-09-20）** |  | 主源为**事件派生**（`事件派生(agg) + 投影覆盖`，按 `lastEventSeq` 排序；同一 messageId 自动去重）；取不到事件日志实例或派生为空时**降级为投影**（`messages.jsonl`）纯读。删除的轮次由会话元数据 `deletedMessageRanges` 墓碑在读时过滤（N-50） |
| GET | `/v1/sessions/{id}/events` | ✅ M1-6 | `trajectoryService.getEvents`（M1-7；`?fromSeq&toSeq&beforeSeq&types&limit&recent`，recent=1 时尾部优先取最后 limit 条——日志/轨迹面板显示最近事件；**`beforeSeq`（P1-1，2026-09-22）：取 `seq < beforeSeq` 的紧邻一页，用于"加载更早"**）。响应含 **`hasEarlier`**（更早方向是否还有，与 `hasMore` 对称）与 `tailSeq` |
| GET | `/v1/sessions/{id}/events/export` | ✅ P7 | `trajectoryService.exportEvents`（导出 jsonl/json，`?format=jsonl\|json`） |
| GET | `/v1/sessions/{id}/stats` | ✅ D7 | `trajectoryService.getSessionStats`（事件投影统计：消息/工具/轮次/压缩，与 `/v1/usage` token 成本维度不同） |
| POST | `/v1/sessions/{id}/fork` | ✅ D3 | 前端「另存为分支」`sessionService.forkSession`（body `{ boundary?, childTitle? }`；复制 `[1..boundary]` 前缀事件 + 血缘 `parentSessionId/seedLength`，boundary 缺省=tailSeq，open turn 拒绝 400） |
| POST | `/v1/sessions/{id}/messages` | ✅ 写前持久化 | `chatService.addMessage`（断网 outbox 补发） |
| DELETE | `/v1/sessions/{id}/messages/{mid}` | ✅ **2026-09-20 语义修正（N-50）** | 删除**整轮**：仅接受 `role='user'` 的消息（否则 400）；删除范围 = 该 user 消息起、到下一个 user 消息之前（**连同其助手/工具回复**），避免遗留"孤儿回复"；投影 `messages.jsonl` 即时重写（重启后仍生效）、附件按整轮清理、审计日志 `Message deleted` 带 `deletedMessageIds`；**不改动事件日志**（当前读源为投影兜底，见台账 N-52） |
| POST | `/v1/sessions/{id}/title` | ✅ | `sessionService.generateTitle` |
| PUT | `/api/session/{id}/message/{msgId}/blocks` | ✅ | `chatService.updateMessageBlocks` |
| GET | `/v1/sessions/{id}/streaming` | ✅ P1-5 | `chat-message.slice.ts` ghostCheckTimer；`sessionService.getSessionRuntimeStatus` |
|  | 响应含 `attachable: boolean`（2026-12-02，B4） |  | 本会话是否存在**仍在运行的可 attach run**（attach hub 条目且 `ended=false`；结束后保留期的旧 run 不计）。`streaming=true` 但 `attachable=false` 的典型场景 = 审批后由服务端内部 `resumeStream()` 启动的续跑（不经 HTTP 流，故无 hub 条目）⇒ 前端不显示「接入」（否则必 404 `no_active_run`） |
| POST | `/v1/sessions/{id}/stop` | ✅ **2026-12-02（B4）** | `sessionService.stopSessionStream`（浮动栏「停止」）。中止后端该会话的流（`chatManager.abortSessionStream`，含审批后续跑）；幂等：无在跑的流 ⇒ 200 `{stopped:false}`。与本地 `stopMessage()` 的分工：后者只 abort 本页读端，attach 观察者断开**不**中止后端 |
|  | 响应含 `yieldState?: 'waiting' \| 'unresolved'`（N-45，2026-09-20） |  | **会话级** yield 状态（后端读时派生：`waiting` = 本轮已让出、仍在等子任务结算；`unresolved` = 已让出但未能自动恢复）。消费方：`YieldNoticeBar`（会话级提示条）—— 不走消息字段是因为让出轮次的承载消息会被前端 store 丢弃（台账 N-48） |
|  | 响应含 `pendingWake?: { kind: 'timer' \| 'completion' \| 'event'; triggerAt?: number; createdAt: number }`（2026-09-27，等待态可见性 Spec `wait-state-visibility.md`） |  | **会话级**"待触发的自唤醒等待"（`sleep_for` / `sleep_until` / `wake_on_job` / `wake_on_event` 登记于 `WakeStore`）。这类等待**不进** `YieldRegistry`（`ChatManager` 只对 `sessions_yield` 写 `finishReason='yielded'`）⇒ 其等待期 `yieldState` 为 `undefined`，故单独暴露（否则长等待期间前端无任何"仍在等"依据，界面看起来"答完了"）。多条时取 `triggerAt` 最早；`triggerAt` 仅 timer 类有。无待触发 / CG3 未启动 / 读取异常 ⇒ **省略该字段**（不阻断主响应）。消费方：`useWaitState`（含 4s 低频轮询，`unresolved` 即停）→ `StatusFloatBar`（等待期常驻 + 倒计时）、`YieldNoticeBar`（仅 `unresolved`） |
| GET | `/v1/sessions/{id}/checkpoints/latest` | ✅ P2-1 | `chat-message.slice.ts` reconnect |
| POST | `/v1/sessions/{id}/resume` | ✅ P2-1 | `chatService.streamMessageWithReconnect` |

**来源语义（M4-T4.1）**：`GET /v1/sessions` / `GET /v1/sessions/{id}` 返回的 `source` 字段标识会话来源渠道（`_resolveSessionSource`：优先 `metadata.channel` → session ID 前缀推断（c2c:/group:→qq）→ 兜底 `web`）。通道会话（QQ/Telegram/飞书等）首次带 `channel` 元数据的请求到达时，后端 set_once 补写 `metadata.channel`（不覆盖既有来源），前端 `SESSION_SOURCE_LABELS` 展示来源徽标。

### §3.7 工具

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/tools` | ✅ | `toolService.list` |
| POST | `/v1/tools/{name}/execute` | ✅ | `toolService.execute` |
| GET | `/v1/tools/visibility` | ✅ **P1（2026-10-16，方案 `dev_docs/20261016/工具可见性治理方案-20261016.md`）** | `toolService.visibility`（P3 设置页） |
|  | 查询参数 `?taskType=<t>&extraCategories=<c>`（`extraCategories` **可重复**；非法类别丢弃并告警） |  | **只读**：返回**全量**工具（常量表 90 个）的**可见性解释**（`category` / `registration` / `visibleByDefault` / `effective` / `reasons` / `risk`），即"模型这轮为什么看不见它"。与 `GET /v1/tools`（注册表全量 = "装了什么"）**不同**：后者不含当轮裁剪结论。口径由 `tools/toolVisibilityReport.ts` 单实现派生，与 `filterToolsByTask` 逐条一致（单测全量交叉钉死）。**不改变**任何注册/裁剪/执行行为。结构契约（含 `reasons` 枚举）见 `shared/types/tool-visibility.ts`（双端单一事实源） |
| GET / PUT | `/v1/settings/tools` | ✅ **P2（2026-10-16）** | `toolService.getVisibilityOverrides` / `setVisibilityOverrides` |
|  | 读写体：`{ overrides: { [toolName]: 'on' \| 'off' } }`（缺省 / `auto` ⇒ 不登记；命名空间读写复用既有 `/v1/settings/{ns}` handler ⇒ **零新增端点**） |  | 工具**可见性覆写**：`on` = 强制对模型可见（可放开类别白名单与"有意归档"，如 `computer_use`），`off` = 强制不可见。**归一化在读取侧单一真源**（未知工具名 / 非法值 / `MANDATORY_TOOLS` 的 `off` ⇒ 丢弃 + 一次性告警）⇒ 手工改 `config.json` 亦走同一口径。下一轮对话即生效（无需重启）。**可见性 ≠ 授权**：不触碰审批 / PathGuard / 沙箱 |


### §3.8 Agent 任务

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/agents/tasks` | ✅ | `agentService.listTasks` |
| POST | `/v1/agents/tasks` | ✅ | `agentService.createTask` |
| GET | `/v1/agents/tasks/{id}` | ✅ | `agentService.getTask` |
| POST | `/v1/agents/tasks/{id}/cancel` | ✅ | `agentService.cancelTask` |
| POST | `/v1/agents/tasks/execute` | ✅ | `agentService.executeTask` |
| PUT | `/v1/agents/tasks/{id}` | ✅ | `agentService.updateTask` |
| DELETE | `/v1/agents/tasks/{id}` | ✅ | `agentService.deleteTask` |
| GET | `/v1/agents/tasks/{id}/logs` | ✅ | `agentService.getTaskLogs` |
| GET | `/v1/agents/tasks/history` | ✅ | `agentService.listTaskHistory` |

### §3.8.1 长程任务目标（Goal，2026-09-22 新增）

实现：`app/src/infrastructure/http/handlers/routes/goal-routes.ts`（经 `route-table.ts` 统一注册）。
存储：`task_goals` 表（唯一 `app.db`，`TaskGoalStore`）；状态 6 态 `active`/`blocked`/`completed`/`budget_limited`/`failed`/`cancelled`，**终态不可改写**。

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| POST | `/v1/goals` | ✅ | `client/src/services/goalService.ts#create`（聊天区 `GoalBar`）；另：**后端内部自动创建**（`AgentTool.runSwarmPath` → `ensureGoalForBatch`，X11，2026-10-05） |
| GET | `/v1/goals?sessionId=<id>[&active=1]` | ✅ | `client/src/services/goalService.ts#list`（`GoalBar` 挂载时拉取） |
| PATCH | `/v1/goals/{id}` | ✅ | `client/src/services/goalService.ts#update`（`GoalBar` 内联编辑）；body `{ status: 'cancelled' }` 亦支持终态取消 |
| DELETE | `/v1/goals/{id}` | ✅ | 取消目标（幂等；已 cancelled ⇒ 200，其它终态 ⇒ 409，不存在 ⇒ 404） |
| POST | `/v1/goals/{id}/cancel` | ✅ | `client/src/services/goalService.ts#cancel`（`GoalBar` 取消目标按钮；幂等语义同 DELETE） |

**POST 契约**：body `{ objective: string（必填，trim 非空）, sessionId?: string（会话 id 白名单格式）, tokenBudget?: number（正有限数）, id?: string }`

| 状态码 | 条件 |
|---|---|
| **201** | 创建成功 ⇒ `{ goal }`（新目标恒从 `status: 'active'`、`tokensUsed: 0`、`noProgressStreak: 0` 起步） |
| **400** | `objective` 缺失/空白；`tokenBudget` 非正或非数；`sessionId` 格式非法；请求体非法 JSON |
| **409** | 显式传入的 `id` 已存在（**不静默覆盖**既有目标） |

**GET 契约**：`sessionId` ⇒ 该会话目标（加 `active=1` 只回未终结）；**不给 `sessionId` 时必须 `active=1`**（否则 **400**，避免无界全表扫描）。
返回 `{ goals, count }`。

**取消（终态收敛）契约（2026-12-16）**：`PATCH /v1/goals/{id}` 支持 body `{ status: 'cancelled' }`（不可与 `objective`/`tokenBudget` 混用；其它 status ⇒ 400）；`DELETE /v1/goals/{id}` 与 `POST /v1/goals/{id}/cancel` 为幂等取消入口。三者共同语义：不存在 ⇒ 404；已 `cancelled` ⇒ 200 幂等返回且不重复产事件；其它终态 ⇒ 409；成功迁移经状态机写入并落 `goal/status_changed{from,to:'cancelled',reason:'manual'}`。

### §3.8.2 A2A 对外发现（`/.well-known/agent-card.json`，2026-09-29 新增；2026-10-07 增补健康探针）

实现：`app/src/infrastructure/http/handlers/routes/a2a-routes.ts`（经 `route-table.ts` 统一注册；**卡片 / 探针 / 自定义 REST / 委派核心**）· `a2a-rpc.ts`（**JSON-RPC 单入口 + 非流式方法**）· `a2a-rpc-stream.ts`（**SSE 流式**）—— 后两者系 T4 批次 E 自 `a2a-routes.ts` 拆出（原文件超 `lint:size` 500 行阈值）。
**边界（用户裁定 2026-09-29）：`ACP 对内` / `A2A 对外`** —— 本端点是**唯一对外**的 Agent 发现面（ACP 侧默认仅 `127.0.0.1`）。见 `.trae/specs/a2a-external-exposure.md`。

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/.well-known/agent-card.json` | ✅（**默认关闭**） | —（面向**外部 A2A Agent**，非本仓前端） |
| POST | `/v1/a2a/tasks` | ✅（**默认关闭**；委派后端需装配期注入） | —（面向**外部 A2A Agent**） |
| GET | `/v1/a2a/tasks/{id}` | ✅（**默认关闭**） | —（面向**外部 A2A Agent**） |
| GET | `/v1/a2a/health` | ✅（**默认关闭**；R11-3 D2 独立就绪探针） | —（面向**外部 A2A Agent**） |
| POST | `/v1/a2a/rpc` | ✅（**默认关闭**；**T4** A2A v1.0 JSON-RPC 绑定：11 操作单入口 + SSE 流式） | —（面向**外部 A2A Agent**） |

**开关**：环境变量 `A2A_ENABLED === 'true'` 才启用；**未启用 ⇒ 不处理任何 A2A 路径**（由上层回落 **404**，**不泄露端点存在性**，fail-closed）。
**鉴权（fail-closed，2026-09-29 裁定；2026-10-07 扩为多钥）**：`A2A_API_KEYS`（**清单**，逗号分隔；每项 `key` 或 `key@<ISO-8601>` 过期时刻）—— **无有效钥**（未配置/空白/全过期/全非法）⇒ **一律 401**（**刻意不**沿用本机 API 的"未配密钥即放行"回退）；有有效钥则按 `x-api-key` 或 `Bearer` 校验（复用 `verifyRequestAuth`，**常量时间比较** —— 2026-10-07 R07-4②；同时作用于本机 API）。**与 `A2A_ENABLED` 构成双闸**；零中断轮换流程见 `a2a-multikey-rotation.md`。
**基址**：优先 `A2A_PUBLIC_URL`；缺省按请求 `Host` 推导（**不硬编码域名/端口**）—— 基址用于拼接卡片 `supportedInterfaces[0].url`（`<base>/v1/a2a/rpc`，REST 端点同源）。

**发现端点状态码**

| 状态码 | 条件 |
|---|---|
| **200** | 已启用、已鉴权且方法为 GET ⇒ A2A Agent Card（`application/json`，带 `ETag`） |
| **304** | `If-None-Match` 命中当前 `ETag`（无 body） |
| **401** | 已启用但**未通过鉴权**（`A2A_API_KEYS` **无有效钥**，或 `x-api-key`/`Bearer` 不匹配） |
| **405** | 已鉴权但方法非 GET |
| **404** | **未启用**（或路径不匹配）—— 两者**不区分**，避免泄露 |

**委派契约（`POST /v1/a2a/tasks`）**：body `{ message: string（必填，trim 非空）, agentId?: string }`
→ 创建 A2A Task 并把消息交给**委派后端**（`CoreAPI` 对话轮，方案①）；**有界等待**（`A2A_DELEGATE_MAX_WAIT_MS`，默认 **15000 ms**）。

| 状态码 | 条件 |
|---|---|
| **200** | 阈值内完成 ⇒ **终态** Task（`completed`，含 `artifacts[].parts[].text`） |
| **202** | 超出有界等待 ⇒ Task `status.state = 'working'` + `id`（**不做 HTTP 长挂**）；完成后由同一执行流收尾，客户端轮询 `GET` |
| **400** | `message` 缺失/空白；请求体非法 JSON |
| **401** | 已启用但**未通过鉴权**（同上） |
| **405** | 已鉴权但方法非 POST |
| **503** | **委派后端未就绪**（装配失败兜底；正常装配后**不可达**）—— 带 `Retry-After: 5`（秒）；如实返回，**不伪造**成功、不创建任务。A12（2026-10-06）：原 **501**（语义为"永不支持"）⇒ 改 **503 + `Retry-After`**（"暂不可用"，装配后恢复） |
| **404** | **未启用**（或路径不匹配） |

**任务回查（`GET /v1/a2a/tasks/{id}`）**：`200` + Task / **404**（未知 id，含**进程重启后**旧任务不可查 ⇒ 客户端按 A2A §3.4 新建任务重发）。

**就绪探针（`GET /v1/a2a/health`，R11-3 D2 新增）**：`200` + `{ "status": "ok", "delegatorReady": boolean }`。
`delegatorReady` 与委派端点的 **503 判据同源**（同一 `delegator` 引用）⇒ 外部调用方**无需先 POST** 即可判断能否委派。
**不**返回密钥/版本/Agent 数（避免成为额外信息面）。非 GET ⇒ **405**；未鉴权 ⇒ **401**；未启用 ⇒ **404**（同上，不泄露存在性）。

**能力声明口径**：`capabilities.streaming` = **`true`**（T4 批次 C：SSE 流式已实现 —— `SendStreamingMessage` / `SubscribeToTask` 经 `POST /v1/a2a/rpc` 以 `text/event-stream` 推送，任务达终态即关流）；`pushNotifications` / **`stateTransitionHistory`** **恒为 `false`**（未支持的能力须**如实**声明；R11-3 D1 补第三项）；"长任务"以 **Task 状态机**表达（`submitted`→`working`→终态），**不用** `pushNotifications`。
**JSON-RPC 绑定（T4）**：`POST /v1/a2a/rpc` —— 单入口 + `method` 分派（11 个 v1.0 操作，含 v0.3 别名）；**能力门控如实报错**（4 个推送配置 ⇒ `-32003`；扩展卡 ⇒ `-32004`）；须带 `A2A-Version: 1.0` 头（缺失按 0.3 处理 ⇒ `-32009`）；协议级错误以 **HTTP 200 + `error` 对象**返回。设计见 `.trae/specs/a2a-jsonrpc-binding.md`。
**绑定声明口径（R11-3 D3 → T4 批次 D 恢复）**：卡片现按 **v1.0 形状**如实声明 `supportedInterfaces[0] = { url: <base>/v1/a2a/rpc, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }`；**顶层 `url` / `protocolVersion` 已按 v1.0 移除**（官方 "What's New in v1.0"："Primary endpoint now in `supportedInterfaces[0].url`"）。R11-3 D3 当时的"撤销"理由是"未实现任何标准绑定"，**T4 批次 B/C 已实现** JSON-RPC + SSE ⇒ 本批**如实恢复**（关闭预存 A2A-1）。自定义 REST（`POST/GET /v1/a2a/tasks[...]` + `GET /v1/a2a/health`）与 JSON-RPC（`POST /v1/a2a/rpc`）**并存**。
**安全**：卡片**不内嵌密钥**（只声明 `securitySchemes`，凭证经 HTTP Header 带外传递）。
**部署与轮换**：密钥经 **OS 环境变量** `A2A_API_KEYS`（**清单**）分发（改后**需重启**，无热加载）；**单钥轮换流程 + 回滚点**见 `.trae/specs/a2a-external-exposure.md` **§8**、**多钥零中断轮换（含可选过期）**见 `.trae/specs/a2a-multikey-rotation.md`（全清单含 `A2A_ENABLED` / `A2A_PUBLIC_URL` / `A2A_DELEGATE_MAX_WAIT_MS`）。

**PATCH 契约（2026-09-23 新增，Spec `goal-entity.md` §4.2 / 缺口 X4）**：
body `{ objective?: string（trim 非空）, tokenBudget?: number（正有限数） }` —— **至少一项**。
用途：给 `objective_updated` 续接模板与 `goal/updated` 事件提供**真实来源**（此前只有 POST/GET ⇒ "更新目标"无入口）。

| 状态码 | 条件 |
|---|---|
| **200** | 更新成功 ⇒ `{ goal }`；**只列真实变更项**落 `goal/updated{changes, reason:'manual'}`；同时写 `updated_reason='manual'` ⇒ **下次 idle 续接改用 `objective_updated` 模板**。值与现状相同 ⇒ 200 但**不写库、不产事件** |
| **400** | 未提供任何可写字段；`objective` 空白；`tokenBudget` 非正或非数；请求体非法 JSON |
| **404** | 目标 id 不存在 |
| **409** | 目标**已是终态**（`completed`/`budget_limited`/`failed`/`cancelled`）⇒ 不可改写（条件更新未命中亦回 409） |

**服务端状态迁移（非本 API 触发，此处备查）**：批次收口时由 `goalRunBinding.settleGoalForRun` 落定 ——
全通过 ⇒ `completed`、部分成功 ⇒ `blocked`、全败 ⇒ `failed`、取消 ⇒ `cancelled`；**用量触顶 ⇒ `budget_limited`**；
**连续 `blocked` 达 3 次（`NO_PROGRESS_STOP_THRESHOLD`）⇒ `failed`**（停止条件，经 `no_progress_streak` 计数）；
**轮级熔断 / 压缩停滞**由 `settleGoalForTurn`（`ReActToolLoop` 调用）落定：未达阈值 ⇒ `blocked`（`updated_reason` = `turn_error` / `compaction_stalled`），连续 3 次 ⇒ `failed`（**续接有界**）。
`goal` 对象字段：`id` / `sessionId?` / `objective` / `status` / `tokenBudget?` / `tokensUsed` / `noProgressStreak` / `runId?`（归属批次 `agent_runs.tool_call_id`）/ `updatedReason?`（最近一次迁移原因码）/ `createdAt` / `updatedAt`。

### §3.9 语音

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| POST | `/v1/voice/transcribe` | ✅ | `voiceService.transcribe` |
| GET | `/v1/voice/settings` | ✅ | `voiceService.getSettings` |
| PUT | `/v1/voice/settings` | ✅ | `voiceService.updateSettings` |
| POST | `/v1/voice/session/start` | ✅ | `voiceService.startSession` |
| POST | `/v1/voice/session/{id}/end` | ✅ | `voiceService.endSession` |
| GET | `/v1/voice/sessions` | ✅ | `voiceService.getSessions` |
| GET | `/v1/voice/session/{id}` | ✅ | `voiceService.getSession` |
| POST | `/v1/voice/upload` | ✅ | `voiceService.uploadAudio` |
| GET | `/v1/voice/stream/{id}` | ✅ | `voiceService.getAudioStream` |
| POST | `/v1/voice/tts` | ✅ | `voiceService.synthesizeSpeech` |
| GET | `/v1/voice/providers` | ✅ | `voiceService.getProviders` |
| GET | `/v1/voice/health` | ✅ | `voiceService.checkTTSHealth` |
| GET | `/v1/voice/voices` | ✅ | `voiceService.getVoices` |
| POST | `/v1/voice/wakeword/{id}/test` | ✅ | `voiceService.testWakeWord` |
| POST | `/v1/voice/wake/start` | ✅ | `voiceStore`（`client/src/stores/voiceStore.ts`） |
| POST | `/v1/voice/wake/stop` | ✅ | `voiceStore`（`client/src/stores/voiceStore.ts`） |
| GET | `/v1/voice/wake/status` | ✅ | 无前端调用方（后端监控自用） |

**WebSocket 升级端点（语音）**：

| 路径 | 类型 | 后端状态 | 前端调用方 | 说明 |
|------|------|----------|-----------|------|
| `/v1/voice/stt` | WS 升级 | ✅ | `voiceService.createSTTStream` | 3.4/P1-1 流式 STT：TEXT config → PCM16 二进制帧 → 节流 interim → finalize 最终转录（`STTStreamServer`） |
| `/v1/voice` | WS 升级 | ✅ | `client/src/services/voice` | 实时语音会话（OpenAI Realtime / Gemini Live）：`session.config`/`audio.append`/`transcript.*`/`audio.delta` 等（`upgrade.ts` → `VoiceSession`） |

### §3.10 文件

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| POST | `/v1/files/upload` | ✅ | `fileService.upload`, `fileService.uploadBase64` |
| POST | `/v1/files/convert` | ✅ | `fileService.convert` |
| POST | `/v1/files/detect` | ✅ | `fileService.detect` |
| POST | `/v1/files/send-to-ai` | ✅ | `fileService.sendToAI` |
| GET | `/v1/files/health` | ✅ | 无前端调用方（后端监控自用） |
| GET | `/v1/files/registry/list` | ✅ | —（前端 registry 页列表走 search 无 q 分支，未直连本路由） |
| GET | `/v1/files/registry/search` | ✅ | `fileService.searchFiles` |
| GET | `/v1/files/registry/detail` | ✅ | `fileService.getFileDetail` |
| GET | `/v1/files/registry/stats` | ✅ | `fileService.getFileStats` |
| DELETE | `/v1/files/registry/delete` | ✅ | `fileService.deleteRegistryFiles`（单删）；`fileService.batchDelete`（批量，2026-09-07 P0-2：按 `fileIds=` 逗号多 id ≤200 分批走本路由软删，原独立 batch-delete 路由期望撤销） |

| POST | `/v1/files/registry/register` | ❌ | 无（后端未实现） |

> 注（2026-09-07 P0-1）：registry 查询接口（list/detail/search/stats）成功返回**裸对象**（`{items,total}` / record / stats），无 `{success,data}` 包装；错误走 HTTP 非 2xx + `{error:{message}}`。

### §3.11 知识库

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/knowledge` | ✅ | `knowledgeService.list`, `knowledgeService.listFiles` |
| POST | `/v1/knowledge/search` | ✅ | `knowledgeService.search`, `knowledgeService.hybridSearch`（R3：`?buckets=1` 返回 `{docs,rules,faqs}` 分桶，2026-09-07） |
| POST | `/v1/knowledge` | ✅ | `knowledgeService.create` |
| GET | `/v1/knowledge/bases` | ✅ | `knowledgeService.listBases` |
| POST | `/v1/knowledge/bases` | ✅ | `knowledgeService.createBase` |
| PUT | `/v1/knowledge/bases/{name}` | ✅ | `knowledgeService.updateBase` |
| DELETE | `/v1/knowledge/bases/{name}` | ✅ | `knowledgeService.deleteBase` |
| POST | `/v1/knowledge/save-from-chat` | ✅ | 无前端调用方 |
| POST | `/v1/knowledge/upload` | ✅ | 无前端调用方 |
| POST | `/v1/knowledge/compile` | ✅ | 无前端调用方。body `{ force?: boolean; domain?: string }`；`domain` 必须是已注册域（否则 400 `domain not found`），缺省编全局 knowledge（PR #14，2026-11-19） |
| GET | `/v1/knowledge/raw-preview` | ✅ | KnowledgePage PDF 内嵌预览（`?file=<相对 raw 路径>`，仅 PDF，realpath 白名单；F5，2026-09-08） |
| GET | `/v1/knowledge/raw-files` | ✅ | 无前端调用方 |
| GET | `/v1/knowledge/lineage` | ✅ | 无前端调用方（血缘反查 R6：`docPath` / `artifactType+artifactId` / `domain` / `version`，返回 `{links,count}`，2026-09-07） |
| PUT | `/v1/knowledge/docs` | ✅ | `knowledgeService.updateDoc`（支持 `{ base }` 移动目录，2026-08-07 P2-4） |
| POST | `/v1/knowledge/trash` | ✅ | `knowledgeService.trash` |
| POST | `/v1/knowledge/restore` | ✅ | `knowledgeService.restoreSnapshot`（返回 `{ restored, content }`，2026-08-07 P2-5） |
| POST | `/v1/knowledge/restore-trash` | ✅ | `knowledgeService.restoreTrash` |
| POST | `/v1/knowledge/export-to-notebook` | ✅ | 无前端调用方 |
| POST | `/v1/knowledge/import-from-file` | ✅ | 无前端调用方 |
| POST | `/v1/knowledge/batch-delete` | ✅ | 无前端调用方 |
| POST | `/v1/knowledge/batch-tag` | ✅ | 无前端调用方 |
| POST | `/v1/knowledge/ingest` | ✅ | `fileService.saveToKnowledge` |
| PUT | `/v1/knowledge/{id}` | ✅ | `knowledgeService.update` |
| DELETE | `/v1/knowledge/{id}` | ✅ | `knowledgeService.delete` |

### §3.11a 笔记 / Notebook（2026-12-25 新增）

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/notebooks` | ✅ | `notebookService.listNotes`（统一列出 `.ipynb` 笔记、允许根内 `.md`、知识库 `quick-notes`；每项含 `revision` / `source` / `scope` / `tags`；可选 `?scope=user\|workspace\|session&tag=&limit=1..500&offset=`，返回 `{notebooks,total}`） |
| POST | `/v1/notebooks` | ✅ | `notebookService.createNote`（body 可带 `source`、`scope=user\|workspace\|session`、`tags`（数组或逗号分隔），存 note metadata） |
| GET | `/v1/notebooks/search?q=` | ✅ **2026-12-25 新增** | `notebookService.searchNotes`（标题/正文搜索返回 `snippet`；可选 `scope`/`limit`；空 `q` 返回 400） |
| GET | `/v1/notebooks/stats` | ✅ **2026-12-25 新增** | 无前端调用方（返回 `{stats:{total,byFormat,bySource,byScope,trashed,snapshots,autoNotes,cache:{entries,hits,misses},search:{count,avgMs,lastMs}}}`） |
| GET | `/v1/notebooks/audit?limit=` | ✅ **2026-12-25 新增** | 无前端调用方（返回最近审计日志 `{entries}`，新的在前，`limit` 默认 50、上限 500） |
| GET | `/v1/notebooks/digest?limit=` | ✅ **2026-12-25 新增** | 无前端调用方（返回最近更新的笔记摘要 `{entries,total}`，供知识检索/AutoRAG 复用） |
| GET | `/v1/notebooks/settings` | ✅ **2026-12-25 新增** | `notebookService.getSettings`（返回 `{settings:{autoCapture:{enabled,useLlm,maxNotes}}}`） |
| PUT | `/v1/notebooks/settings` | ✅ **2026-12-25 新增** | `notebookService.updateSettings`（body `{autoCapture:{enabled?,useLlm?,maxNotes?}}`；类型与 1..1000 范围校验，写 `notes.autoCapture.*` 配置） |
| POST | `/v1/notebooks/{id}/rename` | ✅ **2026-12-25 新增** | `notebookService.renameNote`（仅 Markdown 签名 id；同目录重命名并保留正文/标签，目标已存在 409，非法标题 400） |
| POST | `/v1/notebooks/{id}/move` | ✅ **2026-12-25 新增** | `notebookService.moveNote`（仅 Markdown 签名 id；同允许根内移动到子文件夹，自动创建缺失目录；拒绝 `..`/越界/目标冲突 409） |
| POST | `/v1/notebooks/open-md` | ✅ | `notebookService.openMarkdown`（允许根外路径须为已存在 `.md`，登记 30 分钟短期授权后签发签名 id） |
| PUT | `/v1/notebooks/{id}` | ✅ | `notebookService.updateNote`（body 可带 `expectedRevision` / `tags`；不匹配返回 409 + 当前 `notebook` 副本；覆盖前写快照；Markdown 的 tags 写入 frontmatter） |
| DELETE | `/v1/notebooks/{id}` | ✅ | `notebookService.deleteNote`（note 笔记本与允许根 `.md` 移入回收站返回 `trashId`；非 note 笔记本 400） |
| POST | `/v1/notebooks/batch-delete` | ✅ **2026-12-25 新增** | `notebookService.batchDeleteNotes`（body `{ids: string[]}` 最多 100；逐项删除移入回收站，返回 `{deleted,failed}`） |
| GET | `/v1/notebooks/{id}/snapshots` | ✅ **2026-12-25 新增** | 无前端调用方（`id` 可为签名 `md:` id 或 notebook id；返回 `{snapshots:[{snapshotId,savedAt,title,size}]}`） |
| POST | `/v1/notebooks/{id}/snapshots/{snapshotId}/restore` | ✅ **2026-12-25 新增** | 无前端调用方（恢复前先为当前版本写快照） |
| GET | `/v1/notebooks/trash` | ✅ **2026-12-25 新增** | 无前端调用方（返回 `{trash:[{trashId,format,title,originalPath,deletedAt}]}`） |
| POST | `/v1/notebooks/trash/restore` | ✅ **2026-12-25 新增** | 无前端调用方（body `{trashId}`；原路径已存在返回 409） |
| DELETE | `/v1/notebooks/trash` | ✅ **2026-12-25 新增** | `notebookService.purgeTrash`（清空回收站，返回 `{success,purged}`） |
| DELETE | `/v1/notebooks/trash/{trashId}` | ✅ **2026-12-25 新增** | `notebookService.purgeTrash(id)`（永久删除单条回收站条目） |

> 安全边界（2026-12-25）：Markdown 笔记 id 为 `md:<base64url(realpath)>.<hmac>`（进程级密钥签名，不可伪造）；仅允许数据目录 `notebooks`、输出目录 `notebooks`、知识库根及 `open-md` 登记的短期外部授权；路径经 `realpath` 包含校验，拒绝符号链接逃逸；错误状态由结构化错误类映射（400/403/404/409），不再匹配错误文案。
>
> 来源/作用域与审计（2026-12-25）：笔记 `source` 取 `manual / quick-note / chat-save / auto-memory / import`（速记按目录与 frontmatter 识别），`scope` 取 `user / workspace / session`；变更（create/update/delete/conflict/restore-snapshot/restore-trash）追加写入 `data/notes-audit.log`（JSONL，失败只记日志不阻断操作）。

### §3.11b OfficeCli 安装管理

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/officecli/status` | ✅ | `officeService.getOfficeCLIStatus` |
| POST | `/v1/officecli/install` | ✅ | `officeService.installOfficeCLI` |
| POST | `/v1/officecli/install/cancel` | ✅ **2026-12-19 新增** | `officeService.cancelOfficeCLI`（admin 权限；取消进行中的下载/安装，状态置 `failed` 且 `error="安装已取消"`；未在安装中时幂等返回当前状态） |
| POST | `/v1/doc/detect` | ✅ | 无前端调用方（内部重新检测） |
| GET | `/v1/doc/templates/remote` | ✅ **2026-12-20 新增** | `officeService.getRemoteTemplates`（远程模板注册表列表；`?refresh=1` 强制刷新缓存、`?q=` 过滤；每项含 `installed/installedVersion/updateAvailable`；未配置 `LIRI_DOC_TEMPLATE_REGISTRY_URL` 返回 400 `DOC_TEMPLATE_REGISTRY_NOT_CONFIGURED`） |
| POST | `/v1/doc/templates/remote/install` | ✅ **2026-12-20 新增** | `officeService.installRemoteTemplate`（admin 权限；body `{name}`；从远程注册表下载校验并安装/更新到 `~/.pyapp/doc-templates`，模板立即可用于 `doc_generate` 与 MCP Resource） |
| POST | `/v1/doc/templates/remote/uninstall` | ✅ **2026-12-20 新增** | `officeService.uninstallRemoteTemplate`（admin 权限；body `{name}`；删除受管目录源码与索引并从模板引擎取消注册；内置模板不可卸载 `DOC_TEMPLATE_NAME_CONFLICT`，未安装 404 `DOC_TEMPLATE_NOT_INSTALLED`） |

### §3.11c Office 文档导出 / 打印（2026-12-25 新增）

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/doc/export` | ✅ **2026-12-25 新增** | `officeApi.exportDoc`（`officeDownload.exportOfficeDoc`，CenterPanel/OfficeDocPage「导出」菜单）；query: `file`、`format=pdf\|png\|docx\|xlsx\|pptx\|csv\|txt`（默认 pdf）、`page`、`dpi`、`sheet`、`range`、`pages`（PDF 导出/打印页范围，如 `1-3` / `1,4,7-9` / `all`；指定后仅输出所选页，按页栅格化为 JPEG 后组装 PDF）；返回二进制流，响应头 `X-Office-Bytes` / `X-Office-Page-Count`（切片时为所选页数） / `X-Office-Missing-Fonts`；错误码 `engine_unavailable(503)` / `timeout(504)` / `unsupported_format(400)` / `invalid_argument(400)`（含页范围非法）/ `not_found(404)` / `forbidden(403)` / `file_too_large(413)` / `password_protected(422)` / `export_failed(500)` |
| GET | `/v1/doc/print` | ✅ **2026-12-25 新增** | `officeApi.printDoc`（`officeDownload.printOfficeDoc`，CenterPanel/OfficeDocPage「打印」按钮与打印页范围弹层）；等价 `export?format=pdf`，支持 `pages` 页范围切片，`Content-Disposition: inline` 供隐藏 iframe 唤起打印（与导出 PDF 同源） |

### §3.11d Office 文档撤销 / 多级历史（2026-12-25 增强）

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/doc/history` | ✅ **2026-12-25 新增** | `officeApi.listDocHistory`（CenterPanel 撤销历史菜单 `OfficeUndoHistoryMenu`）；query `?target=<绝对路径或 output 内文件名>`：按 `<output>/.office-history/<sessionId>/manifest.json` 跨会话扫描目标文件历史，按时间倒序；返回 `{ success: true, target, entries: [{ version, id, timestamp, operation, label?, fileName, beforeBytes, afterBytes, sessionId, restorable }] }`（`version` 与 `undo` 同索引；新建文件无备份条目 `restorable=false`）；`target` 缺失/非法 `400 invalid_argument` |
| POST | `/v1/doc/undo` | ✅ **2026-12-25 增强** | `officeApi.undoDoc`（CenterPanel 工具栏「撤销上次编辑」↶ 与历史菜单、OfficeDocPage 文件列表「撤销」）；body `{ target: string, version?: number }`：`target` 支持文件绝对路径或 output 目录内文件名（相对名按 output 解析防遍历）；`version` 非负整数（0=最近一次，默认；1=倒数第二次……）按 `<output>/.office-history/<sessionId>/manifest.json` 回滚，回滚到对应版本前状态并清理该版本及其后的历史条目；无历史时回落单级 `.backup`。成功 `{ success: true, target, restored: true, historyEntryId?, operation?, label?, timestamp? }`；无可用备份/无更早版本 `404 DOC_NO_BACKUP`；参数非法 `400 invalid_argument` |

### §3.12 Buddy 电子宠物

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/buddy/companion` | ✅ | `buddyService.getBuddy`（`buddyStore.loadBuddy`）；返回伙伴快照：骨骼/灵魂 + `level`/`experience`/`experienceToNext`（由 `buddy-growth.json` 累计经验派生） |
| PATCH | `/v1/buddy/companion` | ✅ **2026-11-25 新增** | `buddyService.updateCompanion`（伙伴页/人格页「编辑资料」）；body `{name?,personality?,species?}`：名字 1–24 字、性格 ≤120 字、类型须为已登记物种；成功 `{success,companion}` 并广播 `buddy:updated`；校验失败 `400 INVALID_*`、未孵化 `404 NOT_HATCHED` |
| POST | `/v1/buddy/interact` | ✅ | `buddyService.interact`（`buddyStore.interact`）；返回 `{ companion, message }`（2026-12-25 移除不落盘的 statChanges） |
| GET | `/v1/buddy/stats` | ✅ | `buddyService.getStats`；`interactions`/`dreamsCompleted`/`totalXp` 均读 `buddy-growth.json`（与 companion 同源） |
| GET | `/v1/buddy/dreams` | ✅ | `dreamService.getDreamLogs` |
| GET | `/v1/background/status` | ✅ | `backgroundStatusService.getStatus`（运行状况面板） |
| GET | `/v1/state/all` | ✅ | `backgroundStatusService.getStateAll`（运行状况面板 · 应用状态区，§十 阶段 D） |
| GET | `/v1/cockpit` | ✅ | `cockpitService.getSnapshot`（运行状况页 · 工作项驾驶舱，P39-b-2；含 stage 分组 / 指标 / 投递计数） |
| GET | `/v1/cockpit/{id}/history` | ✅ | `cockpitService.getHistory`（卡片「详情」：派工 + 执行；无工作项 ⇒ 404） |
| POST | `/v1/cockpit/{id}/takeover` | ✅ | `cockpitService.takeover`（返回 `{ sessionId, workspaceId? }`；无可用会话 ⇒ 409 `no_takeover_session`，**不自动建会话**） |

### §3.13 定时任务 (Cron)

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/cron` | ✅ | `cronService.list` |
| GET | `/v1/cron/status` | ✅ | `cronService.getStatus`（`running/lastTickAt/activeJobs/totalJobs/uptimeMs`；P3-1 新增 `tick` = 统一 due 源状态 `{ lastRunAt?, listeners: [{ name, lastRunAt?, lastDurationMs?, lastError? }] }`） |
| POST | `/v1/cron` | ✅ | `cronService.create` |
| GET | `/v1/cron/{id}` | ✅ | `cronService` (get) |
| PUT | `/v1/cron/{id}` | ✅ | `cronService.update` |
| DELETE | `/v1/cron/{id}` | ✅ | `cronService.delete` |
| POST | `/v1/cron/{id}/run` | ✅ | `cronService.runNow` |

**`CronTask` 响应字段**:
`id`, `name`, `expression`, `description`, `enabled`, `scheduleMode` (cron/every/at), `scheduleDisplay` (人类可读), `silent` (boolean), `agentId` (P2-1：按 Agent 角色执行，缺省 = 纯模型), `lastRun` (ms), `nextRun` (ms), `lastDurationMs`, `lastStatus` (ok/error/skipped), `lastError`, `consecutiveErrors`, `status` (idle/running/error).

**创建/更新** 接受额外字段: `scheduleMode`, `silent` (boolean), `agentId` (string；更新时传空串 ⇒ 回退纯模型).

### §3.14 渠道 (Channels)

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/channels` | ✅ | `channelService.list` |
| GET | `/v1/channels/{id}` | ✅ | `channelService.get` |
| PUT | `/v1/channels/{id}` | ✅ | `channelService.update` |
| POST | `/v1/channels/{id}/toggle` | ✅ | `channelService.toggle` |
| DELETE | `/v1/channels/{id}` | ✅ | `channelService.delete` |
| GET | `/v1/channels/plugins` | ✅ | `channelService.listPlugins` |
| POST | `/v1/channels/plugins/install` | ✅ | `channelService.installPlugin` |
| GET | `/v1/channels/health` | ✅ | `channelService.health` — 聚合健康 |
| GET | `/v1/channels/metrics` | ✅ | `channelService.getMetrics` — ChannelMetricsCard 仪表盘卡片 |
| GET | `/v1/channels/monitor/status` | ✅ | `channelService.getMonitorStatus` — 渠道实时监控快照（五态机/探测/重连计数/错误快照） |
| GET | `/v1/channels/monitor/stream` | ✅ | `ChannelMonitorPanel` EventSource — 渠道实时监控 SSE 事件流（snapshot + status_change/reconnecting/recovered/probe_failed） |
| POST | `/v1/channels/monitor/force-reconnect` | ✅ | `channelService.forceReconnect` — 强制重连兜底，body `{ channelId }` |
| GET | `/v1/channels/inbound/stream` | ✅ | `ChannelMonitorPanel` EventSource — 入站链路事件流（`snapshot` + `trace`，15s 心跳；帧内不含消息正文） |
| GET | `/v1/channels/messages/trace` | ✅ | `channelService.getMessageTraces` — 最近消息全链路（内存缓冲，`limit` 1–200、`channel` 过滤；含在飞项） |
| GET | `/v1/channels/messages/trace/{traceId}` | ✅ | —（后端能力，暂无前端调用方）— 单条链路详情；未命中或已被淘汰返回 404 |
| GET | `/v1/channels/messages/trace/history` | ✅ | `channelService.getMessageTraceHistory` — 历史消息链路（终态落盘；7 天 / 5000 行保留，`from`/`to` 为 epoch ms，`cursor` 为 `${startedAtMs}:${traceId}`） |
| POST | `/v1/channels/config/apply` | ✅ | `channelService.applyConfig` |

### §3.15 配置

> `PUT /v1/config/{key}` 是**通用配置段写入**。其中 `permission` 段只承载 B 体系命令黑白名单、
> 受信任工作区与信任档；工具规则（A 体系）唯一写入口为 `/v1/permissions/rules`
> （混写工具规则字段会 400，见 §3.23.1「写入口分工」）。

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/config` | ✅ | `configService.list` |
| GET | `/v1/config/{key}` | ✅ | `configService.get` |
| PUT | `/v1/config/{key}` | ✅ | `configService.set` |
| DELETE | `/v1/config/{key}` | ✅ | 无前端调用方 |

### §3.16 Router（智能路由）

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/router/config` | ✅ | `routerService.getConfig` |
| PUT | `/v1/router/config` | ✅ | `routerService.updateConfig` |

### §3.17 设置

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/settings/data-directory` | ✅ | `SettingsPage.loadDataDirectory` |
| PUT | `/v1/settings/data-directory` | ✅ | `SettingsPage.handleSaveDataDirectory` |

### §3.17 Skills 技能系统

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/skills` | ✅ | `skillMarketService.getInstalledSkills` |
| GET | `/v1/skills/usage` | ✅ | 无前端调用方 |
| GET | `/v1/skills/quality?sessionId=` | ✅ | 无前端调用方 |
| GET | `/v1/skills/executable` | ✅ | 无前端调用方 |
| GET | `/v1/skills/system` | ✅ | `skillService.list` |
| GET | `/v1/skills/system/{id}/content` | ✅ | `skillService.getContent` |
| GET | `/v1/skills/system/{id}/files/content` | ✅ | `skillService.getFileContent` |
| GET | `/v1/skills/search` | ✅ | `skillMarketService.search` |
| GET | `/v1/skills/recommended` | ✅ | `skillMarketService.getRecommended` |
| GET | `/v1/skills/categories` | ✅ | `skillService.getCategories`, `skillMarketService.getCategories` |
| GET | `/v1/skills/sources` | ✅ | `skillMarketService.getSources` |
| POST | `/v1/skills/sources` | ✅ | `skillMarketService.addSource` |
| DELETE | `/v1/skills/sources/{name}` | ✅ | `skillMarketService.removeSource` |
| GET | `/v1/skills/{id}` | ✅ | `skillService.get`, `skillMarketService.getSkillDetail` |
| POST | `/v1/skills/install` | ✅ | `skillMarketService.install` |
| POST | `/v1/skills/{id}/uninstall` | ✅ | `skillMarketService.uninstall` |
| POST | `/v1/skills/{id}/update` | ✅ | `skillMarketService.update` |
| POST | `/v1/skills/{id}/pin` | ✅ | 无前端调用方 |
| POST | `/v1/skills/{id}/toggle` | ✅ | `skillMarketService.toggleEnabled` |
| POST | `/v1/skills` | ✅ | `skillService.create` |
| PUT | `/v1/skills/{id}` | ✅ | `skillService.update` |
| DELETE | `/v1/skills/{id}` | ✅ | `skillService.delete` |
| POST | `/v1/skills/{id}/enable` | ✅ | `skillService.enable` |
| POST | `/v1/skills/{id}/disable` | ✅ | `skillService.disable` |
| GET | `/v1/skills/{id}/files` | ❌ | `skillService.getFiles` |
| GET | `/v1/skills/export` | ✅ | `skillMarketService.exportAll` |
| POST | `/v1/skills/import` | ✅ | `skillMarketService.importSkills` |
| POST | `/v1/skills/{id}/clone` | ✅ | `skillMarketService.clone` |

### §3.18 监控

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/monitor/summary` | ✅ | `monitorService.getSummary` |
| GET | `/v1/monitor/metrics` | ✅ | `monitorService.getMetrics` |
| GET | `/v1/monitor/alerts` | ✅ | `monitorService.getAlerts` |
| POST | `/v1/monitor/alerts/{id}/acknowledge` | ✅ | `monitorService.acknowledgeAlert` |
| GET | `/v1/monitor/logs` | ✅ | `monitorService.getLogs` |
| GET | `/v1/health/report` | ✅ | `monitorService.getSystemHealth` |
| GET | `/v1/trace/stats` | ✅ | `traceService.getTraceStats` — Trace 统计快照（真实 API token 消耗） |
| GET | `/v1/monitor/orchestration` | ✅ | 无前端调用方（运维/脚本采样：编排链路 P50/P95，进程内快照，重启清零） |

### §3.19 分析

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/analytics/dashboard` | ✅ | `monitorService.getAnalyticsDashboard` |

### §3.20 费用 (旧路径，301 → `/v1/usage/cost/*`)

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/api/cost/summary` | ⚠️ 301→`/v1/usage/cost/summary` | 旧路径，保留兼容 |
| GET | `/api/cost/records` | ⚠️ 301→`/v1/usage/cost/records` | 旧路径，保留兼容 |
| GET | `/api/cost/range` | ⚠️ 301→`/v1/usage/cost/range` | 旧路径，保留兼容 |
| GET | `/api/cost/report` | ⚠️ 301→`/v1/usage/cost/report` | 旧路径，保留兼容 |

### §3.21 命令

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/commands` | ✅ | 无前端调用方 |
| POST | `/v1/commands/execute` | ✅ | 无前端调用方 |

### §3.22 MCP 市场

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/mcp/marketplace/search` | ✅ | `mcpMarketplaceService.search` |
| GET | `/v1/mcp/marketplace/registries` | ✅ | `mcpMarketplaceService.getRegistries` |
| GET | `/v1/mcp/marketplace/categories` | ✅ | `mcpMarketplaceService.getCategories` |
| GET | `/v1/mcp/marketplace/servers/{id}` | ✅ | `mcpMarketplaceService.getServerDetail` |
| GET | `/v1/mcp/marketplace/installed` | ✅ | `mcpMarketplaceService.getInstalledServers` |
| POST | `/v1/mcp/marketplace/servers/{id}/install` | ✅ | `mcpMarketplaceService.install` |
| POST | `/v1/mcp/marketplace/servers/{id}/uninstall` | ✅ | `mcpMarketplaceService.uninstall` |
| POST | `/v1/mcp/marketplace/servers/{id}/toggle` | ✅ | `mcpMarketplaceService.toggleServer` |

### §3.22.1 插件市场（2026-08-06 新增，J-13）

> 服务对象为 Liri 应用插件（PluginMarketplace），与 MCP 市场（服务 MCP 协议服务器）不同。

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/plugins/marketplace/search?query=&page=&pageSize=` | ✅ | `pluginMarketplaceService.search` |
| GET | `/v1/plugins/marketplace/categories` | ✅ | `pluginMarketplaceService.getCategories` |
| GET | `/v1/plugins/marketplace/installed` | ✅ | `pluginMarketplaceService.getInstalledPlugins` |
| GET | `/v1/plugins/marketplace/pending` | ✅ | `pluginMarketplaceService.getPendingPlugins` |
| GET | `/v1/plugins/marketplace/plugins/{id}` | ✅ | `pluginMarketplaceService.getPluginDetail` |
| POST | `/v1/plugins/marketplace/plugins/{id}/install` | ✅ | `pluginMarketplaceService.install` |
| POST | `/v1/plugins/marketplace/plugins/{id}/uninstall` | ✅ | `pluginMarketplaceService.uninstall` |
| GET | `/v1/plugins/marketplace/plugins/{id}/capabilities` | ✅ | `pluginMarketplaceService.getCapabilities` |
| PUT | `/v1/plugins/marketplace/plugins/{id}/capabilities` | ✅ | `pluginMarketplaceService.setCapabilities` |
| GET | `/v1/plugins/marketplace/plugins/{id}/config` | ✅ | 待接（UI 暂无调用方） |
| PUT | `/v1/plugins/marketplace/plugins/{id}/config` | ✅ | 待接（UI 暂无调用方） |

> **配置端点（2026-10-26）**：唯一事实源 = `PluginConfigManager`（`~/.pyapp/plugins/config/config.json`，
> 与 Python 插件 `config.set` 同一份）。`GET` 返回 `{ pluginId, items[], values }`：
> `items` 来自清单 `configSchema`（插件未加载 / 未声明 ⇒ 空数组，不臆造），每项含
> `{ key,type,label,description?,required,default?,options?,value,isSet }`（`value` = 已存储优先，否则默认值）。
> `PUT` 体为 `{ values: { ... } }`（**合并**语义，只覆盖出现的键）；键存在性 / 类型 / 必填 / 范围校验
> 在 `stored ∪ patch` 上做（`mergeWithDefaults` + `validatePluginConfig`），失败 ⇒ **400 且不落盘**。
> 两者共用 `plugins/utils/pluginConfigValues.ts`；CLI `/plugin-settings` 同口径。
> `PUT` 纳入 admin 写鉴权（`route-table.ts`，与 `/capabilities` 同列）。

> **能力端点（T25-08 P2，2026-10-25）**：`GET` 返回 `{ pluginId, declared, granted, missing, unimplemented, available, enforced }`；
> `PUT` 体为 `{ granted: string[] }`（**覆盖**语义，空数组 = 收回全部），只接受 `available`（已实现）里的名字，
> 否则 400；写入落在 `<plugins 根>/capability-grants.json`，与 env `LIRI_PLUGIN_CAPABILITY_GRANTS` **取并集**。
> `PUT` 纳入 admin 写鉴权（`route-table.ts` 的 M0d 名单），不动既有的安装/卸载口径。


### §3.23 MCP 服务器 & 工具

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| POST | `/v1/mcp/servers/{id}/verify` | ✅ | `mcpMarketplaceService.verifyServer` |
| GET | `/v1/mcp/tools` | ✅ | `mcpMarketplaceService.listTools` |
| PATCH | `/v1/mcp/tools/{id}/toggle` | ✅ | `mcpMarketplaceService.toggleTool` |

### §3.23.1 权限（工具规则 + 细粒度 RBAC）

> 2026-11-11 补录：`/v1/permissions/*` 此前**未登记**在本清单（如实记录缺口）。
> 细粒度 RBAC 的 HTTP 入口在 2026-11-03 的 P3-3 第二步被摘除，2026-11-11 **重新开放**
> （CLI 已补齐增删绑定，面板需要同源数据）。
> **鉴权（P1-1，2026-11-11）**：`/v1/permissions/rbac` 的 **GET 与 POST 均属管理面**（`requiresAdminApi`）：
> 无 token 的本地回环基线放行；无效 token ⇒ 401；会话无 `admin` 权限 ⇒ 403；
> 暴露部署（非回环绑定 / headless）下管理面**恒**要求有效 Bearer（不受 `FEATURE_REQUIRE_BEARER` 灰度影响）。
> RBAC 与 `tool_rules.json` 同为**实例级策略**（不按租户存储）。
>
> **写入口分工（R1，2026-11-17）**：工具规则（A 体系，落 `tool_rules.json`）的**唯一**写入口是
> `POST/DELETE /v1/permissions/rules`；`PUT /v1/config/permission` 承载的是 **B 体系**命令黑白名单、
> 受信任工作区与信任档（`config.json#permission`），**不是**工具规则入口。
> 后端对 `permission` 段中出现的工具规则字段（`contentPattern` / `inputFingerprint` /
> `workspaceRoot` / `behavior`）直接 **400** 并返回 `writeEntry`，防止出现"改 A 生效 B"的第二套存储。

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/permissions/rules` | ✅ | `permissionService.listRules`（设置页；R3 起返回 `approvalRules` 分组 + `approvalPause{enabled,global,sessions,workspaces,configKey}` 状态，每条含 `origin/approvedAt/approvedBy/hitCount/lastHitAt`；R5 起含 `unknownCommandSuggestions`（本周未收录命令摘要，无样本 ⇒ `null`）与 `allowBudget{limit,used}`、`commandRules`（B 体系只读视图，未配置 ⇒ `null`）） |
| POST | `/v1/permissions/rules` | ✅ | `permissionService.addRule`（冲突 409 + `conflicts`；`force=true` 才「后写为准」；R5 起写前影响预演，把基准命令从 ask/allow 变 deny ⇒ 409 `code=impact` + `impact`，需 `confirmImpact=true`） |
| PUT | `/v1/permissions/rules/{ruleId}` | ✅ | `permissionService.updateRule`（设置页工具级行为变更走单次原子写；只允许改 `behavior` / `contentPattern` + `confirmImpact`；审批规则 403；冲突/重复/损坏/影响预演 409） |
| DELETE | `/v1/permissions/rules/{ruleId}` | ✅ | `permissionService.deleteRule`（不存在 ⇒ 200 幂等；审批规则删除 = 撤销放行） |
| GET | `/v1/permissions/rules/health` | ✅ | `permissionService.getRulesHealth`（设置页「检查规则健康」；R0 只读：规则文件 hash/外部修改/损坏/冲突；R5 起含 `ruleHits`（`staleDays/countingSince/observationDays/observationComplete/staleRules[]`，观察期不足 90 天 ⇒ 不报未命中）） |
| POST | `/v1/permissions/rules/simulate` | ✅ | 无前端调用方（R0 只读模拟：命中规则 + 最终 allow/ask/deny，不执行工具；2026-11-26 起带 `consistentWithExecution`（`false` = 模拟与执行非同一运行时，结论不可信；`null` = 执行侧未装配、无法核对）与可选 `consistencyNote`；body 可带 `workspaceRoots` / `sessionId`，用于「工作区作用域规则」与「按会话/工作区暂停」与执行同口径，2026-11-27） |
| GET | `/v1/permissions/rules/export` | ✅ | 无前端调用方（R2b 备份：`{version:1, exportedAt, rules}`，**不含**审批卡生成的指纹 / 工作区信任规则） |
| POST | `/v1/permissions/rules/import` | ✅ | 无前端调用方（R2b 回灌：body `{rules:[{behavior,toolName,contentPattern?}]}`；先全量校验再落盘，重复跳过、冲突/非法/预算 ⇒ 零写入） |
| POST | `/v1/permissions/approvals/pause` | ✅ | `permissionService.updateApprovalPause`（设置页开关；body `{enabled:boolean}`=旧形状只改全局，或 `{global?:boolean, sessions?:string[], workspaces?:string[]}` 整体写入 ⇒ `permission.pauseApprovalPersistence`；暂停后审批规则不参与判定、也不再新增，仍可逐条撤销；`sessions`/`workspaces` 只影响命中的会话 / 工作区根（根由服务端归一化后比较）） |
| GET | `/v1/permissions/metrics` | ✅ | 无前端调用方 |
| GET | `/v1/permissions/rbac` | ✅ | `permissionService.getRbac`（权限页 RBAC 面板；**需 admin**） |
| POST | `/v1/permissions/rbac` | ✅ | `permissionService.runRbac`（body `{command}`，经 CommandsOpsPort 复用 CLI 实现；**需 admin**） |

### §3.23.2 命令执行沙箱（只读诊断）

> S0（2026-11-17）：设置页需要如实回答"当前配置下命令会不会真的被沙箱约束"。
> 判定与执行链**同一来源**（`decideBashLandlockGate`），本接口**只读**：
> 不写配置、不改判定；`?refresh=1` 清探测器缓存后重测（默认用缓存）。
> 覆盖范围：同一组开关管 `bash` / `powershell` / `code_run`，且三平台首版**只隔离写**。

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/diagnostics/sandbox/probe` | ✅ | 无前端调用方（返回 `effective` + `helper.present/runnable` + 机读 `reasonCode`；Windows 自 2026-11-19 起 helper 补 `--probe` ⇒ `runnable` 为实测布尔值，缺失/失败分别报 `helper-missing` / `probe-failed|probe-timeout`） |

### §3.24 认证

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| POST | `/v1/auth/login` | ✅ | 无前端调用方 |
| POST | `/v1/auth/register` | ✅ | 无前端调用方 |
| POST | `/v1/auth/logout` | ✅ | 无前端调用方 |
| GET | `/v1/auth/me` | ✅ | 无前端调用方 |
| GET | `/v1/auth/permissions` | ✅ | 无前端调用方 |

### §3.25 API Keys

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/apikeys` | ✅ | 无前端调用方 |
| POST | `/v1/apikeys` | ✅ | 无前端调用方 |
| DELETE | `/v1/apikeys/{id}` | ✅ | 无前端调用方 |

### §3.26 记忆

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/memory` | ✅ | `memoryService.list` |
| GET | `/v1/memory/search` | ✅ | `memoryService.search` |
| GET | `/v1/memory/weights` | ✅ | `memoryService.getWeights` |
| GET | `/v1/memory/sync-status` | ✅ | `memoryService.getSyncStatus` |
| GET | `/v1/memory/{id}/summary` | ✅ | `memoryService.getSummary` |
| GET | `/v1/memory/{id}` | ✅ | `memoryService.get` |
| POST | `/v1/memory` | ✅ | `memoryService.create` |
| POST | `/v1/memory/sync` | ✅ | `memoryService.triggerSync` |
| POST | `/v1/memory/consolidate` | ✅ | `memoryService.consolidate` |
| PUT | `/v1/memory/{id}` | ✅ | `memoryService.update` |
| DELETE | `/v1/memory` | ✅ | `memoryService.deleteAll` |
| POST | `/v1/memory/create-from-file` | ✅ | `fileService.saveToMemory` |
| DELETE | `/v1/memory/{id}` | ✅ | `memoryService.delete` |
| POST | `/v1/memory/dream` | ✅ | `memoryService.triggerDream`（`memoryStore` / `MemoryPage` / `LiriPage`）；2026-11-25 起经 `DreamEngine` 管线，200=已执行、409=周期进行中、503=引擎未启动 |
| GET | `/v1/memory/dream/cycles` | ✅ | `memoryService.getDreamCycles`（`DreamLogTab` / `DreamCycleDetail` / `useDreamSessionIds`） |
| GET | `/v1/memory/dream/cycles/{cycleId}` | ✅ | `memoryService.getDreamCycle`（`DreamCycleDetail`） |
| GET | `/v1/memory/dream/cycles/analytics` | ✅ | **内部端点**：无前端调用方（2026-09-03 新增：DB 镜像分析视图，列表 + stats；参数 from/to/triggerSource/status/limit 语义见 dev_docs/dailys/20260903/3-4-梦境周期HTTP查询端点-设计方案-20260903.md） |
| GET | `/v1/memory/team/status` | ✅ | `memoryService.getTeamMemoryStatus`（`TeamMemoryPanel`）；返回 `configured`（**2N-11 起** = `memory.teamSync.enabled && (sharedDir 非空 ‖ 网络已配置)`；原实现只看 sharedDir，网络-only 时设置页被整体判为未启用）、`sharedConfigured`（2N-11：共享目录版是否启用）、`sharedDir`、`status`（synced/syncing/conflict/error/not_synced）、`lastSyncAt`、`records`（最新在前，≤10）；**`network`**（2026-11-25，2N-4 设置页状态）：`{configured, teamId, status(idle/syncing/success/conflict/error/not_configured), lastSyncAt, lastError}`（不含令牌；只读） |
| GET | `/v1/memory/team/conflicts` | ✅ | `memoryService.getTeamConflicts`（`TeamMemoryPanel`）；只读返回团队目录 `conflicts.json` 的候选（`generatedAt`/`total`/`candidates`），不做任何自动改写。**2N-8**：同时读取共享目录版目录与网络版 `localDir` 并去重（同 id 优先网络候选，与 resolve 入口判断顺序一致） |
| GET | `/v1/memory/team/audit` | ✅ | `memoryService.getTeamMemoryAudit`（`TeamMemoryPanel`，2026-11-25，2N-7）；只读聚合 `<team-memory>/sync-history.jsonl`：`{cycles, pulled, pushed, conflicts, rejectedSecrets, errors, lastAt, errorRate, recent[]}`；文件缺失 ⇒ `cycles=0` 的空报表（不伪造） |
| POST | `/v1/memory/team/sync` | ✅ | `memoryService.triggerTeamMemorySync`（`TeamMemoryPanel`「立即同步」，2026-11-25，2N-8）；body 可选 `{ full?: boolean }`（`full=true` ⇒ 清基线全量重同步）；200=`{success, result}`（`result` 与 `SyncResult` 同值，本轮错误在 `result.errors` 如实返回；2N-9：`result.rejected` = 密钥拒发条数，**不计入** `errors`）；400=`NOT_ENABLED`（总开关 `memory.teamSync.enabled` 未开启；2N-16：开关关 ⇒ 零请求）/`NOT_CONFIGURED`（未配 `serverUrl`）/`INVALID_REQUEST`；409=`SYNC_IN_PROGRESS`（已有同步在跑，单飞不排队） |
| POST | `/v1/memory/team/conflicts/resolve` | ✅ | `memoryService.resolveTeamConflict`（`TeamMemoryPanel`）；body `{ id, resolution: 'keep_local' \| 'keep_shared' }`；200=已采纳并自候选列表移除；400=`INVALID_REQUEST`/`NOT_CONFIGURED`；409=`RESOLVE_FAILED`（两侧文件缺失或源内容命中密钥，fail-closed）。**`source:'network'` 候选**（2026-11-25）：改走同步器 `resolveNetworkConflict` —— `keep_local` 清除该条 etag 基线（下次推送覆盖远端）、`keep_shared` 下载远端正文到本地；同样从候选列表移除，不再返回"无入口"。**2N-10**：CLI `/memory team` 与设置页同源 —— 合并列出两处候选并复用同一采纳判定（`resolveConflictCandidate`） |

### §3.27 文件系统 API

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/api/file/open` | ✅ | 无前端调用方 |
| GET | `/api/file/read` | ✅ | `chatStore` 直接 fetch |
| GET | `/api/file/paths` | ✅ | 无前端调用方 |
| GET | `/api/file/resolve-path` | ✅ | `filePathResolver.resolveFilePath` |
| GET | `/api/file/html/*` | ✅ | `FilePreviewContent` iframe 加载（路径段方式，HTML 预览及其相对引用的 css/js/图片） |

### §3.28 翻译 API

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| POST | `/v1/translate` | ✅ | `translateService.translate` |
| POST | `/v1/translate/stream` | ✅ | `translateService.streamTranslate` |
| GET | `/v1/translate/history` | ✅ | `translateService.getHistory` |

**请求示例（非流式）**：
```json
POST /v1/translate
{
  "text": "Hello world",
  "sourceLang": "auto",
  "targetLang": "zh"
}
```

**响应示例（非流式）**：
```json
{
  "data": {
    "id": "uuid",
    "sourceText": "Hello world",
    "translatedText": "你好世界",
    "sourceLang": "en",
    "targetLang": "zh",
    "model": "deepseek-chat",
    "durationMs": 1234,
    "usage": { "promptTokens": 10, "completionTokens": 5, "totalTokens": 15 },
    "createdAt": 1720000000
  }
}
```

**流式 SSE 事件**：
```
data: {"type":"token","token":"你"}
data: {"type":"token","token":"好"}
data: {"type":"done","result":{...}}
```

### §3.29 PDCA（长程任务编排，S1 灰度观测 2026-08-13 新增）

> 指标接口挂 `pdca-handlers.ts`（`handlePdcaMetrics`），数据源 `LongRunningTaskOrchestrator.getAllOrchestrators() → getMetrics()`。
> 记账同源：经典路径与快速路径（PlanDrivenLoop）步骤统计均经 `taskOrchestrator` 单例（TaskOrchestrator.ts L545）。
> 存量 `/v1/pdca/*` 路由 2026-09-03 起部分收录（list/start/status 契约，1-5 P1/P2）；audit/confirm/review/decide 仍属已知缺口（§5 待补齐登记）。

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/tasks/pdca/metrics` | ✅ | 无前端调用方（S1 灰度观测，curl 调用） |
| POST | `/v1/pdca/start` | ✅ | 无前端调用方；响应含 phase 契约（2026-09-03）：`{taskId, status:'started', workItemId, phase:'plan'}` |
| POST | `/v1/pdca/list` | ✅ | PdcaPipeline / projects 编排 tab / PlansPage；**摘要化（2026-11-08）**：请求体（可选）`{workspaceId?, projectId?, sessionId?, limit?, offset?}`（limit 默认 200、上限 500）；响应 `{items, total, limit, offset}`，`items` 按最近活动时间倒序，每项仅含 taskId/phase/status/归属字段/progress 数值/`updatedAt`（**不含** `plan`/`audit`/`lifecycle`，详情走 `GET /v1/pdca/:taskId`）；数据源 = 内存 orchestrator + checkpoint 回退（重启后非空），checkpoint-only 条目带 `source:'checkpoint'` |
| GET | `/v1/pdca/:taskId` | ✅ | PdcaPipeline / projects 编排 tab；读模型 = 有内存 → `getStatus()`（含 plan/progress/audit/currentStep/`workspace`）；无内存 → checkpoint 回退（1-5 P2，2026-09-04）：构造 getStatus 对齐形态（`plan`/`progress` 由快照 `steps` 推导并原样透传，无 steps 则省略不编造，带 `source:'checkpoint'`）；checkpoint 不存在 → `{taskId, phase:'none', planId:'', lifecycle:[]}`。`workspace`（2026-11-09 Q2）= **任务实际生效**的工作区（执行侧 `isolation.workspace`），仅在内存路径返回，checkpoint 回退省略（不编造） |

> LRO-12（2026-10-26）：`progress.percent` 受**产物门**约束（与 `TaskOrchestrator.getPlanProgress` 同口径）——
> 已采集产物台账的完成步若为零产物（`artifacts: []`）**不推进进度**；额外字段 `progress.artifacts`（产物路径数）
> 与 `progress.artifactGated`（是否有完成步因零产物未计入）。内存态与 checkpoint 回退两条路径口径一致。

**响应示例**：
```json
{
  "tasks": [{ "taskId": "pdca_xxx", "metrics": { "totalCycles": 1, "totalSteps": 4, "completedSteps": 3, "failedSteps": 0, "avgStepDurationMs": 1200, "avgReviewScore": 85, "reviewPassRate": 100, "toolFailureSteps": 0, "abortRate": 0 } }],
  "total": { "totalCycles": 1, "totalSteps": 4, "completedSteps": 3, "failedSteps": 0, "avgStepDurationMs": 1200, "avgReviewScore": 85, "reviewPassRate": 100, "toolFailureSteps": 0, "abortRate": 0 }
}
```

---

### 3.15 Inbox API（v2.2 新增）

| 方法 | 路径 | 描述 |
|------|------|------|
| **GET** | `/v1/inbox` | 列出 Inbox 项（支持 ?sessionId=&status=&type=&limit=&offset=） |
| **GET** | `/v1/inbox/count` | 获取待处理数量（支持 ?sessionId=） |
| **GET** | `/v1/inbox/:id` | 获取单个 Inbox 项 |
| **POST** | `/v1/inbox/:id/reply` | 回复 Inbox 项（body: { reply, selectedOption? }）。**M2-T2.1**：批准类答复（approve/allowlist_tool/allowlist_command/allowlist_workspace_command）由后端 fire-and-forget 续跑——checkpoint/resume 优先，无自动检查点时从 events.jsonl 尾部重建未完成 turn（已答工具跳过，对齐 openworker `_unanswered_trailing_tool_calls`）；前端不再负责续跑决策。**G3（2026-11-14）**：`allowlist_workspace_command` = 命令级「本工作区永久信任」（精确命令文本 `^…$` + 工作区根作用域，写入 `tool_rules.json`）。双渠道并发答复由 DB 级 CAS（pending→processing）保证 first-responder-wins，二次答复返回 `already_processed`/`concurrent_conflict` |
| **POST** | `/v1/inbox/approve-all` | **P1-1（2026-11-06）批量审批**：body `{ sessionId, reply?（缺省 approve）, toolName?, ids? }` ⇒ 落地该会话 `type=approval` 的 pending 项，**只触发一次**续跑（逐项 `deferResume`，避免 N 次续跑争会话互斥）。**B8（2026-11-18）**：`ids` 为前端「逐条勾选」的选中集合（非空时只落地选中项，未选中的卡保持 pending；上限 50 条）。返回 `{ applied, sessionId, resolved[], skipped[{id,kind}], resumed }`；`applied=false` 表示无一项落地（全过期/已处理） |

**InboxItem 数据结构**：
```json
{
  "id": "uuid",
  "sessionId": "abc123",
  "type": "approval|question|authorization",
  "title": "PDCA 计划审批",
  "message": "目标描述...",
  "status": "pending|replied|expired|dismissed",
  "reply": "批准",
  "options": ["approve", "reject", "modify"],
  "offlineCapable": true,
  "source": "pdca",
  "metadata": {},
  "createdAt": 1720000000,
  "updatedAt": 1720000000,
  "repliedAt": 1720000100
}
```

### 3.16 Usage API

| 方法 | 路径 | 描述 |
|------|------|------|
| **GET** | `/v1/usage` | 获取用量统计（支持 ?range=today\|7d\|30d&sessionId=） |

### §3.29.1 编排模式目录（PC-6，2026-10-07 新增登记）

> 路由注册：`plan-flow-routes.ts`（`dispatchPlanFlowRoutes`，编排域）；handler `plan-flow-handlers.ts#handleListPatterns`。
> 数据源：app 层纯函数 `query/patternAssembler.ts#listPatternCatalog()`（= 模式注册表 `core/patterns` + **装配状态** `instantiatePattern` + **触发可达性** `isPatternReachable`），经服务层端口 `getQueryOpsPort().listOrchestrationPatterns()` 转调（不新增第二套判定）；导出端点同链路（`handleExportPatternCatalog` → `exportPatternCatalogSnapshot()` → `writePatternCatalogSnapshot()`）。
> 前端调用方：`ChatInspector` 的「模式」Tab（`components/ChatInspector/PatternsTab.tsx` → `services/planService.ts#patternService.list`）。

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/patterns` | ✅ | ChatInspector「模式」Tab（只读；无参数、无会话上下文） |
| POST | `/v1/patterns/export` | ✅ | ChatInspector「模式」Tab 的「导出快照」按钮（**有写盘副作用** ⇒ POST） |

**响应**：`{ patterns: [{ name, displayName, when, roles, bindings:[{role,providers[]}], assembler, status:'ready'\|'unavailable', route?, reason?, reachable, unreachableReason?, featureGate? }] }`

- **如实语义**：`unavailable` **不是缺漏** —— 表示「无运行时 / 无触发场景」或「运行时由别处独立驱动」（`reason` 给出原因，原样透传，前端不改写）；
- `route` 仅 `ready` 时存在（当前闭集：`research` / `verify`）；`reason` 仅 `unavailable` 时存在。
- **可达性维度（2026-10-07 新增）**：`reachable`（选择层是否会产出本模式）与 `status`（装配层）**正交**；`status==='ready' && !reachable` = 「接线已就位但当前**不可达**」（如 `self_verify`）；`unreachableReason` 仅 `!reachable` 时存在（**原样透传不改写**）；`featureGate`（`{flag, enabled}`）仅出现在声明了门控的模式上（`enabled` 为**读取时刻**的值）。唯一事实源：`patternAssembler#ASSEMBLER_SPECS`（装配）+ `core/patterns/PatternSelector#PATTERN_SELECTION_RULES`（触发）。
- **导出端点**（`POST /v1/patterns/export`）：把当前目录落盘为静态快照 `~/.pyapp/data/reports/pattern_catalog.json`（留档 / 跨版本 diff），返回 `{ path, entryCount }`（`path` = **绝对路径**，供 UI 回显）；写盘失败 ⇒ 非 2xx（不静默）。

```json
{
  "patterns": [
    {
      "name": "competitive_strategy",
      "displayName": "对抗竞争策略",
      "when": "研究/决策型任务（多方案权衡、选型建议）——需候选生成 + 对抗批评收敛",
      "roles": ["generator", "adversarial-reviewer", "aggregator"],
      "bindings": [
        { "role": "generator", "providers": ["competitive_strategy_orchestrator", "parallel_agent_scheduler"] }
      ],
      "assembler": "competitive_strategy",
      "status": "ready",
      "route": "research"
    }
  ]
}
```

### §3.30 媒体（Media，2026-08-26 新增登记）

> 路由注册：`tool-media-routes.ts`（`dispatchToolMediaRoutes`）。
> 此前 images/videos 端点未登记，属已知缺口（§5），本次一并补齐。

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/images/list?page=&pageSize=&keyword=&dateRange=` | ✅ | `MediaPage.loadGallery`（keyword/dateRange 2026-08-26 新增：文件名/mtime 过滤） |
| GET | `/v1/images/metadata?path=` | ✅ | `MediaPage`（imageService） |
| GET | `/v1/images/static/*` | ✅ | 画廊 img src |
| POST | `/v1/images/upload` | ✅ | `imageService.upload` |
| DELETE | `/v1/images/delete?path=` | ✅ | `MediaPage.handleDeleteItem` |
| GET | `/v1/videos/list?page=&pageSize=&keyword=&dateRange=` | ✅ | `MediaPage.loadGallery`（keyword/dateRange 2026-08-26 新增） |
| GET | `/v1/videos/metadata?path=` | ✅ | `MediaPage` |
| GET | `/v1/videos/by-source-image?path=` | ✅ | 图生视频关联 |
| GET | `/v1/videos/thumbnail?path=` | ✅ 2026-08-26 新增 | 画廊视频 poster（ffmpeg 截帧 + mtime 缓存） |
| GET | `/v1/videos/static/*` | ✅ | 画廊 video src（支持 Range） |
| DELETE | `/v1/videos/delete?path=` | ✅ | `MediaPage.handleDeleteItem` |
| **POST** | `/v1/videos/extract-audio?path=` | ✅ 2026-08-26 新增 | `MediaPage` 右键菜单"提取音频" |
| POST | `/v1/video/tasks/:id/cancel` | ✅ 2026-08-26 新增 | `videoService.cancelVideoTask`（取消视频生成） |
| GET | `/v1/audio/static/*` | ✅ | 提取音频后播放/下载 |

**`POST /v1/videos/extract-audio` 说明**（P0-3 第二步）：
- `path` 参数与 delete 一致：相对 `~/.pyapp/media/video/` 的文件名或绝对路径
- 后端 `videoProcessor.extractAudio`（ffmpeg）转码为 16kHz 单声道 WAV
- 输出到 `~/.pyapp/media/audio/`，返回 `{ success, url: '/v1/audio/static/<name>.wav', path }`

---

### §3.31 Workspaces（2026-08-30 新增登记）

> 路由注册：`workspace-routes.ts`（`dispatchWorkspaceRoutes`）。
> 其余 `/v1/workspaces/*` 端点（list/sessions/items/tasks/config/rules/liri/changesets 等）未在清单收录，属已知缺口（§5 待补齐登记）。

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| DELETE | `/v1/workspaces/:id` | ✅ 2026-08-30 新增 | `workspaceService.deleteWorkspace`（workspaceSlice.deleteWorkspace → ProjectsPage「删除项目 / 撤销创建」、WorkspaceSwitcher） |

**说明**：按 `meta.id`（`ws_*`）匹配工作空间，删除其物理目录 + `.workspace.json` 元数据；不存在返回 404。修复前端删除项目后本地工作空间目录残留（此前 404 被 workspaceSlice catch 吞掉）。

---

### §3.32 Workflow Templates（工作流模板，2026-10-08 新增登记）

> 路由注册：`monitor-command-routes.ts`（`---- Workflow Templates ----` 段）。
> Handler：`infrastructure/http/handlers/workflow-template-handlers.ts`。
> 持久化：用户自定义模板落盘 `workflow_templates` 表（唯一 `app.db`；`getWorkflowTemplateStore()`），
> 4 个内建模板保持代码内静态（不入库）。规格：`.trae/specs/workflow-template-persistence.md`。

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/workflows/templates` | ✅ | `workspaceService.getWorkflowTemplates`（**无组件引用**，属预留接口 P3-1） |
| GET | `/v1/workflows/templates/:id` | ✅ 未命中 → 404 | `workspaceService.getWorkflowTemplate`（同上，预留） |
| POST | `/v1/workflows/templates` | ✅ 201；缺 `name`/`steps` → 400；服务端生成 `user_*` id | `workspaceService.createWorkflowTemplate`（同上，预留） |
| PUT | `/v1/workflows/templates/:id` | ✅ 200；`builtin:*` → 403；未命中 → 404 | `workspaceService.updateWorkflowTemplate`（同上，预留） |
| DELETE | `/v1/workflows/templates/:id` | ✅ 200 `{success:true}`；`builtin:*` → 403；未命中 → 404 | `workspaceService.deleteWorkflowTemplate`（同上，预留） |
| POST | `/v1/workflows/templates/:id/run` | ✅ **2026-10-08 新增（P0-2(a)）**；body `{params?}`；200 `{success:true,completedSteps,value?}` / 404 / 400（`builtin:*` = **存在但不可执行**（人工方法论清单、未声明 `tool`）；或 `not-executable` / `failed`，后者含 `stopReason`） | **后端已实现；前端暂无调用方**（模板 UI 未做，P3-1） |

**说明**：2026-10-08 前用户模板仅存于模块私有内存 Map，**进程重启即丢**；本批改为经 `WorkflowTemplateStore` 落盘（语义/状态码不变）。

**`steps[]` 字段扩展（P1-19 ②，2026-10-08）**：`steps[]` 新增**可选 `tool: string`**（显式声明该步骤调用的工具名）。
**缺省 = 该模板不可执行**（不会被装配为 `WorkflowDefinition`；不派生、不降级）。带 `tool` 的模板经装配层 `templateToDefinition()`
成为 seam 工作流（名 `template:<模板id>`），由 `WorkflowTemplateProvider` 承载。4 个内建模板不含 `tool` ⇒ 行为不变。

**执行与权限（P0-2(a) + S24 ③，2026-10-08）**：**触发入口两个** —— ① `POST /v1/workflows/templates/:id/run`（人/脚本）；
② **模型可见专用工具 `workflow:run-template`**（`action: list | run`；**不用 `enum`** —— 模板是运行期 CRUD 的动态目录，
未知 id 时回列可用清单；**已登记 `TOOL_CATEGORIES` = `assist`**，否则按 wire 名裁剪会落 `misc` ⇒ 模型不可见，N-44/N-45）。
`office:workflow` 的 enum **未改**。执行前过**权限预检**：**仅允许非破坏性工具**
（`tools/toolEffects.ts` 的 `sideEffect === 'none'`；**未声明工具同样拒绝**，fail-closed），
越界 ⇒ **整体拒绝**（HTTP 400 / 工具 FAILURE，`completedSteps` 为空、error 列出越界工具），**不静默跳过越界步骤**。

### §3.33 VFS 挂载管理（用户可配置挂载面，2026-10-08 新增登记）

> 规格：`.trae/specs/ai-vfs-user-mountable.md` §8.2（冻结契约）/ §8.3（前端管理面）。
> 事实源：`~/.pyapp/config.json` 的 `vfs.mounts`（经 `configManager` 读写）；**无热更新**，保存后需重启生效。
> 可挂载源**仅** `dev_docs` + `mcp`（`mcp` 条目 `server` 必填非空）。

| 方法 | 路径 | 后端状态 | 前端调用方 |
|------|------|----------|-----------|
| GET | `/v1/vfs/mounts` | ✅ | `vfsService.listMounts`（返回 `{mounts, availableSchemes, mcpServers, requiresRestart}`；设置页子页 `VfsMountsPanel`） |
| PUT | `/v1/vfs/mounts` | ✅；body `{mounts:[{scheme,server?,enabled?}]}`；校验失败 ⇒ 400 `{error:{code:'INVALID_MOUNTS',message}}`（**不写盘**） | `vfsService.saveMounts`（同上） |

---

## §4 前端服务 → 后端接口映射表（三级降级全景）

| 前端服务 | 方法 | HTTP 路径 | Tauri IPC 命令 | IPC 状态 |
|----------|------|----------|---------------|----------|
| **chatService** | `startBackend` | `/health` + IPC | `start_backend`, `get_backend_secret` | ✅ |
| | `stopBackend` | — | `stop_backend` | ✅ |
| | `getBackendStatus` | `/health` + IPC | `get_backend_status` | ✅ |
| | `sendMessage` | `POST /v1/chat/completions` | `send_message` | ✅ |
| | `streamMessage` | `POST /v1/chat/completions` (stream) | `stream_message` | ✅ |
| | `fetchModels` | `GET /v1/models` | — | ✅ (HTTP only) |
| | `updateMessageBlocks` | `PUT /api/session/{id}/message/{msgId}/blocks` | — | ✅ (HTTP only) |
| **sessionService** | `list` | `GET /v1/sessions` | `list_sessions` | ✅ |
| | `create` | `POST /v1/sessions`（body 可选 `temporary: boolean`，A1 临时对话） | `create_session` | ✅ |
| | `switch` | `POST /v1/sessions/{id}/switch` | `switch_session` | ✅ |
| | `delete` | `DELETE /v1/sessions/{id}` | `delete_session` | ✅ |
| | `rename` | `PUT /v1/sessions/{id}` | `rename_session` | ✅ |
| | `updateSessionMeta` | `PATCH /v1/sessions/{id}/meta` | — | ✅ (HTTP only) |
| | `getWorkspaceInfo` | `GET /v1/sessions/{id}/workspace` | — | ✅ (HTTP only, 2026-12-05；工作目录 chip) |
| | `setPinned` | `PATCH /v1/sessions/{id}/meta`（pinned-only） | — | ✅ (HTTP only) |
| | `getCurrent` | `GET /v1/sessions/current` | `get_current_session` | ✅ |
| | `get` | `GET /v1/sessions/{id}` | `get_session` | ❌ |
| | `generateTitle` | `POST /v1/sessions/{id}/title` | `generate_session_title` | ❌ |
| | `getMessages` | `GET /v1/sessions/{id}/messages` | `get_session_messages` | ❌ |
| | `searchMessages` | `GET /v1/sessions/messages/search?q=&limit=&moduleType=` | — | ✅ (HTTP only, 2026-09-18 FTS5 全文搜索；**2026-09-20 新增可选 `moduleType`** 作用域下推：仅返回该模块会话内的命中，谓词在引擎内生效早于 `limit` 截断；不传时保持全局语义 —— 见 N-66) |
| | `clearAll` | `DELETE /v1/sessions` | `clear_all_sessions` | ❌ |
| **agentRoleService** | `list` | `GET /v1/agent-roles` | — | ✅ (HTTP only；**2026-09-21 补登**：端点自 O11 前即存在但未入清单) |
| | `get` | `GET /v1/agent-roles/{agentId}` | — | ✅ (HTTP only) |
| | `create` | `POST /v1/agent-roles` | — | ✅ (HTTP only；body 增 `model` 字段——O11-2 `agent_roles.model` 列；**2026-09-21 T5**：`model` 为**模型名**（`model_registry.modelId`）且必须 `activeModelService.isModelAvailable()` 认可（否则 400）；**T9**：body 增 `canDelegate`（布尔，缺省 false = 不可再委派）) |
| | `update` | `PUT /v1/agent-roles/{agentId}` | — | ✅ (HTTP only；同上；~~落库后 `agentRegistry.invalidateCache()`——O11-3 消除 30s 窗口~~ **2026-09-21 更正**：该调用经复核为**空修复**（清的缓存与解析链读取路径无交集）⇒ O17 已删除，改为刷新工具 schema 的可用清单快照 `refreshAvailableSubagentTypeNames()`) |
| | `remove` | `DELETE /v1/agent-roles/{agentId}` | — | ✅ (HTTP only；同上；**T9**：`canDelegate` 亦支持部分更新——仅显式布尔值才改写) |
| **agentControlService** | `getControl` | `GET /v1/agents/control` | — | ✅ (HTTP only；**2026-09-21 新增**：spawn 暂停态 + 活跃代理只读投影（**不含 `sessionId`**，守 O10a②）) |
| | `getRuns` | `GET /v1/agents/runs?limit=N` | — | ✅ (HTTP only；**2026-09-21 新增 T8**：最近运行台账只读查询（读 `agent_runs`，磁盘面）——返回 `status`/`agentType`/`descriptorSource`（O19 来源）/**不含 `sessionId`、`owner_pid`**；`limit` 1..200 默认 50，按 `started_at` 倒序) |
| | `getCatalog` | `GET /v1/agents/catalog` | — | ✅ (HTTP only；**2026-12-03 新增**：只读 Agent 目录 = 内置子代理（`BUILTIN_AGENTS`）+ `agent_roles` + PDCA 角色 + 内部编排角色；同名时 DB 角色覆盖内置；返回 `entries[]` 与 `defaultStrategy`；每条含 `kind: selectable \| internal`，`source` 取值 `builtin \| db \| pdca \| internal`) |
| | `getUsage` | `GET /v1/agents/usage` | — | ✅ (HTTP only；**2026-12-03 新增 P3-1**：目录 + `agent_runs` 聚合，返回每个角色的 `runs` / `lastStartedAt` / `lastStatus`；PDCA 角色不经 AgentTool 台账 ⇒ `runs` 恒 0) |
| | `listLoops` | `GET /v1/agents/loops?limit=N&groupBy=loopType\|roleId&loopType=&roleId=&triggerKind=` | — | ✅ (HTTP only；**2026-12-03 新增 P1-1**：循环运行台账 `loop_runs`（ReAct / TAOR / PDCA / cron / selfWake / knowledge_compile / dream / adaptation / stage / alwayson），返回 `entries[]`（含 `loopType` / `roleId` / `stopReason` / `triggerKind` / `policyVersion`）与按 `groupBy`（默认 `loopType`，缺失角色归 `unassigned`）的 `summary[]` 聚合；**2026-12-10 P1**：`stopReason` 增加 `loop_unclassified`（未登记/空终止原因的显式桶，不混入 `loop_error`），`summary[]` 增加 `unclassified` 计数；**P2**：新增 `loop_paused` 状态（审批挂起/环境阻塞/验证升级），`summary[]` 增加 `paused` 计数；**P3**：`entries[]` 增加 `parentId`（外层循环 `loop_key`，当前已接线 stage → 子 PDCA）；**P4**：`summary[]` 增加 `incomplete`（outcome=incomplete 计数）与 `resumable`（facet 可续跑计数，含 failed-but-resumable），原始原因自动并入 `metadata.terminationReason` 落库供重算) |
| | `listLoopShadow` | `GET /v1/agents/loops/shadow?limit=N` | — | ✅ (HTTP only；**2026-12-03 新增 P3-3**：影子账本只读查询 —— `LOOP_SHADOW=observe` 时自动循环只记录不执行的候选，读 `<dataDir>/loops/shadow.jsonl`；返回 `{ mode: 'off'\|'observe', entries[] }`，`entries` 含 `at` / `loopType` / `loopKey` / `triggerKind` / `detail`；`limit` 1..500 默认 50，文件不存在 ⇒ 空数组) |
| | `pauseSpawn` | `POST /v1/agents/pause` | — | ✅ (HTTP only；**新增**：E2 暂停开关——`{reason?}` ⇒ **阻断新 spawn、在途继续跑**) |
| | `resumeSpawn` | `POST /v1/agents/resume` | — | ✅ (HTTP only；**新增**：恢复 spawn；进程内状态，重启即恢复未暂停) |
| | `stop` | `POST /v1/agents/{id}/stop` | — | ✅ (HTTP only；body 带 `sessionId` ⇒ **O10a① Tier2 归属校验**，不一致则 409；**无 sessionId 必须显式 `{"privileged": true}`**，否则 400 —— 2026-10-23 起不再"不传即特权") |
| **toolService** | `list` | `GET /v1/tools` | `list_tools` | ✅ |
| | `execute` | `POST /v1/tools/{name}/execute` | `execute_tool` | ✅ |
| | `getToolVisibilityReport` | `GET /v1/tools/visibility?taskType=&extraCategories=` | — | ✅ (HTTP only；**2026-10-16 P1 新增**：工具**可见性报表**（`reasons` 解释"为什么不可见"），**只读**、不参与注册/裁剪/执行 —— 详见 §3.7) |
| **configService** | `get` | `GET /v1/config/{key}` | `get_config` | ✅ |
| | `set` | `PUT /v1/config/{key}` | `set_config` | ✅ |
| | `list` | `GET /v1/config` | `list_config` | ✅ |
| **appConfigService** | `get` | — | `get_app_config` | ✅ |
| | `set` | — | `set_app_config` | ✅ |
| **knowledgeService** | `list` / `listFiles` | `GET /v1/knowledge` | `list_knowledge` | ❌ |
| | `get` | `GET /v1/knowledge/{id}` | `get_knowledge` | ❌ |
| | `create` | `POST /v1/knowledge` | `create_knowledge` | ❌ |
| | `update` | `PUT /v1/knowledge/{id}` | `update_knowledge` | ❌ |
| | `delete` | `DELETE /v1/knowledge/{id}` | `delete_knowledge` | ❌ |
| | `search` / `hybridSearch` | `POST /v1/knowledge/search` | `search_knowledge` | ❌ |
| | `listBases` | `GET /v1/knowledge/bases` | `list_knowledge_bases` | ❌ |
| | `createBase` | `POST /v1/knowledge/bases` | `create_knowledge_base` | ❌ |
| | `updateBase` | `PUT /v1/knowledge/bases/{name}` | `update_knowledge_base` | ❌ |
| | `deleteBase` | `DELETE /v1/knowledge/bases/{name}` | `delete_knowledge_base` | ❌ |
| | `updateDoc` | `PUT /v1/knowledge/docs` | — | ✅ (2026-08-07 P2-4 支持 base 移动) |
| | `trash` | `POST /v1/knowledge/trash` | — | ✅ (2026-08-07) |
| | `restoreSnapshot` | `POST /v1/knowledge/restore` | — | ✅ (2026-08-07 P2-5) |
| | `restoreTrash` | `POST /v1/knowledge/restore-trash` | — | ✅ (2026-08-07) |
| | `cloneBase` | `POST /v1/knowledge/bases/{name}/clone` | — | ✅ (v8.0 新增) |
| | `duplicateBase` | `POST /v1/knowledge/bases/{name}/duplicate` | — | ✅ (v8.0 新增) |
| | `listFAQ` | `GET /v1/knowledge/{base}/faq` | — | ✅ (v8.0 新增) |
| | `createFAQ` | `POST /v1/knowledge/{base}/faq` | — | ✅ (v8.0 新增) |
| | `updateFAQ` | `PUT /v1/knowledge/{base}/faq/{id}` | — | ✅ (v8.0 新增) |
| | `deleteFAQ` | `DELETE /v1/knowledge/{base}/faq/{id}` | — | ✅ (v8.0 新增) |
| | `batchDeleteFAQ` | `POST /v1/knowledge/{base}/faq/batch-delete` | — | ✅ (v8.0 新增) |
| | `importFAQ` | `POST /v1/knowledge/{base}/faq/import` | — | ✅ (v8.0 新增) |
| | `searchFAQ` | `GET /v1/knowledge/{base}/faq/search?q=...` | — | ✅ (v8.0 新增) |
| | `getFAQCategories` | `GET /v1/knowledge/{base}/faq/categories` | — | ✅ (v8.0 新增) |
| **agentService** | `listTasks` | `GET /v1/agents/tasks` ✅ | `list_agent_tasks` | ❌ |
| | `getTask` | `GET /v1/agents/tasks/{id}` ✅ | `get_agent_progress` | ❌ |
| | `getTaskLogs` | `GET /v1/agents/tasks/{id}/logs` ✅ | —（HTTP only） | ✅ |
| | `createTask` | `POST /v1/agents/tasks` ✅ | —（HTTP only） | ✅ |
| | `executeTask` | `POST /v1/agents/tasks/execute` ✅ | —（HTTP only） | ✅ |
| | `updateTask` | `PUT /v1/agents/tasks/{id}` ✅ | —（HTTP only） | ✅ |
| | `deleteTask` | `DELETE /v1/agents/tasks/{id}` ✅ | —（HTTP only） | ✅ |
| | `cancelTask` | `POST /v1/agents/tasks/{id}/cancel` ✅ | —（HTTP only） | ✅ |
| | `listTaskHistory` | `GET /v1/agents/tasks/history` ✅ | —（HTTP only） | ✅ |
| **fileService** | `listDir` | — | `list_files` | ❌ |
| | `readFile` | — | `read_file` | ❌ |
| | `upload` / `uploadBase64` | `POST /v1/files/upload` | — | ✅ (HTTP only) |
| | `convert` | `POST /v1/files/convert` | — | ✅ (HTTP only) |
| | `detect` | `POST /v1/files/detect` | — | ✅ (HTTP only) |
| | `sendToAI` | `POST /v1/files/send-to-ai` | — | ✅ (HTTP only) |
| | `getRegistryList` | `GET /v1/files/registry/list` | — | ✅ (HTTP only) |
| | `getRegistryDetail` | `GET /v1/files/registry/detail` | — | ✅ (HTTP only) |
| | `searchRegistry` | `GET /v1/files/registry/search` | — | ✅ (HTTP only) |
| | `getRegistryStats` | `GET /v1/files/registry/stats` | — | ✅ (HTTP only) |
| | `deleteRegistryFiles` | `DELETE /v1/files/registry/delete` | — | ✅ (HTTP only) |
| **voiceService** | 全部 13 个方法 | 全部 ✅ | — | ✅ (HTTP only) |
| **channelService** | 全部 8 个方法 | 6/8 ✅ | — | ✅ (HTTP only 含 2 缺口) |
| **skillService** | 全部 8 个方法 | 7/8 ✅ | — | ✅ (HTTP only 含 1 缺口) |
| **skillMarketService** | 全部 14 个方法 | 11/14 ✅ | — | ✅ (HTTP only 含 3 缺口) |
| **memoryService** | 全部 12 个方法 | 全部 ✅ | — | ✅ (HTTP only) |
| **monitorService** | 全部 7 个方法 | 全部 ✅ | — | ✅ (HTTP only) |
| **modelService** | `list` | 全部 ✅ | — | ✅ (HTTP only) |
| **modelSwitchService** | 全部 5 个方法 | 全部 ✅ | — | ✅ (HTTP only) |
| **routerService** | `getConfig` | `GET /v1/router/config` ✅ | — | ✅ (New) |
| | `updateConfig` | `PUT /v1/router/config` ✅ | — | ✅ (New) |
| **usageService** | 全部 5 个方法 | 全部 ✅ | — | ✅ (HTTP only) |
| **inboxService** | `list` | `GET /v1/inbox` ✅ | — | ✅ (v2.2 新增) |
|  | `get` | `GET /v1/inbox/:id` ✅ | — | ✅ |
|  | `count` | `GET /v1/inbox/count` ✅ | — | ✅ |
|  | `reply` | `POST /v1/inbox/:id/reply` ✅ | — | ✅ |
| **cockpitService** | `getSnapshot` | `GET /v1/cockpit` ✅ | — | ✅ (P39-b-2) |
|  | `getHistory` | `GET /v1/cockpit/:id/history` ✅ | — | ✅ |
|  | `takeover` | `POST /v1/cockpit/:id/takeover` ✅ | — | ✅ |
| **pricingService** | 全部 3 个方法 | 全部 ✅ | — | ✅ (HTTP only) |
| **balanceService** | `check` | `POST /v1/usage/balance` ✅ | — | ✅ (HTTP only) |
| | `batchCheck` | `GET /v1/usage/balances` ✅ **新增** | — | ✅ (HTTP only) |
| **providerService** | 全部 9 个方法 | 全部 ✅ | — | ✅ (HTTP only) |
| **mcpMarketplaceService** | 全部 11 个方法 | 全部 ✅ | — | ✅ (HTTP only) |
| **translateService** | `translate` | `POST /v1/translate` ✅ | — | ✅ (HTTP only) |
| | `streamTranslate` | `POST /v1/translate/stream` ✅ | — | ✅ (HTTP only) |
| | `getHistory` | `GET /v1/translate/history` ✅ | — | ✅ (HTTP only) |
| **vfsService** | `listMounts` | `GET /v1/vfs/mounts` ✅ | — | ✅ (HTTP only；2026-10-08 新增) |
| | `saveMounts` | `PUT /v1/vfs/mounts` ✅ | — | ✅ (HTTP only；2026-10-08 新增) |

---

## §5 已知问题与缺口（按严重程度排序）

### §5.1 HTTP 路由缺失（后端未实现，前端调用 → 404/500）

| # | 缺失路由 | 调用方 | 影响 |
|---|----------|--------|------|
| 1 | `POST /v1/agents/tasks/execute` | `agentService.executeTask` | Agent 任务执行失败 |
| 2 | `PUT /v1/agents/tasks/{id}` | `agentService.updateTask` | 任务更新失败 |
| 3 | `DELETE /v1/agents/tasks/{id}` | `agentService.deleteTask` | 任务删除失败 |
| 4 | `GET /v1/agents/tasks/{id}/logs` | `agentService.getTaskLogs` | 日志查询失败 |
| 5 | `GET /v1/agents/tasks/history` | `agentService.listTaskHistory` | 历史任务为空 |
| 6 | `GET /v1/channels/{id}/health` | `channelService.health` | 渠道健康检查失败 |
| 7 | `POST /v1/channels/config/apply` | `channelService.applyConfig` | 配置应用失败 |
| 8 | `GET /v1/skills/{id}/files` | `skillService.getFiles` | 技能文件列表为空 |
| 9 | `GET /v1/skills/export` | `skillMarketService.exportAll` | 技能导出失败 |
| 10 | `POST /v1/skills/import` | `skillMarketService.importSkills` | 技能导入失败 |
| 11 | `POST /v1/skills/{id}/clone` | `skillMarketService.clone` | 技能克隆失败 |

### §5.2 Tauri IPC 命令缺失（Tauri 桌面环境 fallback 失效）

以下模块在 Tauri 桌面环境下 HTTP 失败后，`tryTauri()` 会调用不存在的 IPC 命令 → catch 异常 → 降级到内存 mock（数据为空但不会崩溃）。

| 模块 | 缺失 IPC 命令 | 数量 |
|------|-------------|------|
| `knowledgeService` | `list_knowledge`, `get_knowledge`, `create_knowledge`, `update_knowledge`, `delete_knowledge`, `search_knowledge`, `list_knowledge_bases`, `create_knowledge_base`, `update_knowledge_base`, `delete_knowledge_base` | 10 |
| `agentService` | `list_agent_tasks`, `get_agent_progress`, `get_agent_task_logs`, `create_agent_task`, `execute_agent_task`, `update_agent_task`, `delete_agent_task`, `cancel_agent_task`, `list_agent_task_history` | 9 |
| `sessionService` | `get_session`, `generate_session_title`, `get_session_messages`, `clear_all_sessions` | 4 |
| `fileService` | `list_files`, `read_file` | 2 |

### §5.3 后端已有路由但前端无调用方（预留接口）

以下路由已在后端 `LocalHTTPService` / `ModelManagementAPI` 中注册，但 `client/src/` 中未找到直接调用方。按模块：

- **模型**: `/v1/models/test`
- **模型配置**: `/v1/models/app-config` CRUD（4 个端点）
- **知识库**: `/v1/knowledge/save-from-chat`, `upload`, `compile`, `raw-files`, `lineage`, `docs`, `export-to-notebook`, `import-from-file`, `batch-delete`, `batch-tag`
- **Buddy**: 全部 4 个端点
- **Cron**: 全部 6 个端点
- **配置**: `DELETE /v1/config/{key}`
- **设置**: `GET/PUT /v1/settings/data-directory`
- **费用**: `/api/cost/summary`, `/api/cost/records`, `/api/cost/range`
- **命令**: `/v1/commands`, `/v1/commands/execute`
- **认证**: 全部 5 个端点
- **API Keys**: 全部 3 个端点
- **文件系统**: `/api/file/open`, `/api/file/paths`
- **系统**: `/v1/events` (SSE)

### §5.4 前端调用方式不统一（非标准路径）

| 文件 | 调用方式 | 路径 | 问题 |
|------|---------|------|------|
| `chatStore.ts:561` | 直接 `fetch()` | `/api/file/read?path=...` | 未走 `httpClient`，无 Bearer 认证头 |
| `filePathResolver.ts:11` | 直接 `fetch()` | `/api/file/resolve-path?path=...` | 未走 `httpClient` |
| `voiceService.ts:103` | 直接 `fetch()` + FormData | `/v1/voice/upload` | 未走 `httpClient`，但后端是 FormData 上传场景 |
| `voiceService.ts:116` | 直接 `fetch()` | `/v1/voice/stream/{id}` | 未走 `httpClient` |

---

## §6 维护规则

### 6.1 新增接口流程

1. 查本文档确认无重复
2. 后端 `LocalHTTPService.handleRequest()` 注册路由
3. 如需 Tauri fallback → Rust `lib.rs` `invoke_handler` 新增命令
4. 更新本文档对应表格，标记 ✅
5. PR 中附上本文档变更 diff

### 6.2 修改接口流程

1. 查 §4 映射表确认所有调用方
2. 同步修改后端、前端、Rust IPC（如适用）
3. 更新本文档对应条目
4. PR 描述中注明 breaking change

### 6.3 删除接口流程

1. 查 §4 确认无调用方或已清理
2. 从本文档移除对应条目
3. 移除后端路由 + Rust 命令（如适用）

### 6.4 PR Review 检查项

- [ ] 新路由/命令是否已在本文档登记？
- [ ] 前端 `invoke` 的 Tauri 命令是否在 §2 中存在？
- [ ] HTTP 请求方法、路径、参数是否与 §3 一致？
- [ ] 是否新增了 §5 已知缺口？
- [ ] 直接 `fetch()` 的调用是否应改用 `httpClient`？

---

## §3.34 会话系统升级接口（2026-12-25）

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/v1/sessions/{id}/observation` | 会话读取切面 opening 快照：`{ observation, liveTurnSnapshot }`；返回 `generation/lastSeq/eventCount/eventRevision/summary/surface`；不存在/非内核承载返回 404 |
| GET | `/v1/sessions/{id}/turn-outline?limit=N` | 全日志轮次轮廓：`{ turns, totalTurns, lastSeq, eventRevision, hasMore }`；`turns[]` 含 `turnIndex/turnId?/startSeq/endSeq/status/userPreview/assistantPreview`（排除注入/tool 内容，未结算轮无 assistant 预览） |
| GET | `/v1/sessions?section=<分区>` | 会话列表新增 `section` 过滤（可选；`all`/空不过滤；与 `moduleType/projectId/includeArchived/paginated` 同链路） |
| PATCH | `/v1/sessions/{id}/meta` | 支持 `expectedMetadataRevision`（非负整数）做元数据乐观并发校验；成功写入后 `metadataRevision` 自增；不匹配返回 409 `SESSION_METADATA_CONFLICT`（含 expected/current revision），不落盘 |
| GET | `/v1/sessions/{id}/projections` | 已注册会话投影元信息：`{ projections: [{ key, stateVersion }] }`；会话不存在 404 |
| GET | `/v1/sessions/{id}/projections/{key}` | 派生指定投影：`{ key, stateVersion, eventRevision, value }`；未知 key/会话不存在 404；按事件 revision 持久化缓存 |
| GET | `/v1/sessions/references/resolve?ids=a,b` | 解析跨会话引用目标（最多 20 个，按请求顺序）：`{ references: [{ sessionId, exists, label, title?, archived, moduleType? }] }` |
| GET | `/v1/sessions/references/context?ids=a,b&maxMessages=5&maxChars=20000&maxTokens=8000` | 构建跨会话引用只读上下文快照（脱敏、排除 system、消息/字符/token 预算裁剪）：`{ references[], text, truncated, tokenTruncated, estimatedTokens, byteLength, redactedCount }` |
| GET | `/v1/sessions/{id}/export?format=md|json&redact=1` | 只读导出会话转录：默认 Markdown + 脱敏；排除 system/thinking；响应 `Content-Type`、`Content-Disposition`、`X-Export-Redacted-Count`；不存在 404、非法 format 400 |
| GET | `/v1/sessions/search/events?q=&types=&kinds=&limit=&cursor=&moduleType=&includeArchived=` | 跨会话结构化事件搜索：默认排除归档会话（`includeArchived=true` 纳入）；响应 `{ hits[], total, nextCursor?, revision, staleCursor?, searchedSessions, filteredSessions, truncated, truncationReasons }`；cursor 绑定语料 revision，revision 变化时重置首页并返回 `staleCursor=true`；命中项额外带 `sessionId/sessionTitle?`；复用逐会话持久化索引快照 |
| GET | `/v1/sessions/{id}/events/search?q=&types=&kinds=&limit=&cursor=` | 全日志结构化事件搜索：`{ hits[], total, nextCursor?, eventRevision }`；`q` 必填、`limit` 1–100（默认 20）、`kinds` 支持 `message/tool`；每条命中含精确 `seq/type/time/snippet/score` |
| GET | `/v1/sessions/{id}/stats` | 全日志统计（不再 100k 截断）；在既有字段基础上返回 `turns/toolCalls/steps/llmRequests/llmWallMs/toolWallMs/firstTokenMs?/decodeMs?/lastSeq` |
| GET | `/v1/sessions/{id}/read-state` | `{ sessionId, lastReadSeq, lastReadAt?, lastSeq, hasUnread }` |
| POST | `/v1/sessions/{id}/read-state` | body `{ lastReadSeq? }`；缺省取当前 `lastSeq`；只允许 `0..lastSeq` 且单调前进，回退/非法返回 400 |
| POST | `/v1/sessions/{id}/archive` | 写 `archivedAt`；不删除事件/子会话；`GET /v1/sessions` 默认排除已归档，`?includeArchived=true` 返回全部 |
| POST | `/v1/sessions/{id}/unarchive` | 清除归档标记 |
| GET | `/v1/sessions/{id}/lineage` | `{ sessionId, parentSessionId?, seedLength?, ancestors[], children[] }` |
| POST | `/v1/sessions/{id}/steer` | 有活跃 loop 即时注入；无活跃 loop 时持久化 queued 事件并返回 `202 { queued: true, sessionId, inputId }`；支持 `idempotencyKey` |
| GET | `/v1/sessions/{id}/input-queue` | `{ items: queued[], eventRevision? }` |
| DELETE | `/v1/sessions/{id}/steer/{inputId}` | 取消 queued 输入（追加 canceled 事件）；已处理/已取消返回 409 |

---

---

## §3.35 前端已调用、正文未逐条登记的接口（2026-12-25 自动补录索引）

> 共 86 条（来自 `client/src/services/endpoints.ts` 与 `api-spec.md` 路径对拍；已剔除已删除的 `/v1/system/exec`）。方法/参数/响应以对应后端 handler 为准，后续新增接口仍须在正文登记。

| 领域 | 路径 | 前端 key |
| --- | --- | --- |
| auto-reply | `/v1/auto-reply/rules` | `autoReply.rules` |
| auto-reply | `/v1/auto-reply/rules/:p` | `autoReply.byId` |
| calendar | `/v1/calendar/events` | `calendar.events` |
| calendar | `/v1/calendar/events/:p` | `calendar.eventById` |
| calendar | `/v1/calendar/events/:p/status` | `calendar.eventStatus` |
| calendar | `/v1/calendar/events/batch-status` | `calendar.eventsBatchStatus` |
| calendar | `/v1/calendar/export/:p` | `calendar.exportEvent` |
| calendar | `/v1/calendar/merged` | `calendar.merged` |
| calendar | `/v1/calendar/overdue-check` | `calendar.overdueCheck` |
| calendar | `/v1/calendar/status` | `calendar.status` |
| chat | `/v1/chat/question-answer` | `chat.questionAnswer` |
| cost | `/v1/cost/daily-budget` | `cost.dailyBudget` |
| cost | `/v1/cost/daily-budget/kill-switch` | `cost.dailyBudgetKillSwitch` |
| cost | `/v1/cost/daily-budget/relief` | `cost.dailyBudgetRelief` |
| cost | `/v1/cost/daily-budget/reset` | `cost.dailyBudgetReset` |
| cost | `/v1/cost/daily-budget/suspend` | `cost.dailyBudgetSuspend` |
| cost | `/v1/cost/estimate-turn` | `cost.estimateTurn` |
| diagnostics | `/v1/diagnostics` | `diagnostics.base` |
| diagnostics | `/v1/diagnostics/export` | `diagnostics.exportZip` |
| doc | `/v1/doc/delete` | `doc.delete` |
| doc | `/v1/doc/download` | `doc.download` |
| doc | `/v1/doc/rename` | `doc.rename` |
| doc | `/v1/doc/status` | `doc.status` |
| doc | `/v1/doc/upload` | `doc.upload` |
| files | `/v1/files/list` | `files.list` |
| files | `/v1/files/read` | `files.read` |
| images | `/v1/images/static` | `images.staticPrefix` |
| infrastructure | `/v1/infrastructure/status` | `infrastructure.status` |
| kanban | `/v1/kanban` | `kanban.base` |
| kanban | `/v1/kanban/:id` | `kanban.byIdEncoded` |
| kanban | `/v1/kanban/:id/move` | `kanban.move` |
| llama | `/v1/llama/download` | `llama.download` |
| llama | `/v1/llama/force-kill` | `llama.forceKill` |
| llama | `/v1/llama/force-restart` | `llama.forceRestart` |
| llama | `/v1/llama/hardware` | `llama.hardware` |
| llama | `/v1/llama/logs` | `llama.logs` |
| llama | `/v1/llama/logs/stream` | `llama.logsStream` |
| llama | `/v1/llama/migrate` | `llama.migrate` |
| llama | `/v1/llama/migrate/cancel` | `llama.migrateCancel` |
| llama | `/v1/llama/models/:id` | `llama.modelByFilename` |
| llama | `/v1/llama/recommendations` | `llama.recommendations` |
| mail | `/v1/mail/:p` | `mail.byId` |
| mail | `/v1/mail/:p/read` | `mail.read` |
| mail | `/v1/mail/config` | `mail.config` |
| mail | `/v1/mail/inbox` | `mail.inbox` |
| mail | `/v1/mail/search` | `mail.search` |
| mail | `/v1/mail/send` | `mail.send` |
| mail | `/v1/mail/sent` | `mail.sent` |
| mail | `/v1/mail/status` | `mail.status` |
| monitor | `/v1/monitor/sessions` | `monitor.sessions` |
| monitor | `/v1/monitor/sessions/:p` | `monitor.sessionDetail` |
| notebooks | `/v1/notebooks` | `notebooks.base` |
| notebooks | `/v1/notebooks/:id` | `notebooks.byId` |
| notifications | `/v1/notifications` | `notifications.base` |
| notifications | `/v1/notifications/:p` | `notifications.byId` |
| notifications | `/v1/notifications/:p/dismiss` | `notifications.dismiss` |
| notifications | `/v1/notifications/:p/read` | `notifications.markRead` |
| notifications | `/v1/notifications/batch` | `notifications.batch` |
| notifications | `/v1/notifications/read-all` | `notifications.readAll` |
| notifications | `/v1/notifications/unread-count` | `notifications.unreadCount` |
| plans | `/v1/plans` | `plans.base` |
| plans | `/v1/plans/:id` | `plans.byIdEncoded` |
| plans | `/v1/plans/:id/abort` | `plans.abort` |
| plans | `/v1/plans/:id/dag` | `plans.dag` |
| plans | `/v1/plans/:id/execute` | `plans.execute` |
| projects | `/v1/projects` | `project.base` |
| projects | `/v1/projects/:p` | `project.byId` |
| research | `/v1/research/start` | `research.start` |
| research | `/v1/research/status?sessionId=:id` | `research.status` |
| research | `/v1/research/stop` | `research.stop` |
| sandbox | `/v1/sandbox/config` | `sandbox.config` |
| sandbox | `/v1/sandbox/status` | `sandbox.status` |
| semantic | `/v1/semantic/index` | `semantic.index` |
| semantic | `/v1/semantic/index/status` | `semantic.indexStatus` |
| semantic | `/v1/semantic/index/task` | `semantic.indexTask` |
| semantic | `/v1/semantic/search` | `semantic.search` |
| tasks | `/v1/tasks` | `tasks.base` |
| tasks | `/v1/tasks/:id` | `tasks.byId` |
| tasks | `/v1/tasks/:id/children` | `tasks.children` |
| tts | `/v1/tts/health` | `tts.health` |
| tts | `/v1/tts/providers` | `tts.providers` |
| tts | `/v1/tts/providers/:p/config` | `tts.providerConfig` |
| video | `/v1/video/tasks` | `video.tasks` |
| video | `/v1/video/tasks/:id` | `video.task` |
| wechat | `/v1/wechat/cli-status` | `wechat.cliStatus` |
| workspaces | `/v1/workspaces` | `workspace.base` |

## §3.36 后端已注册、正文未逐条登记的接口（2026-12-25 自动补录索引）

> 共 152 条（来自 `app/src/infrastructure/http/handlers/routes/` 与 `ModelManagementAPI.ts` 路径对拍）。方法/参数/响应以对应 handler 为准。

| 领域 | 路径 | 路由来源 |
| --- | --- | --- |
| agent-roles | `/v1/agent-roles` | `routes/auth-access-routes.ts:239` |
| agent-roles | `/v1/agent-roles/:p` | `routes/auth-access-routes.ts:243` |
| agents | `/v1/agents/catalog` | `routes/auth-access-routes.ts:264` |
| agents | `/v1/agents/control` | `routes/auth-access-routes.ts:294` |
| agents | `/v1/agents/loops` | `routes/auth-access-routes.ts:278` |
| agents | `/v1/agents/loops/shadow` | `routes/auth-access-routes.ts:287` |
| agents | `/v1/agents/pause` | `routes/auth-access-routes.ts:308` |
| agents | `/v1/agents/resume` | `routes/auth-access-routes.ts:313` |
| agents | `/v1/agents/runs` | `routes/auth-access-routes.ts:302` |
| agents | `/v1/agents/usage` | `routes/auth-access-routes.ts:270` |
| app | `/v1/app/info` | `routes/system-routes.ts:39` |
| audio | `/v1/audio/static` | `routes/tool-media-routes.ts:158` |
| auto-reply | `/v1/auto-reply/rules` | `routes/config-skills-routes.ts:361` |
| auto-reply | `/v1/auto-reply/rules/:p` | `routes/config-skills-routes.ts:369` |
| autonomy | `/v1/autonomy/status` | `routes/cockpit-routes.ts:28` |
| calendar | `/v1/calendar/events` | `routes/auth-access-routes.ts:552` |
| calendar | `/v1/calendar/events/:p/status` | `routes/auth-access-routes.ts:575` |
| calendar | `/v1/calendar/events/batch-status` | `routes/auth-access-routes.ts:563` |
| calendar | `/v1/calendar/export` | `routes/auth-access-routes.ts:582` |
| calendar | `/v1/calendar/merged` | `routes/auth-access-routes.ts:597` |
| calendar | `/v1/calendar/overdue-check` | `routes/auth-access-routes.ts:568` |
| calendar | `/v1/calendar/status` | `routes/auth-access-routes.ts:547` |
| chat | `/v1/chat/question-answer` | `routes/chat-session-routes.ts:168` |
| checkpoints | `/v1/checkpoints` | `routes/memory-files-routes.ts:96` |
| checkpoints | `/v1/checkpoints/:p` | `routes/memory-files-routes.ts:104` |
| checkpoints | `/v1/checkpoints/:p/rollback` | `routes/memory-files-routes.ts:113` |
| cost | `/v1/cost/daily-budget` | `routes/daily-budget-routes.ts:35` |
| cost | `/v1/cost/daily-budget/kill-switch` | `routes/daily-budget-routes.ts:52` |
| cost | `/v1/cost/daily-budget/relief` | `routes/daily-budget-routes.ts:57` |
| cost | `/v1/cost/daily-budget/reset` | `routes/daily-budget-routes.ts:48` |
| cost | `/v1/cost/daily-budget/suspend` | `routes/daily-budget-routes.ts:40` |
| cost | `/v1/cost/estimate-turn` | `routes/daily-budget-routes.ts:29` |
| diagnostics | `/v1/diagnostics` | `routes/system-routes.ts:71` |
| diagnostics | `/v1/diagnostics/export` | `routes/system-routes.ts:75` |
| diagnostics | `/v1/diagnostics/resource-governor` | `routes/monitor-command-routes.ts:243` |
| diagnostics | `/v1/diagnostics/startup-error` | `routes/monitor-command-routes.ts:238` |
| doc | `/v1/doc/capabilities` | `routes/auth-access-routes.ts:403` |
| doc | `/v1/doc/create` | `routes/auth-access-routes.ts:433` |
| doc | `/v1/doc/delete` | `routes/auth-access-routes.ts:443` |
| doc | `/v1/doc/download` | `routes/auth-access-routes.ts:453` |
| doc | `/v1/doc/graph` | `routes/auth-access-routes.ts:458` |
| doc | `/v1/doc/rename` | `routes/auth-access-routes.ts:438` |
| doc | `/v1/doc/status` | `routes/auth-access-routes.ts:398` |
| doc | `/v1/doc/undo` | `routes/auth-access-routes.ts:428` |
| doc | `/v1/doc/upload` | `routes/auth-access-routes.ts:448` |
| errors | `/v1/errors/report` | `routes/monitor-command-routes.ts:254` |
| files | `/v1/files/list` | `routes/memory-files-routes.ts:297` |
| files | `/v1/files/read` | `routes/memory-files-routes.ts:302` |
| flows | `/v1/flows` | `routes/plan-flow-routes.ts:117` |
| flows | `/v1/flows/:p` | `routes/plan-flow-routes.ts:131` |
| gateway | `/v1/gateway/outbound/stream` | `routes/cost-channel-routes.ts:87` |
| git | `/v1/git/status` | `routes/auth-access-routes.ts:107` |
| images | `/v1/images/static` | `routes/tool-media-routes.ts:102` |
| infrastructure | `/v1/infrastructure/status` | `routes/monitor-command-routes.ts:434` |
| kanban | `/v1/kanban` | `routes/plan-flow-routes.ts:246` |
| kanban | `/v1/kanban/:p` | `routes/plan-flow-routes.ts:254` |
| kanban | `/v1/kanban/:p/move` | `routes/plan-flow-routes.ts:262` |
| llama | `/v1/llama/download` | `routes/llama-routes.ts:97` |
| llama | `/v1/llama/force-kill` | `routes/llama-routes.ts:71` |
| llama | `/v1/llama/force-restart` | `routes/llama-routes.ts:75` |
| llama | `/v1/llama/hardware` | `routes/llama-routes.ts:89` |
| llama | `/v1/llama/logs` | `routes/llama-routes.ts:79` |
| llama | `/v1/llama/logs/stream` | `routes/llama-routes.ts:83` |
| llama | `/v1/llama/migrate` | `routes/llama-routes.ts:103` |
| llama | `/v1/llama/migrate/cancel` | `routes/llama-routes.ts:107` |
| llama | `/v1/llama/models/:p` | `routes/llama-routes.ts:113` |
| llama | `/v1/llama/recommendations` | `routes/llama-routes.ts:93` |
| mail | `/v1/mail` | `routes/auth-access-routes.ts:515` |
| mail | `/v1/mail/config` | `routes/auth-access-routes.ts:478` |
| mail | `/v1/mail/inbox` | `routes/auth-access-routes.ts:498` |
| mail | `/v1/mail/refresh` | `routes/auth-access-routes.ts:531` |
| mail | `/v1/mail/search` | `routes/auth-access-routes.ts:503` |
| mail | `/v1/mail/send` | `routes/auth-access-routes.ts:493` |
| mail | `/v1/mail/sent` | `routes/auth-access-routes.ts:508` |
| mail | `/v1/mail/status` | `routes/auth-access-routes.ts:473` |
| mcp | `/v1/mcp/oauth/callback` | `routes/marketplace-mcp-routes.ts:274` |
| media | `/v1/media/subtitle` | `routes/auth-access-routes.ts:358` |
| media | `/v1/media/subtitle/:p/download` | `routes/auth-access-routes.ts:364` |
| media | `/v1/media/templates` | `routes/tool-media-routes.ts:169` |
| metrics | `/v1/metrics/path-guard` | `routes/monitor-command-routes.ts:229` |
| metrics | `/v1/metrics/path-guard/reset` | `routes/monitor-command-routes.ts:233` |
| monitor | `/v1/monitor/otel/metrics` | `routes/monitor-command-routes.ts:425` |
| monitor | `/v1/monitor/sessions` | `routes/monitor-command-routes.ts:291` |
| monitor | `/v1/monitor/sessions/:p` | `routes/monitor-command-routes.ts:295` |
| monitor | `/v1/monitor/sessions/summary` | `routes/monitor-command-routes.ts:305` |
| monitoring | `/v1/monitoring/errors` | `routes/monitor-command-routes.ts:259` |
| notebooks | `/v1/notebooks` | `routes/notebook-routes.ts:20` |
| notebooks | `/v1/notebooks/:p` | `routes/notebook-routes.ts:32` |
| notebooks | `/v1/notebooks/open-md` | `routes/notebook-routes.ts:28` |
| notifications | `/v1/notifications` | `routes/monitor-command-routes.ts:378` |
| notifications | `/v1/notifications/:p:p` | `routes/monitor-command-routes.ts:387` |
| notifications | `/v1/notifications/batch` | `routes/monitor-command-routes.ts:374` |
| notifications | `/v1/notifications/read-all` | `routes/monitor-command-routes.ts:370` |
| notifications | `/v1/notifications/search` | `routes/monitor-command-routes.ts:366` |
| notifications | `/v1/notifications/unread-count` | `routes/monitor-command-routes.ts:362` |
| oauth | `/v1/oauth/providers` | `routes/auth-access-routes.ts:154` |
| oauth | `/v1/oauth/providers/:p` | `routes/auth-access-routes.ts:159` |
| plans | `/v1/plans` | `routes/plan-flow-routes.ts:81` |
| plans | `/v1/plans/:p` | `routes/plan-flow-routes.ts:97` |
| plans | `/v1/plans/:p/abort` | `routes/plan-flow-routes.ts:109` |
| plans | `/v1/plans/:p/dag` | `routes/plan-flow-routes.ts:89` |
| plans | `/v1/plans/:p/execute` | `routes/plan-flow-routes.ts:101` |
| projects | `/v1/projects` | `routes/project-routes.ts:186` |
| projects | `/v1/projects/:p` | `routes/project-routes.ts:324` |
| projects | `/v1/projects/:p/artifacts` | `routes/project-routes.ts:288` |
| projects | `/v1/projects/:p/artifacts/:p` | `routes/project-routes.ts:302` |
| projects | `/v1/projects/:p/autonomy` | `routes/project-routes.ts:215` |
| projects | `/v1/projects/:p/context` | `routes/project-routes.ts:235` |
| projects | `/v1/projects/:p/engine-hook` | `routes/project-routes.ts:247` |
| projects | `/v1/projects/:p/files` | `routes/project-routes.ts:265` |
| projects | `/v1/projects/:p/files/:p` | `routes/project-routes.ts:277` |
| projects | `/v1/projects/:p/history` | `routes/project-routes.ts:253` |
| projects | `/v1/projects/:p/relocate` | `routes/project-routes.ts:207` |
| projects | `/v1/projects/:p/summaries` | `routes/project-routes.ts:259` |
| projects | `/v1/projects/migrate` | `routes/project-routes.ts:196` |
| projects | `/v1/projects/migrate-files` | `routes/project-routes.ts:200` |
| research | `/v1/research/start` | `routes/plan-flow-routes.ts:155` |
| research | `/v1/research/status` | `routes/plan-flow-routes.ts:165` |
| research | `/v1/research/stop` | `routes/plan-flow-routes.ts:160` |
| sandbox | `/v1/sandbox/config` | `routes/config-skills-routes.ts:326` |
| sandbox | `/v1/sandbox/integrity` | `routes/config-skills-routes.ts:339` |
| sandbox | `/v1/sandbox/integrity/repair` | `routes/config-skills-routes.ts:343` |
| sandbox | `/v1/sandbox/status` | `routes/config-skills-routes.ts:334` |
| security | `/v1/security/audit-logs` | `routes/monitor-command-routes.ts:460` |
| security | `/v1/security/dashboard` | `routes/monitor-command-routes.ts:456` |
| semantic | `/v1/semantic/index` | `routes/memory-files-routes.ts:261` |
| semantic | `/v1/semantic/index/status` | `routes/memory-files-routes.ts:273` |
| semantic | `/v1/semantic/index/task` | `routes/memory-files-routes.ts:265` |
| semantic | `/v1/semantic/search` | `routes/memory-files-routes.ts:269` |
| soul | `/v1/soul` | `app/src/ai/ModelManagementAPI.ts:373` |
| task-registry | `/v1/task-registry/tasks` | `routes/task-agent-routes.ts:118` |
| task-registry | `/v1/task-registry/tasks/:p` | `routes/task-agent-routes.ts:133` |
| task-registry | `/v1/task-registry/tasks/:p/cancel` | `routes/task-agent-routes.ts:124` |
| tasks | `/v1/tasks` | `routes/workspace-routes.ts:157` |
| tasks | `/v1/tasks/:p` | `routes/workspace-routes.ts:152` |
| tasks | `/v1/tasks/:p/children` | `routes/workspace-routes.ts:147` |
| tts | `/v1/tts/health` | `routes/task-agent-routes.ts:407` |
| tts | `/v1/tts/personas` | `routes/task-agent-routes.ts:354` |
| tts | `/v1/tts/personas/:p` | `routes/task-agent-routes.ts:373` |
| tts | `/v1/tts/personas/:p/bind` | `routes/task-agent-routes.ts:422` |
| tts | `/v1/tts/personas/:p/default` | `routes/task-agent-routes.ts:413` |
| tts | `/v1/tts/personas/bindings` | `routes/task-agent-routes.ts:368` |
| tts | `/v1/tts/personas/default` | `routes/task-agent-routes.ts:364` |
| tts | `/v1/tts/providers` | `routes/task-agent-routes.ts:337` |
| tts | `/v1/tts/providers/:p/config` | `routes/task-agent-routes.ts:343` |
| tts | `/v1/tts/stop` | `routes/task-agent-routes.ts:403` |
| tts | `/v1/tts/synthesize` | `routes/task-agent-routes.ts:399` |
| user | `/v1/user` | `app/src/ai/ModelManagementAPI.ts:375` |
| video | `/v1/video/tasks` | `routes/tool-media-routes.ts:175` |
| videos | `/v1/videos/static` | `routes/tool-media-routes.ts:139` |
| wechat | `/v1/wechat/cli-status` | `routes/channel-surface-routes.ts:54` |
| workspaces | `/v1/workspaces` | `routes/workspace-routes.ts:73` |

---

## §3.37 `/v1/app/info` 应用信息（2026-12-25 补充）

| 方法 | 路径 | 响应 | 说明 |
|---|---|---|---|
| GET | `/v1/app/info` | `{ version, dataDir, pyappHome, modules: { enabled: string[], disabled: string[] } }` | `version` 来自 `app/package.json`；`modules` 为 `ModuleRegistry.getModuleEnablementSnapshot()` 的启停快照（与 `startup.yaml` 的 `modules.enabled/disabled` 解析同源；未配置 ⇒ 全部启用）。前端 `useInitApp` 在启动阶段读取 `modules.disabled` 并同步隐藏对应导航模块。 |

---

## §7 版本历史

| 版本 | 日期 | 变更 |
|------|------|------|
| 2.13.1 | 2026-12-25 | §3.37 明确 `/v1/app/info` 新增 `modules.enabled/disabled` 启停快照字段（前端启动同步隐藏被禁用模块导航） |
| 2.13.0 | 2026-12-25 | 补录 §3.35 前端在用未展开接口索引（86 条）与 §3.36 后端已注册未展开接口索引（152 条）；正文缺口状态如实标注 |
| 2.12.0 | 2026-12-25 | 新增 §3.34 会话系统升级接口（observation / turn-outline / events/search / 全日志 stats / read-state / archive / lineage / 持久化输入队列）|
| 2.12.0 | 2026-12-25 | 发版前止血订正：默认端口 7890→18990；旧 `/v1/balances`、`/v1/balance` 由“假 301”改为已移除（404）；修正 agent logs/channels apply/skills export|import|clone 的 ❌ 误标；Tauri 命令表改为实际 35 个并补记缺失命令；agent 任务 execute/history/update/delete 路由已补齐并同步 §4；`/v1/system/exec` 与 clipboardService 已移除 |
| 2.11.0 | 2026-10-08 | 新增 §3.33 **VFS 挂载管理**（`GET`/`PUT /v1/vfs/mounts`，用户可配置挂载面）+ §4 新增 `vfsService` 映射 —— 承接 Spec `ai-vfs-user-mountable.md` §8（前端管理面） |
| 2.10.0 | 2026-10-07 | §3.29.1 补 **`POST /v1/patterns/export`**（静态目录快照导出 ⇒ `~/.pyapp/data/reports/pattern_catalog.json`，返回 `{path, entryCount}`）；`GET /v1/patterns` 响应增 **`reachable` / `unreachableReason?` / `featureGate?`**（触发可达性，与 `status` 正交）+ 新增 session 事件 **`pattern/decision`**（模式决策轨迹，log-only） |
| 2.9.0 | 2026-10-07 | §3.8.2 **A2A v1.0 标准绑定（T4 批次 A–D）**：新增 **`POST /v1/a2a/rpc`**（JSON-RPC 2.0 单入口：11 操作 + v0.3 别名 + 能力门控 `-32003`/`-32004` + `A2A-Version` 校验 `-32009` + **SSE 流式** `SendStreamingMessage`/`SubscribeToTask`）；卡片改为 **v1.0 形状**（`supportedInterfaces[]` 承载端点/绑定/版本，**移除顶层 `url`/`protocolVersion`**）、`capabilities.streaming` 翻 **`true`** |
| 2.8.0 | 2026-10-07 | §3.8.2 新增 **`GET /v1/a2a/health`**（R11-3 D2 独立就绪探针：`{ status, delegatorReady }`，判据与委派 `503` **同源**）+ 卡片 `capabilities` 补 **`stateTransitionHistory: false`**（R11-3 D1，如实）+ 卡片**不再声明** `supportedInterfaces`（R11-3 D3 裁定：未实现标准绑定 ⇒ 不虚报 `protocolBinding: 'JSONRPC'`）；同批订正 §3.8.2 标题/表格中**过时路径** `agent.json` → `agent-card.json` |
  > ⚠️ **2.8.0 的"不声明 `supportedInterfaces`"已被 2.9.0 取代**（T4 批次 B/C 实现后**如实恢复**）—— 保留本行以存史。
| 2.7.0 | 2026-10-07 | §3.29.1 新增 **`GET /v1/patterns`**（编排模式只读目录：注册表 + 装配状态）；§3.8.2 鉴权改为 **多钥**（`A2A_API_KEY` → **`A2A_API_KEYS`**，清单 + 每钥可选 `@<ISO-8601>` 过期；**无有效钥 ⇒ 401** 不变）+ 标注**常量时间比较** |
| 2.6.0 | 2026-09-29 | §3.8.2 新增 **A2A 鉴权**（`A2A_API_KEY`，**fail-closed**：未配置 ⇒ 401）—— 与 `A2A_ENABLED` 构成**双闸**；发现/委派端点均返回 **401** |
| 2.5.0 | 2026-09-29 | §3.8.2 新增 **A2A 委派**（`POST /v1/a2a/tasks` / `GET /v1/a2a/tasks/{id}`）—— 有界等待（`A2A_DELEGATE_MAX_WAIT_MS`）+ Task 状态机；委派后端 = **CoreAPI 对话轮**（方案①） |
| 2.4.0 | 2026-09-29 | 新增 §3.8.2 **A2A 对外发现**（`GET /.well-known/agent.json`，**默认关闭**）—— 承接 `agent/a2a/agentCard.ts` 的 `buildAgentCard`；边界裁定 **ACP 对内 / A2A 对外**（P3-1 / F2 / G2） |
| 2.3.1 | 2026-09-22 | §3.8.1 补充 `goal.noProgressStreak` 字段与服务端状态迁移口径（含**停止条件**：连续 `blocked` ×3 ⇒ `failed`） |
| 2.3.0 | 2026-09-22 | 新增 §3.8.1 长程任务目标 API（`POST /v1/goals` / `GET /v1/goals`）—— 承接 `TaskGoalStore`（M-6），为"批次收口落状态 + 任务级预算触顶"提供创建入口 |
| 2.2.0 | 2026-07-26 | 新增 §3.15 Inbox API（4 个端点） + §3.16 Usage API；§4 新增 inboxService 映射 |
| 2.0.0 | 2026-06-03 | 全量扫描：新增 11 个 HTTP 路由缺口标记（Agent 5个 + Channel 2个 + Skills 4个）；新增 §5.3 预留接口清单（10个模块）；新增 §5.4 非标准调用标记（4处）；完善 25 个 IPC 缺口计数；所有状态标记 ✅/❌ |
| 1.0.0 | 2026-06-03 | 初始版本 |
