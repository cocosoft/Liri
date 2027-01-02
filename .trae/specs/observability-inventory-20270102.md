# Observability Inventory（OBS-0 首轮，2027-01-02）

- 状态：OBS-0 清单 + OBS-1 部分阈值同源 + OBS-2/5 文件级登记与门禁（OBS-1 剩余资源阈值、OBS-2 运行时逐指标校验、OBS-3 文件型/本地计数收口仍待续）
- owner：core-skeleton-governance；复审：2027-06-30
- 依据：`.trae/specs/core-skeleton-hardening-remaining-20270101.md` §2（可观测性）
- 口径：生产源码 `app/src`、`client/src`、`packages/*/src`；只读静态扫描，不测量运行态数值。首轮以 `getMetrics(`、`getMetricsService`、指标/监控类、`metrics.json`/`metrics.jsonl`、健康路由与阈值常量为入口。

## 1. 扫描规模

| 入口 | 命中 |
|---|---|
| `getMetrics(` | 37 行 / 19 文件（含领域对象、本地计数、HTTP facade） |
| `getMetricsService` | 16 文件 |
| 文件型指标 | 2 处：DreamMetrics（`data/dream/metrics.json`，原子写）；KnowledgeMonitor（`data/knowledge/metrics.jsonl`，30 天轮转 `.1`） |
| 系统健康聚合 | `GET /v1/health/report`（`analytics-handlers.ts`） |
| 组件健康视图 | channels / a2a / projects / files / permissions 等域内 health 端点 |

## 2. 统一监控基础设施与消费方

- 基础设施：`packages/infra/src/monitoring/metrics/MetricsService.ts`（`getMetricsService`）、`metrics/SessionStabilityMetrics.ts`、`performance/PerformanceAnalyzer.ts`、`otel/MetricsBridge.ts`、`index.ts`。
- 消费方（16 个 `getMetricsService` 文件）：
  - app：`bootstrap/AppCoreOTelHelper.ts`、`infrastructure/http/handlers/channelMobileHealthHandlers.ts`、`tools/monitoring/ToolMetrics.ts`。
  - channels：`ChannelMetrics.ts`、`DeliveryAlertEvaluator.ts`、`InboundAlertEvaluator.ts`。
  - docs/infra：`packages/docs/src/docs/ApiDocs.ts`；`monitoring/index.ts`、`archival/DataArchivalStrategy.ts`、`metrics/MetricsService.ts`、`metrics/SessionStabilityMetrics.ts`、`performance/PerformanceAnalyzer.ts`。
  - voice/workflow：`sttRegistry.ts`、`VoiceServiceBridge.ts`、`VoiceSession.ts`、`WorkflowTelemetry.ts`。
- 分类：基础设施/领域导出中的「可接入统一 registry」候选；当前仍由领域自行实例化/读取，属 OBS-2 收口范围。

## 3. 领域内部导出与本地计数

| 领域 / owner | 源 | 现状 | 分类 | 建议 |
|---|---|---|---|---|
| tools / monitoring | `app/src/tools/monitoring/ToolMetrics.ts`、`ToolMonitor.ts` | 工具调用指标；`ToolMetrics` 消费 `getMetricsService` | 领域内部导出（可接 registry） | OBS-2 注册并统一快照 |
| channels | `packages/channels/src/channels/monitoring/ChannelMetrics.ts`、`ChannelHealthMonitor.ts`、`ChannelRealtimeMonitor.ts`、`DeliveryAlertEvaluator.ts`、`InboundAlertEvaluator.ts` | 通道健康/投递/入站告警；三个 evaluator 已读 `getMetricsService` | 领域内部导出（部分已接入） | 剩余本地计数与统一 registry 对齐；保留通道健康视图 |
| tasks / goal | `app/src/tasks/db/GoalMetricsService.ts`、`LongRunningTaskOrchestrator.ts`、`PlanDrivenLoop.ts`、`lroBase.ts`、`AdaptationEvolutionService.ts` | `getMetrics()` 返回 `PdcaMetrics`/任务指标，经 `pdca-handlers.ts` 对外 | 领域内部导出 | 对外字段映射到统一快照，避免每个 GET 自算 |
| session | `packages/infra/src/monitoring/metrics/SessionStabilityMetrics.ts` | 会话稳定性指标 | 统一基础设施消费方 | OBS-2 注册/快照 |
| monitoring | `packages/infra/src/monitoring/performance/PerformanceAnalyzer.ts`、`PerformanceMonitorService.ts`、`PerformanceMonitorService` 相关 `getAllMetrics`（analytics-handlers） | 多处性能分析实现并存（DC-0 已记录 `PerformanceAnalyzer` 同名重复） | 领域内部导出（存在重复实现） | OBS-2/DC-1 合并或明确主实现 |
| ai / performance | `app/src/ai/utils/LLMPerformanceMonitor.ts` | 本地 `getMetrics(timeWindow)` 时间窗统计 | 领域内部导出 | 注册为 LLM 指标或明确非对外事实 |
| chat | `app/src/chat/ecosystem/ChatEcosystem.ts`、`chat/services/PathGuardService.ts` | `EcosystemMetrics`；PathGuardService 模块级 `getMetrics()` 缓存命中/未命中计数 | 本地计数 | OBS-3 标记非对外事实或迁移 registry |
| workflow | `packages/workflow/src/workflow/WorkflowTelemetry.ts` | 工作流遥测，消费 `getMetricsService` | 领域内部导出 | OBS-2 快照 |
| voice | `packages/service/src/services/voice/services/sttRegistry.ts`、`voice/VoiceServiceBridge.ts`、`voice/VoiceSession.ts` | 语音 STT/会话指标，消费 `getMetricsService` | 领域内部导出 | OBS-2 快照 |
| context-engine | `packages/context-engine/src/context-engine/compaction/CompactionMetrics.ts` | `CompactionMetricsTracker`（包内私有） | 领域内部计数 | 明确是否需对外；不对外则登记本地指标 |
| cache | `packages/infra/src/cache/CacheMonitor.ts`、`cache/monitor/EnhancedCacheMonitor.ts` | 缓存命中/容量监控 | 领域内部导出 | OBS-4 归因输入 |
| cost / analytics | `packages/infra/src/cost/CostMetricsBridge.ts`、`analytics/DashboardMetrics.ts`、`analytics/DatadogMetricsClient.ts` | 成本/仪表盘/外部上报适配 | 领域内部导出 / 外部 sink | 保留适配层但统一来源与字段命名 |
| runtime monitor | `app/src/monitor.ts`、`MonitoringService`、`app/src/healthcheck.ts`、`daemonHealthProbe.ts` | 系统内存/运行状态与 daemon 健康 | 统一健康聚合输入 | OBS-1 单一源；与 `/v1/health/report` 同口径 |

## 4. 文件型指标（OBS-3 重点）

| 源 | 存储 / 保留 | 对外暴露 | 缺口 |
|---|---|---|---|
| `packages/dream/src/dream/DreamMetrics.ts` | `resolveDataSubDir('dream')/metrics.json`，`writeFileAtomic` 持久化；进程内 `metricsUpdateQueue` 串行更新 | `readMetrics()` → `CoreAPI.readDreamMetrics()` → `auth-access-routes.ts` 的读取路径 | 为独立 JSON 事实源；未在 ST-0/ST-1 清单中确认保留/轮转策略；需 OBS-3 判定是否迁 registry 或标记非对外 |
| `packages/knowledge/src/knowledge/KnowledgeMonitor.ts` | `resolveDataSubDir('')/knowledge/metrics.jsonl`；`defaults.ts` 注释声明 30 天保留、轮转 `.1` | 领域内部读取 | 文件型事实源；仅注释/实现保留策略，需 OBS-3 明确是否对外及与 registry 关系 |

## 5. 系统健康、组件健康与阈值源

- **系统健康聚合**：`GET /v1/health/report`（`analytics-handlers.ts`）读取：
  - `MonitoringService.getSystemStatus()`（运行时长、内存、事件循环等）与 `getAlertThresholds().memoryUsage`；
  - `kernelMetrics.snapshot()` + `evaluateKernelHealth`（`session-kernel`）；
  - 事件日志 `getOversizedLineStats()`（超长行计数）；
  - 前端内存归因 `getClientMemorySample()`；
  - 健康状态由 components 汇总，内存告警用 RSS 与阈值比较。
- **daemon/进程健康**：`app/src/healthcheck.ts`、`app/src/entrypoints/daemonHealthProbe.ts`、`/health` 端点（运行态健康与 buildCommit 验证用）。
- **组件健康视图**：`/v1/channels/health`、`/v1/channels/metrics`、`/v1/a2a/health`、`/v1/projects/health`、`/v1/files/health`、`/v1/permissions/rules/health`。这些是域内组件视图，不应各自演化成第二套系统健康事实源；建议统一登记为领域视图，聚合值可被 `/v1/health/report` 引用。
- **阈值现状**：
  - `packages/infra/src/runtimeHost/defaults.ts` 的 `RUNTIME_MEMORY_WARN_THRESHOLDS_MB` 首档派生自 `common/memoryPressure.ts` 的 `MEMORY_RSS_WARNING_MB`（已收敛，1500MB 保持）；
  - `RUNTIME_HEALTH_LAG_WARN_MS` 被 `RuntimeHealthProbe` 与 `infrastructure-diagnostics.ts` 的 `classifyEventLoopLag` 共用（已收敛，2000ms 边界保持）；
  - 告警去重冷却窗口统一为 `RUNTIME_ALERT_COOLDOWN_MS`（60s）：`MonitoringService` 的内存/CPU 告警与 `RuntimeHealthProbe` 的事件循环告警共用；`RUNTIME_HEALTH_LAG_WARN_COOLDOWN_MS` 保留为同源别名；
  - 其余资源/健康阈值（堆、磁盘、连接数、队列等）尚未逐一收敛到单源（OBS-1 待续）；
  - `/v1/health/report` 与 `MonitoringService` 已共用 `memoryUsage` 阈值；UI 端阈值展示仍需 OBS-1 验证。

## 6. 分类汇总（无未分类对外源）

| 分类 | 代表源 | 处置 |
|---|---|---|
| 统一 registry / 可接入 | MetricsService、ToolMetrics、ChannelMetrics、SessionStabilityMetrics、WorkflowTelemetry、voice telemetry、GoalMetricsService、PerformanceAnalyzer 等 | OBS-2：注册 + 统一快照 + 新指标注册门禁 |
| 领域内部导出 | Tool/Channel/Task/Session/Voice/Workflow/Cache/Cost/LLM 指标；组件 health 视图 | 登记 owner；对外字段统一命名并引用 registry；视图不复制系统健康逻辑 |
| 文件型指标 | DreamMetrics（metrics.json）、KnowledgeMonitor（metrics.jsonl） | OBS-3：迁 registry 或标记非对外；补齐 retention/owner |
| 本地计数 | PathGuardService.getMetrics、ChatEcosystem 本地统计、CompactionMetricsTracker 等 | OBS-3：先明确非对外事实，需要对外则注册 |
| 重复/待合并 | `PerformanceAnalyzer`、缓存 monitor 多实现等（见 DC-0） | DC-1/OBS-2 合并或选主实现 |

## 7. 缺口与下一步

1. **OBS-1**：盘点并收敛堆、磁盘、连接数、队列、事件循环等全部健康阈值到单一常量/配置源；验证 `/v1/health/report`、probe、告警、UI 读同一口径；补漂移回归测试。
2. **OBS-2**：为新指标建立注册门禁；把 §3 领域指标接入统一 registry，对外 API 改读统一快照。
3. **OBS-3**：DreamMetrics/KnowledgeMonitor 文件型源二选一（迁 registry 或明确非对外）；DreamMetrics retention 进 ST-0/ST-1 清单；清理本地计数对外暴露。
4. **OBS-4**：登记缓存/投影/store 的内存归因 provider，health report 组件可定位；补压力收缩前后读数测试。
5. **OBS-5**：新增未注册对外指标/阈值/健康源应门禁失败；health/metrics 一致性测试。

### 扫描局限

- 首轮为静态文本扫描，可能遗漏经动态字符串、依赖注入或跨包 re-export 间接使用的指标；未读取运行态 `/v1/health/report` 实际数值。
- `getMetrics(` 37 行中包含接口声明、facade 与本地函数，不等于 37 个独立对外指标。
- 本轮只记录清单与缺口，未修改运行时行为，未删除或迁移任何指标源。

## 8. OBS-1/2/5 本轮进展（2027-01-02）

- `packages/infra/src/runtimeHost/defaults.ts`：新增监控采样/健康检查间隔、CPU 启动宽限期、CPU/响应时间/错误率/堆内存告警阈值常量；`MonitoringService` 与 `AlertManager` 默认值改为同源引用，行为值不变。
- `.trae/architecture/observability-sources-registry.json`：16 个指标创建文件、11 个健康端点、12 个阈值常量已登记 owner/用途/暴露面/使用方。
- `app/tests/gates/observabilitySourcesRegistry.test.ts`：指标生产者、健康路由新增未登记必报；阈值常量必须导出且被使用方引用。
- `app/tests/monitoring/observabilityThresholdSingleSource.test.ts`：MonitoringService 默认值与 AlertManager 规则边界同源。
- 仍待：OBS-1 其余资源阈值、OBS-2 运行时逐指标注册校验与对外快照统一、OBS-3 文件型/本地计数、OBS-4 归因覆盖。
