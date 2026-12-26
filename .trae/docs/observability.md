# OTel Span 属性契约

> 版本 1.0 ｜ 创建 2026-12-09 ｜ 状态：已生效（P2-1）
> 事实源：`packages/infra/src/monitoring/otel/OTelTracing.ts` + 各 span 创建点
> 关联：`.trae/specs/otel-genai-semconv-alignment.md`（`gen_ai.*` 对齐）、`.trae/rules/execution-contract.md`（INV-EC-O1/O2）、`code-deletion.md`

---

## 1. 目标

- 同一语义只用一个前缀，禁止同名不同义；
- 每个 span 家族声明**必填属性**，缺失视为观测缺陷；
- 终态（取消 / 断开 / 熔断 / 等待审批）用**显式属性**表达，不靠 OK/ERROR 二元状态猜测；
- 不采集用户内容与敏感路径（内容类属性默认 opt-in 且当前不实现）。

---

## 2. 允许的命名空间

| 前缀 | 归属 | 说明 |
|---|---|---|
| `gen_ai.*` | OTel GenAI 语义约定 | 仅 LLM 请求 span；字段名逐字取自 semconv，禁止臆造 |
| `liri.*` | 应用业务属性 | 非 semconv 的 LLM 相关属性（`liri.llm_request.context` / `liri.speed` / `liri.query_source` / `liri.ttft_ms`） |
| `llm.*` | 模型调用 | `llm.provider` / `llm.model` / `llm.attempts` / `llm.chunk_count` / `llm.canceled` / `llm.circuit_breaker` / `llm.embedding_*` / `llm.input_count` |
| `chat.*` | 会话/回合 | `chat.termination_reason` 等终态原因 |
| `delivery.*` | 出站投递 | `delivery.platform` / `delivery.chatId` / `delivery.threadId` / `delivery.format` / `delivery.actualFormat` / `delivery.success` / `delivery.durationMs` / `delivery.fallbackSteps` / `delivery.content_length` / `delivery.tenant` / `delivery.channelCount` / `delivery.totalSuccess` / `delivery.totalFailed` |
| `channel.*` | 通道/路由 | `channel.name` / `channel.platform` / `channel.trace_id` |
| `message.*` | 入站消息 | `message.id` / `message.content_length` |
| `gateway.*` | 网关 span 事件 | `gateway.inbound` / `gateway.outbound` / `gateway.agent.phase` / `gateway.tool.phase` |
| `tool.*` | 工具调用 | `tool.name` / `tool.success` / `tool.duration_ms` |
| `memory.*` | 记忆/上下文 | 记忆累积与压缩相关 |
| `dream.*` | 做梦周期 | `dream.stage` / `dream.cycle` |
| `image.*` | 图像生成/分析 | `image.generate` / `image.analyze` / `image.generate.provider` |
| `knowledge.*` | 知识库 | `knowledge.rerank` / `knowledge.router.*` / `knowledge.graph.extract` 等 |
| `permission.*` | 权限判定 | `permission.check` / `permission.classify` / `permission.hook.execute` |
| `inbox.*` | 审批/收件箱 | `inbox.submit` / `inbox.reply` / `inbox.id` |
| `model.*` | 模型注册表 | `model.list` / `model.registry.loadPricing` |
| `task.*` / `queue.*` / `plan.*` / `pdca.*` | 任务编排 | 任务注册、持久队列、计划与 PDCA |
| `http.*` / `sse.*` / `subAgent.*` | 传输/子代理 | HTTP、SSE 事件、子代理执行 |

新增前缀必须先在本表登记；未登记的前缀视为契约违规。

---

## 3. 必填属性（按 span 家族）

| span 名 | 创建时必填 | 结束时补充 |
|---|---|---|
| `chat <model>`（SessionTracing LLM 请求） | `gen_ai.operation.name`、`gen_ai.request.model`、`liri.llm_request.context`、`liri.speed` | `gen_ai.usage.input_tokens`、`gen_ai.usage.output_tokens`、`liri.ttft_ms`（有真 TTFT 时） |
| `llm.chat_stream` | `llm.provider` | 成功：`llm.attempts`、`llm.chunk_count`；取消：`llm.canceled=true`；熔断：`llm.circuit_breaker` |
| `llm.chat` | `llm.provider` | 成功：`llm.attempts`；熔断：`llm.circuit_breaker` |
| `llm.embedding` | `llm.provider`、`llm.model`、`llm.input_count` | 成功：`llm.embedding_count`（批量）或 `llm.embedding_dimensions`（单条） |
| `delivery.send` | `delivery.platform`、`delivery.format`、`delivery.chatId` 或 `delivery.threadId` | `delivery.actualFormat`、`delivery.success`、`delivery.durationMs`、`delivery.fallbackSteps`（JSON 字符串） |
| `delivery.broadcast` | `delivery.format` | `delivery.channelCount`、`delivery.totalSuccess`、`delivery.totalFailed` |
| `task.cron.run` | `task.id`、`task.target`、`task.scheduled_at` | `task.success`、`task.duration_ms` |
| `task.cron.delivery` | `task.id`、`task.target`、`task.deliver` | `task.success`、`task.duration_ms` |
| `task.cron.tick` | — | `task.due_count`、`task.launched_count`、`task.tick_deferred_count` |
| `task.cron.catchup` | — | `task.catchup_count`、`task.catchup_missed_count`、`task.catchup_skipped_count` |
| `channel.routeMessage` | `channel.name`、`message.id` | `channel.trace_id` |
| `gateway.inbound` | `channel.name`、`message.id`、`message.content_length` | 由 `endInboundTrace` 收尾 |
| `gateway.outbound` | `channel.name`、`output.content_length` | — |

> 已落地但未列入上表的历史 span 不强制回溯补齐；**新增/修改** span 时必须对齐本表。

---

## 4. 终态属性（替代「从 OK/ERROR 猜」）

| 终态 | 属性 | 落点 |
|---|---|---|
| 消费者中途取消（流式生成器被 `.return()`） | `llm.canceled = true`（span status 仍 OK，避免把主动取消记成故障） | `BaseAIProvider.wrapChatStreamMeasure` 的 `finally` |
| 余额/配额熔断 | `llm.circuit_breaker = 'balance'`（剩余等待时间已在错误文案中） | `BaseAIProvider.wrapChatStreamMeasure` / `measureChat` 的 catch |
| 等待用户审批 | `chat.termination_reason = 'awaiting_approval'` | `chat-handlers` 流式收尾（透传 `chunk.terminationReason`） |
| 客户端断开 | `chat.termination_reason = 'client_disconnected'` | `chat-handlers` 的断开出口（另保留 `sse.client.disconnected` 事件） |
| 正常完成 | `chat.termination_reason = <terminationReason>`（若上游提供） | `chat-handlers` 完成出口 |

约束：
- 属性值必须是 `string | number | boolean`；数组/对象一律序列化为 JSON 字符串（如 `delivery.fallbackSteps`）；
- 终态属性与 span status **并存**：status 表达成败，属性表达**原因**；
- 禁止把用户内容、文件路径、密钥写入属性（`gen_ai.input.messages` 等内容类属性默认不采）。

---

## 5. 导出与缓存边界（P2-1 验证）

| 项 | 结论 | 证据 |
|---|---|---|
| 文件导出器是否会缓存未结束 span | **不会**。`FileSpanExporter` 无内部缓冲，`export()` 对传入 span 逐条 `appendFileSync`（JSONL） | `packages/infra/src/monitoring/instrumentation.ts#FileSpanExporter` |
| 未结束 span 是否会被导出 | **不会**。`BatchSpanProcessor` 只接收**已结束**的 `ReadableSpan` | 同上，`spanProcessors` 构造 |
| 未结束 span 的驻留是否无界 | **有界**。`OTelTracing.activeSpans` 受 `OTEL_MAX_ACTIVE_SPANS`（默认 5000）限制，超限不再登记；另有 30min 存活审计（P0-2） | `OTelTracing.ts#startSpan` / `auditStaleSpans` |
| 采样 | 由 `TraceIdRatioBasedSampler`（`Liri_OTEL_SAMPLING_RATE`，默认 1.0）控制 | `instrumentation.ts` |

---

## 6. 相关规则

| 规则 | 关系 |
|---|---|
| `.trae/specs/otel-genai-semconv-alignment.md` | `gen_ai.*` 字段与 span 命名的上游真源 |
| `execution-contract.md` INV-EC-O1/O2 | 「模型可见即已落盘」「失败如实归因」在 span 属性面的体现 |
| `code-deletion.md` CD07 | span 创建点所在关键域不得以「零静态引用」删除 |
