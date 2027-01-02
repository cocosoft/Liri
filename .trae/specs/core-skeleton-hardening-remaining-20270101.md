# 核心骨架补齐方案：日志 / 可观测 / 路径目录 / 双轨（2027-01-01）

- 状态：🚧 进行中（2027-01-02：LOG-0 首轮盘点完成 24 个直接写入文件，LOG-5 棘轮当前 23（13 log-audit-sink + 10 data-write），LOG-3 已移除 SlowOperationDetector 直接文件写入，并扩展 console 棘轮（70 文件基线）；LOG-4 安全审计默认轮转参数引用 LOG_RETENTION_POLICY（10MB/10 份不变）；OBS-0 首轮 metrics/health/阈值/文件型指标/前端指标源清单落地（19 个 getMetrics 文件、16 个 getMetricsService 文件、2 个文件型指标源），OBS-1 内存告警首档、事件循环滞后阈值与告警冷却窗口收敛到单一源并补回归测试；PATH-0 StorageLayout 当前 112 resolver 分 8 类 + direct join 快照（138 文件/221 次）；PATH-5 direct join 棘轮基线 137 文件/137 处（paths.ts 排除，新增/增密失败、下降允许，含负向自证）；PATH-2 skills-handlers 14→2、PromptVersionManager 11→0、PersonalityReflector 6→0、MCP 配置 13→0、agentMemory 4→0、coreApiAppDepsFacades 6→0、runtime/diagnostics 4→0、notebook/quick-notes 9→0、StorageOptimizationService/Export/tenantPurge/reporting/ExitRecorder/MemoryRetriever/MemoryPromptBuilder 15→0、ConfigLoader/ProfileManager/mainLaunchFlow/Subagent 10 处迁移），PATH-1 路径规范修正过时 resolver 引用，PATH-3 运行时旧 fallback 复核基本清零；DT-0 首轮完成（3846 行/894 文件；shadow 与 legacy-other 残留 0，normal-fallback 抽样未见旧轨，非逐行审计）；DT-2 删除无调用方 legacy ChannelBridgeAdapter.ts（235 行）；DT-4 运行时 legacy 符号棘轮首项落地（9 符号基线，新增/增密/已删除符号回潮即失败）；DT-3 清理 7 个零引用旧 feature 别名（LEGACY_FLAG_MAP 14→7）；FF-2 第三批删除 5 个零消费核心 flag（flags 147→142、deadFlags 38→45→40）；其余 LOG/OBS/PATH/DT 最小切片待续）
- 来源：本轮自驱动只读审计（`core-skeleton-escape-audit-20270101.md` 的扩展）；用户指出日志/可观测/路径目录/双轨此前只有 Issue 没有完整方案
- 关联 Issue：日志 `#2944`、可观测 `#2945`、路径/目录 `#2946`/`#2943`、双轨 `#2956`、治理 `#2939`；独立发现另见本轮新增 Issue
- 坐标：与当前会话系统迭代并行时**只做审计/约定**；实施需在会话迭代收口/冻结后，按 `order-4/5/6` 与 `order-0` 推进

---

## 0. 本轮独立扫描补充的数据（先给量，再分类）

> 以下为只读 grep/结构扫描原始信号，含合理诊断/安全概念/UI 展示态，**不是直接违规数**；每条实施前需按模块分类。

- **日志**：中心 `Logger.ts` + `LogConfigManager` 默认 `console` + `data/logs/app.log`（JSON）；但同时存在多个审计 logger 类（`CommandAuditLogger`、`SecurityAuditLogger`、`OfficeAuditLogger`×2、`RunLogger` 等；原 `PermissionAuditLogger` 已按 PERM-3 删除）、直接 `appendFileSync`/`createWriteStream`（`LlamaServerLogs`、`HookDiagnosticService`、evals sandbox）以及前端 `client/src/utils/logger.ts` 等；`MonitoringService.rotateLogs()` 是另一处轮转事实源。
- **可观测**：`class/def` 指标/健康相关 144 行/116 文件；`getMetrics(` 生产 47 行/26 文件；`getMetricsService` 使用 15 文件；健康相关源文件 49 个；阈值/内存相关原始命中 244 行；`registerMemoryAttributionProvider` 相关 15 处；文件型指标（`DreamMetrics`、`KnowledgeMonitor` metrics.jsonl）与 `MonitoringService`/`getMetricsService` 并存。
- **路径/目录**：`paths.ts` 83 个 `resolve*/validate*` 导出 resolver；生产代码直接根路径 `join` 约 303 行/169 文件；`paths.ts` 内 legacy/env/fallback 相关命中 23 处（`PYAPP_PROJECT_DIR` 回退、`SESSION_LEGACY_ROOTS`、`~/.liri` 迁移说明等）。
- **双轨**：生产源码（`app/src`+`packages`+`client`）`legacy/canary/shadow/fallback/deprecated` 原始命中约 2864 行/778 文件（`app/src`+`packages` 单独约 2292 行/540 文件）；top 包含 `ShadowedRuleDetector`、`SessionShadowScanner`、`LegacyMigrationBatch`、`FileSystemUnifiedStorage`、`sessionMessagesRead` 等，需区分诊断/安全/迁移/运行时旧轨。
- **独立发现（非用户点名）**：
  - `featureFlags` 默认表 181 个开关中，按“除定义文件/测试外是否存在精确引用”启发式约 **50 个疑似无读取方**（含已文档化的 legacy 别名，如 `PERMISSION_CHECKS`/`SANDBOX`）；需逐项确认（可能经变量/映射读取）。
  - `error-handling-baseline.json`：941 文件；`catchTotal=8859`，`silent=1830`（另 reported 5089 / rethrow 519 / structured 465 / ignoreCatch 956）；当前仅棘轮基线，不阻断 silent catch 存量。
  - 事件总线相关生产代码 264 行/80 文件，含 `ChannelEventBus`/`SessionLifecycleEventBus`/`InternalEventBus` 等历史例外；`setInterval` 生产 245 行/218 文件，`timer-unref-baseline.json` 当前为空（正面）；
  - skip 测试数量与重复导出类名扫描本次因脚本/路径问题未取得有效统计，列入待补。

---

## 1. 日志统一方案（order-4，关联 #2944）

### 1.1 当前问题

- 中心 `Logger` 与 `LogConfigManager`（默认 console + file）存在，但审计/领域日志类自行定义格式/落盘/查询，直接 `appendFileSync`/`createWriteStream` 与 `console` 仍存在；
- 轮转/保留/脱敏/查询可能由 `LogConfigManager`、`MonitoringService.rotateLogs()`、各审计 logger 各自处理；
- 前端 logger 与后端 logger 无统一 schema/字段/级别映射（允许独立实现，但需明确边界与字段契约）。

### 1.2 目标契约

```text
业务日志（必须）──► 统一 Logger（唯一 runtime API/sink/schema/level/redact）
审计日志（可独立语义）──► 注册的 AuditSink adapter（同落盘/轮转/保留/脱敏/查询契约）
诊断/外部进程日志（受控）──► 同一 LogManager 登记的输出目标；禁止业务模块直接 appendFile/writeStream
```

- 定义日志类别与 owner：业务运行日志 / 安全审计 / 命令审计 / 模型/工具诊断 / 外部进程日志；
- 统一字段 schema（time/level/module/msg/sessionId/traceId/...）、脱敏策略、轮转/保留单一事实源、查询入口；
- 审计日志若需独立文件，必须通过注册 sink/adapter 并复用统一脱敏/轮转/查询，不得各自持有独立生命周期；
- 业务代码禁止直接 `appendFileSync`/`createWriteStream` 写日志以及未登记 `console`；允许测试/CLI 输出 adapter 白名单。

### 1.3 任务拆分

| 任务 | 内容 | 验收 |
|---|---|---|
| LOG-0 全量日志面盘点 | 列出所有 logger 类/实例、直接写文件、console、审计 logger、轮转/保留实现；分类为业务/审计/诊断/UI；标注 owner 与消费者 | 清单完整；无未分类 sink |
| LOG-1 统一 Logger 核心与 schema | 固化 runtime Logger API + 字段 schema/redaction/level 映射；统一默认 targets 与 `app.log` 路径 | 业务日志全部走统一 API；schema/脱敏单测 |
| LOG-2 审计 sink adapter | 将 `CommandAuditLogger`/`SecurityAuditLogger`/`OfficeAuditLogger` 等接入注册 sink（或明确保留的独立安全日志但共用轮转/查询/脱敏；原 `PermissionAuditLogger` 已按 PERM-3 删除）；合并同名重复 OfficeAuditLogger | 审计日志有注册/查询入口；轮转/脱敏一致；无同名重复实现 |
| LOG-3 消除直接写入 | 迁移 `LlamaServerLogs`、`HookDiagnosticService`、evals sandbox 等直接写入到受控目标或登记白名单；清理未登记 console | 业务源码无未登记直接日志写；负向门禁 |
| LOG-4 轮转/保留/查询收口 | 确认 `MonitoringService.rotateLogs()` 与 LogConfigManager 的唯一轮转事实源；保留/最大文件/查询日志 API 统一 | 单一轮转/保留策略；保留测试/诊断读数一致 |
| LOG-5 门禁与测试 | 增加 lint：业务源码直接写日志文件/未登记 console/第二 logger 实现必红；负向自证 | 负向样例红；`loggerNameRatchet`/日志测试通过 |

### 1.4 0.5.0 最小范围

先做 LOG-0 盘点 + LOG-1/2 统一 sink/审计 adapter 边界 + LOG-5 禁止新增直接写；全量迁移审计/外部日志可分批，但不得新增未登记 sink。

### 1.5 实施进展（2027-01-02）

- **LOG-0 首轮盘点**：生产源码（app/src + client/src + packages/*/src，排除测试/__tests__/.d.ts）中 `appendFileSync(` / `createWriteStream(` 调用分布在 **24 个文件**：14 个 `log-audit-sink`（待统一 Logger/LogManager/AuditSink：LlamaServerLogs、ChannelLogManager、evals sandbox、BackgroundTaskEvent、FileExporter、instrumentation、SlowOperationDetector、SecurityAuditLogger、OfficeAuditLogger×2、SessionRunner、workflowTemplateAudit、SkillAuditService、ink reconciler）与 10 个 `data-write`（编排历史、任务输出、学习候选、归档 gzip、runtime-health 快照、trace JSONL、项目历史、文件提取、会话 JSONL 持久化、会话日志压缩临时流）。清单与分类见 `.trae/architecture/direct-file-write-sinks-baseline.json`（含 owner/reviewBy/reason/category）。
- **LOG-5 门禁**：新增 `app/tests/gates/directFileWriteSinks.test.ts`：新增直接写入文件未登记即失败；`appendFileSync`/`createWriteStream` 调用被检测，注释/import 不误报（合成负向自证）；基线元数据校验。验证：测试 2 pass / 0 fail（102 expect）；app tsc 0。
- **LOG-5 扩展（console 棘轮）**：生产源码 6092 文件中 70 个存在实际 `console.*(` 调用（排除注释/字符串/测试；此前 `git grep` 114 文件含注释/字符串命中）；基线 `.trae/architecture/console-usage-baseline.json`（70 files + owner/reviewBy/reason）；新增 `app/tests/gates/consoleUsageGate.test.ts`：新文件未登记即失败、注释/字符串不误报（合成自证）；预筛优化后扫描约 0.7s；测试 2 pass / 0 fail（78 expect）；app tsc 0。
- **LOG-4 小批（ST-4 联动）**：`packages/infra/src/security/SecurityAuditLogger.ts` 默认轮转参数由独立 10MB/10 改引用 `LOG_RETENTION_POLICY.maxFileSizeBytes`/`maxRotatedFiles`（值不变）；新增默认阈值/保留数回归测试（10MB 文件触发、保留 10 份并删除最旧）；rotation 3 pass / 0 fail；app/infra tsc 0；定向 eslint 0 error。
- **LOG-3 首批（2027-01-02）**：`packages/infra/src/performance/SlowOperationDetector.ts` 已通过统一 `Logger` 记录慢操作；移除额外 `appendFileSync`、`writeToLogFile` 与 `logFilePath` 配置，并把 `id`/`stack` 并入统一日志字段，避免信息丢失。直接文件写入基线 24→23（log-audit-sink 14→13、data-write 10）；`directFileWriteSinks` 门禁 2 pass / 0 fail（98 expect）；定向 ESLint 0 error。
- **范围说明**：console 现有 70 个文件已纳入棘轮基线（CLI 输出等既存使用待迁移）；LOG-1/2 统一 sink/审计 adapter、LOG-3 直接写入迁移、LOG-4 其余轮转/保留/查询收口仍待推进。

---

## 2. 可观测统一方案（order-5，关联 #2945）

### 2.1 当前问题

- `getMetricsService()` / `MonitoringService` 是中心入口，但 `getMetrics()` 生产 47 行/26 文件、144 行/116 文件指标/健康类/定义、健康相关源 49 文件；
- 存在本地计数对象（`PathGuardService`、`ChatEcosystem.getMetrics`）、文件型指标（`DreamMetrics`、`KnowledgeMonitor` metrics.jsonl）、相近命名监控（`PerformanceMonitoringService`/`PerformanceMonitorService`）、领域指标（`ToolMetrics`、`ChannelMetrics`、`GoalMetricsService`）等；
- 阈值/口径分散：`memoryPressure.ts`（`MEMORY_RSS_WARNING_MB`）与 health handler/RuntimeHealthProbe/其他阈值需单源；`getAlertThresholds()` 与硬编码阈值并存风险；
- `registerMemoryAttributionProvider` 已有使用（15 处），但需确认全部缓存/投影/前端来源纳入同一归因口径。

### 2.2 目标契约

- **一个 Metrics Registry**：指标名/类型/单位/标签/owner 注册后才能发布；领域模块可保留内部计数，但对外展示必须导出到统一 registry；
- **一个 Health 模型/阈值源**：`/v1/health/report`、`/v1/monitor/metrics`、RuntimeHealthProbe、诊断面板、告警从同一阈值/健康聚合源派生；禁止模块各自维护对外阈值；
- **持久化/快照**：需要跨重启的指标/健康统计走统一 snapshot/持久化口径（不散落 JSON 文件），并登记 retention/owner；
- **归因**：内存/资源归因 provider 注册覆盖所有长生命周期缓存/投影/store；health 报告能定位到组件。

### 2.3 任务拆分

| 任务 | 内容 | 验收 |
|---|---|---|
| OBS-0 源盘点分类 | 全量 metrics/health/阈值/文件型指标/前端指标源清单；分类「统一 registry / 领域内部导出 / 临时文件型 / 待删除」并标注 owner | 清单完整；无未分类对外源 |
| OBS-1 阈值/健康单一源 | 收敛内存/资源/健康阈值到唯一配置/常量源；`/v1/health/report`、probe、告警、UI 同源；验证历史阈值漂移不复发 | 改一处全链路一致；阈值测试 |
| OBS-2 统一 registry 接入 | 新指标必须注册；现有领域指标（Tool/Channel/Goal/Session/Context）导出到统一 registry；对外 API 读统一快照 | 对外指标全部可枚举/一致；新指标未注册门禁失败 |
| OBS-3 文件型/本地计数收口 | `DreamMetrics`/`KnowledgeMonitor` 等文件型指标与 `PathGuardService`/`ChatEcosystem` 本地计数：迁移统一 registry 或明确标记为非对外事实；删除重复 monitor 实现 | 无文件型/本地计数作为对外唯一事实源；命名重复清理 |
| OBS-4 归因/预算覆盖 | 所有缓存/投影/store 注册 memory attribution；health report 组件归因可读；压力收缩动作前后读数 | 归因覆盖率清单；内存压力测试 |
| OBS-5 门禁与测试 | lint/测试禁止新增未注册对外指标/阈值/健康源；health/metrics 一致性测试 | 负向样例红；既有监控测试通过 |

### 2.4 0.5.0 最小范围

OBS-0 盘点 + OBS-1 阈值/健康单一源 + 统一 registry 注册门禁 + 归因补缺；文件型指标和全部领域指标迁移分批，但不再新增独立健康/阈值源。

### 2.5 实施进展（2027-01-02）

- **OBS-1 首个小批**：`RUNTIME_MEMORY_WARN_THRESHOLDS_MB`（`packages/infra/src/runtimeHost/defaults.ts`）首档由独立字面量 `1500` 改为派生自 `common/memoryPressure` 的 `MEMORY_RSS_WARNING_MB`，消除两处 1500MB 阈值各自维护；`RuntimeHealthProbe` 与 `MonitoringService` 仍消费该数组，首档保持 1500MB。
- 验证：`tests/runtime/memoryAlertThreshold.test.ts` 新增单一源断言，1 pass / 0 fail；app / infra tsc 0；env-access、arch（0 error）、infra、consts 通过。
- 待续：OBS-0 全量指标/健康/阈值源清单，OBS-1 其余资源/健康阈值与 `/v1/health/report`、UI 同源，OBS-2/3/4/5。

- **OBS-1 第二批**：`packages/infra/src/diagnostics/infrastructure-diagnostics.ts` 的 `classifyEventLoopLag` 将硬编码 `2000` 改为引用 `runtimeHost/defaults.ts` 的 `RUNTIME_HEALTH_LAG_WARN_MS`（保留 `>` 边界，行为不变），与 RuntimeHealthProbe 同源。
- 验证：`tests/core/runtimeHost/runtimeHealthProbe.test.ts` 8 pass / 0 fail；app / infra tsc 0；arch(0 error)/infra/consts 通过。

- **OBS-0 首轮清单**：新增 `observability-inventory-20270102.md`。静态扫描发现 `getMetrics(` 37 行 / 19 文件、`getMetricsService` 16 文件、2 个文件型指标源（DreamMetrics `data/dream/metrics.json`、KnowledgeMonitor `data/knowledge/metrics.jsonl`）；`/v1/health/report` 聚合 MonitoringService、kernelMetrics、event-log 超长行统计、clientMemory，组件健康视图（channels/a2a/projects/files/permissions）单列，避免成为第二套系统健康源。按「统一 registry / 领域内部导出 / 文件型 / 本地计数 / 重复待合并」分类，逐项标注 owner 与 OBS-1/2/3/4/5 待续项。
- 验证：自动扫描计数与文件清单核对；本轮无运行时变更、无指标删除或迁移。

- **OBS-1 第三批（冷却窗口）**：`packages/infra/src/runtimeHost/defaults.ts` 新增 `RUNTIME_ALERT_COOLDOWN_MS = 60_000`，`RUNTIME_HEALTH_LAG_WARN_COOLDOWN_MS` 保留为同源别名；`MonitoringService` 删除内存/CPU 各一份 `60_000` 私有字段，改读共享常量（行为保持 60s 去重）。
- 验证：新增 `tests/runtime/observabilityThresholds.test.ts` 3 pass / 0 fail（8 expect，覆盖内存首档与字节换算、冷却同源、事件循环阈值/睡眠唤醒边界）；既有 `memoryAlertThreshold` 1 pass、`runtimeHealthProbe` 8 pass；app/infra tsc 0；consts/env-access/arch/infra 门禁通过。

- **OBS-1 第四批 + OBS-2/5 首轮门禁**：
  - `packages/infra/src/runtimeHost/defaults.ts` 新增 `RUNTIME_METRICS_INTERVAL_MS`（5s）、`RUNTIME_HEALTH_CHECK_INTERVAL_MS`（30s）、`RUNTIME_CPU_STARTUP_GRACE_MS`（60s）、`RUNTIME_CPU_WARN_PERCENT`（80）、`RUNTIME_RESPONSE_TIME_WARN_MS`（1000ms）、`RUNTIME_ERROR_RATE_WARN_PERCENT`（5）、`RUNTIME_HEAP_USED_WARN_BYTES`（1GB）。
  - `MonitoringService` 默认采样/健康检查间隔、CPU 启动宽限期与 `alertThresholds` 全部改读上述常量；`AlertManager` 默认 4 条规则的判定边界与消息模板同源，行为值保持不变。
  - 新增 `.trae/architecture/observability-sources-registry.json`：登记 16 个指标创建文件（含 MetricsService 定义、OTel 适配器与 ApiDocs 示例分类）、11 个对外健康端点（含 `/health`、`/v1/health/report` 与组件视图）及 12 个运行时健康/监控阈值常量的 owner/使用方。
  - 新增 `tests/gates/observabilitySourcesRegistry.test.ts`：扫描生产源码 `create(Counter|Gauge|Histogram|Summary)(` 与 routes/a2a 健康路由字面量，新增未登记生产者/端点/阈值必报，并校验阈值常量导出与使用方引用一致。
  - 新增 `tests/monitoring/observabilityThresholdSingleSource.test.ts`：验证 MonitoringService 默认值与 AlertManager 阈值边界同源；新增测试合计 **4 pass / 0 fail（227 expects）**。
  - 回归：`alert.test.ts` / `memoryAlertThreshold.test.ts` / `monitoringCpuStartupGrace.test.ts` 等合计 **27 pass / 0 fail（269 expects）**；app/infra tsc 0；`lint:arch` 0 error/0 warning、`lint:infra` 与 `lint:consts` 通过；`gateParity` / `gateSelfProof` 19 pass。
  - 边界（本 issue 保持开启）：OBS-2 当前是文件级/端点级登记与静态门禁，尚未为每个指标名建立运行时注册校验；OBS-3 的 DreamMetrics/KnowledgeMonitor 文件型与 PathGuardService/ChatEcosystem 本地计数收口、OBS-4 归因覆盖仍待推进。

---

## 3. 路径/目录统一方案（order-6，关联 #2946/#2943）

### 3.1 当前问题

- `paths.ts` 有 83 个 resolver，覆盖范围很大，但仍有 303 行/169 文件的直接根路径 `join`，以及 23 处 legacy/env/fallback 命中；
- 运行时回退包括 `PYAPP_PROJECT_DIR` → 分区键回退、`SESSION_LEGACY_ROOTS`、`~/.liri` 迁移说明等；工作区 `.liri/` 配置名已统一为 `WORKSPACE_CONFIG_DIR_NAME`（正面）；
- 目录 owner/scope/retention 分散在 feature code、各 store 和清理脚本，缺少一张可审计的 StorageLayout；与 #2943 的旧 env/目录回退重叠但层次不同（#2943 是 fallback，本项是布局/owner）。

### 3.2 目标契约

- **StorageLayout 单一事实源**：按目录类别定义（workspace/project/module/data/logs/sessions/state/checkpoints/output/temp/attachments/downloads/backups/plugins/skills/...），每类有：
  - 唯一 resolver（typed handle/路径类型）；
  - scope（global / tenant / project / session / worktree）；
  - owner 模块；
  - retention/清理策略与禁止访问/安全约束；
- **业务代码只经 typed resolver**：禁止自行 `join(resolveDataDir(), ...)`、硬编码 `.pyapp`/`.lili`/目录名；允许启动/bootstrap/测试夹具例外清单；
- **迁移与布局分离**：旧目录迁移只存在启动迁移模块；运行时无 legacy fallback（见 §4 双轨）。

### 3.3 任务拆分

| 任务 | 内容 | 验收 |
|---|---|---|
| PATH-0 目录/owner 表 | 出 StorageLayout 表：类别→resolver/scope/owner/retention/清理入口；盘点所有 `paths.ts` resolver 与直接 join 调用点 | 表覆盖所有目录；direct join 清单分类 |
| PATH-1 typed resolver/API | 为目录类别提供 typed handle/唯一 accessor；统一 `resolveLogsDir`/`resolveSessionsDir`/`resolveOutputDir` 等边界与文档 | 业务模块可只依赖 typed API；类型/文档一致 |
| PATH-2 迁移直接拼接 | 按 owner 迁移当前候选 137 文件/137 处（先 skills/MCP/prompt/entrypoints 等高命中）；保留合法测试/迁移白名单 | 业务代码 direct join 仅剩白名单；负向门禁 |
| PATH-3 legacy/env fallback 收口 | 与 #2943/CFG-3 协同：运行时删除 `PYAPP_PROJECT_DIR`、`SESSION_LEGACY_ROOTS` 等回退；迁移逻辑移独立模块（无兼容策略 §1.3） | 运行时无旧 env/目录 fallback；测试覆盖旧 env 不影响行为 |
| PATH-4 清理/retention 接入 | 每个目录类别接入既有 Retention/清理 owner；校验孤儿/临时/备份策略；与 #2786/#2789/#2891 等不冲突 | 目录生命周期可审计；保留/清理测试通过 |
| PATH-5 门禁 | 禁止业务代码直接数据根 join/硬编码 `.pyapp` 目录；`validatePathConsistency` 覆盖所有入口；负向自证（direct join 棘轮已落地：137 文件/137 处；硬编码目录/typed API 门禁待续） | 负向样例红；路径一致性测试通过 |

### 3.4 0.5.0 最小范围

PATH-0 表 + PATH-1 typed API 边界 + PATH-3 运行时旧 fallback 清理（与 #2943 合并执行）+ PATH-5 门禁；全量直接 join 迁移分批（按 owner）。

- PATH-3 只读复核（2027-01-02）：全仓已无 `SESSION_LEGACY_ROOTS` / `LEGACY_ROOTS`；`PYAPP_PROJECT_DIR` 仅剩门禁/测试夹具与 `paths.ts` 历史注释，运行时读取已由 CFG-3 清理；未发现仍需删除的旧路径运行时 fallback。

- PATH-0 首版（2027-01-02）：新增 `path-storage-layout-20270102.md`，将 `paths.ts` 81 个导出 resolver 按职责分为 8 类（根/项目/工作区、主库/租户库、会话记忆、日志/安全/治理、缓存/临时/附件/输出、知识/技能/插件/模型、用户配置、校验工具），标注层级/scope/owner 与 ST-0/ST-1 retention 关联；direct join 调用点盘点、doc 同步与 typed API/门禁留待 PATH-1/2/5。

- PATH-0/1 续（2027-01-02）：direct join 只读扫描（6092 文件、匹配 `join(resolve<根/目录>(...))`）命中 195 文件 / 343 处，其中 `paths.ts` 自身 54 处、其余 194 文件 / 289 处为 PATH-2 候选；Top 为 skills-handlers 14、PromptVersionManager 11、coreApiAppDepsFacades / PersonalityReflector / EnhancedMCPConfigManager 各 6。未迁移。同步修正 `.trae/docs/路径使用规范.md` 中不存在的 `resolveSessionFilePath(id)` → `resolveSessionsDir()`（会话文件由 SessionGateway/kernel 管理）。
- **PATH-2 首批（2027-01-02）**：`app/src/infrastructure/http/handlers/skills-handlers.ts` 的 12 处 `resolvePyappHome()` + `'skills'` 改为既有 `resolveUserSkillsDir()`（含动态 import 同步）；skills-handlers direct join 14→2，全仓 343→331 处、候选 289→277。验证：skills 测试 177 pass / 0 fail（995 expect）；app tsc 0；定向 ESLint 0。
- **PATH-2 第二批（2027-01-02）**：新增 `resolveUserPromptsDir()`（paths.ts 导出 81→82），PromptVersionManager 6 处用户 prompts 根拼接改为该 resolver；PromptVersionManager direct join 11→5，全仓 331→326 处（paths.ts 55）、候选 277→271。验证：pathsResolvers 34 pass / 0 fail（54 expect）、prompts 测试 49 pass / 0 fail（245 expect）；app/infra/service tsc 0；service 定向 ESLint 0。
- **PATH-2 第三批（2027-01-02）**：`packages/dream/src/dream/reflect/PersonalityReflector.ts` 6 处 `resolvePyappHome()/knowledge/raw` 拼接改为既有 `resolveKnowledgeRawDir()`；PersonalityReflector 6→0，全仓 direct join 326→320 处（194 文件）、候选 271→265（193 文件）。验证：dream 测试 50 pass / 0 fail（153 expect）；app/dream tsc 0；dream 定向 ESLint 0。
- **PATH-2 第四批（2027-01-02）**：9 个文件 10 处 knowledge/skills/prompts 路径迁移到既有 resolver（resolveKnowledgeDir 5、resolveKnowledgeRawDir 2、resolveUserSkillsDir 1、resolveUserPromptsDir 2）；全仓 direct join 320→310 处（194→188 文件）、候选 265→255（193→187 文件）。验证：app/infra/docs/dream/service tsc 0；dream 定向 ESLint 0；dream/knowledge/cli 657 pass / 2 fail（既有 FAQ/SourceChunk owner_key 门禁文本断言，与路径改动无关）。
- **PATH-2 第五批（2027-01-02）**：`paths.ts` 新增 `resolveProjectPromptsDir()`（resolver 82→83）；PromptVersionManager 剩余 5 处项目级 prompts 拼接改为该 resolver，direct join 5→0；全仓 310→306 处（188→187 文件）、候选 255→250（187→186 文件）。验证：pathsResolvers 35 pass / 0 fail（56 expect）、prompts 49 pass / 0 fail（245 expect）；app/infra/service tsc 0；service/infra 定向 ESLint 0 errors。
- **PATH-2 第六批（2027-01-02）**：`paths.ts` 新增 `resolveMcpGlobalConfigPath`/`resolveMcpUserConfigPath`/`resolveMcpProjectConfigPath`（resolver 83→86）；EnhancedMCPConfigManager、mcp/config.ts、marketplace/ConfigWriter 共 13 处 MCP 配置路径改用 resolver，三文件 direct join 13→0；全仓 306→296 处（187→184 文件）、候选 250→237（186→183 文件）。验证：pathsResolvers 38 pass / 0 fail（61 expect）、MCP 测试 102 pass / 18 skip / 0 fail（461 expect）；app/infra tsc 0；MCP 三文件与 infra 定向 ESLint 0 errors。
- **PATH-2 第七批（2027-01-02）**：`packages/service/src/services/agent/agentMemory.ts` 4 处 `join(resolveDataDir(), 'agent-memory'/'agent-memory-local', ...)` 改为既有 `resolveDataSubDir()`；文件 direct join 4→0，全仓 296→292 处（184→183 文件）、候选 237→233（183→182 文件），PATH-5 基线同步下调为 182/233。验证：agent 测试 84 pass / 0 fail（306 expect）、pathsResolvers 38 pass / 0 fail（61 expect）；app/service tsc 0；service 定向 ESLint 0 errors；directJoinGate 2 pass（558 expect）。
- **PATH-2 第八批（2027-01-02）**：`paths.ts` 新增 `resolvePluginDataDir`/`resolveExtensionFeedbackDir`（resolver 86→88）；`coreApiAppDepsFacades.ts` 6 处（plugin-data 1、extension-feedback 5）改为新 resolver，文件 direct join 6→0；全仓 292→288 处（183→182 文件）、候选 233→227（182→181 文件），PATH-5 基线同步下调为 181/227。验证：pathsResolvers 40 pass / 0 fail（65 expect）、extension 60 pass / 0 fail（532 expect）、extensionRoutes 2 pass / 0 fail（58 expect）、MCP 102 pass / 18 skip / 0 fail（461 expect）；app/infra tsc 0；app/infra 定向 ESLint 0 errors；directJoinGate 2 pass（555 expect）。
- **PATH-2 第九批（2027-01-02）**：`paths.ts` 新增 `resolveAppLogPath`/`resolveGlobalMemoryDir`/`resolveFeatureFlagsPath`/`resolveDiagnosticsDir`（resolver 88→92）；`runtime/diagnostics.ts` 4 处改用新 resolver，`LogConfig.ts` 改用 `resolveAppLogPath`（基线内 1 处），`monitoringLogHandlers.ts` 同步移除变量拼接 `join(logsDir,'app.log')`（此前未计入基线）。3 文件共移除 6 处、基线扣除 5 处；全仓 288→287 处（182→180 文件），paths.ts 65，候选 227→222（181→179 文件），PATH-5 基线同步下调为 179/222。验证：定向 4 文件 65 pass / 0 fail（194 expect）、monitoring 套件 174 pass / 0 fail（458 expect）；app/infra tsc 0；app/infra 定向 ESLint 0 errors；directJoinGate 2 pass（549 expect）。
- **PATH-2 第十批（2027-01-02）**：`paths.ts` 新增 `resolveQuickNotesDir`/`resolveOutputNotebooksDir`（resolver 92→94）；notebook-store（4）、knowledge-handlers（1）、NoteCaptureHook（1）、NoteSearch（3）共 9 处迁移，4 文件 direct join 9→0；全仓 287→280 处（180→176 文件），paths.ts 67，候选 222→213（179→175 文件），PATH-5 基线同步下调为 175/213。验证：路径/笔记本/速记定向 62 文件 177 pass / 0 fail（1073 expect，其中 pathsResolvers 46 pass / 77 expect）；app/infra/hooks/tool-code tsc 0；app/infra/hooks/tool-code 定向 ESLint 0 errors；directJoinGate 2 pass（537 expect）。
- **PATH-5 direct join 棘轮（2027-01-02）**：新增 `.trae/architecture/direct-join-baseline.json` 与 `app/tests/gates/directJoinGate.test.ts`，按文件冻结当前扫描口径下未迁移的 175 文件/213 处（paths.ts 排除；已随 agentMemory、coreApiAppDepsFacades、runtime/diagnostics 与 notebook/quick-notes 迁移下调）；新增文件/计数增加失败、下降允许、metadata 校验与正负合成自证；沿用 PATH-0 legacy 根/目录 resolver 名单，不覆盖规范目录内子路径。验证：门禁 2 pass / 0 fail（537 expect）、app tsc 0、定向 ESLint 0；硬编码 `.pyapp` 与 typed API 门禁仍待续。
- **PATH-2 第十一批（2027-01-02）**：`StorageOptimizationService`（2）、`Export`（3）、`tenantPurge`（2）、`reporting`（2）、`ExitRecorder`（2）改用既有 `resolveDataSubDir`；`MemoryRetriever`（2）改用 `resolveUserSettingsPath()`/`resolveMemoryDir()`；`MemoryPromptBuilder`（2）改用 `resolveGlobalMemoryDir()`。7 文件 direct join 15→0；全仓 169 文件/265 处，候选 168 文件/198 处，PATH-5 基线同步下调为 168/198。验证：路径/direct-join 门禁与相关路径、内存、租户清理、退出记录、PDCA 报告回归 **83 pass / 0 fail（745 expect）**；`directJoinGate` 单跑 2 pass / 0 fail（516 expect）；app/infra tsc 0；`lint:arch` 0 error/0 warning、`lint:infra` 通过；改动文件 ESLint 0 error。
- **PATH-2 第十二批（2027-01-02）**：`paths.ts` 新增 6 个用户/日志 resolver（resolver 94→100）；`ConfigLoader`（3）、`ProfileManager`（3）、`mainLaunchFlow`（2）与 `Subagent` 用户 agents 目录（2）共迁移 10 处 direct join；4 文件合计 direct join 11→1（Subagent 3→1 保留项目 `.pyapp/agents` 只读兼容）；该批后候选 165 文件/188 处，随后随 LOG-3 联动再降 1 处至 164 文件/187 处，PATH-5 基线同步下调为 164/187。验证：resolver/direct-join/ConfigLoader/Profile 回归 **64 pass / 0 fail（625 expect）**；`directJoinGate` 单跑 2 pass / 0 fail（507 expect，LOG-3 联动前）；app/infra tsc 0；`lint:arch` 0 error/0 warning、`lint:infra`/`lint:consts` 通过；改动文件 ESLint 0 error。
- **PATH-2 第十三批（2027-01-02）**：`paths.ts` 新增 `resolveProjectFilePath(relativePath, env)`（resolver 100→101，统一校验项目根内文件路径并拒绝越界）；`DiagnosticsService`（5）、`ReadProtectionService`（5）、`UserContextService`（3）共 13 处改用该 resolver，3 文件 direct join 13→0；该批后全仓 162 文件/247 处，候选 161 文件/174 处，PATH-5 基线同步下调为 161/174。验证：resolver/direct-join/诊断/读保护/上下文文件回归 **65 pass / 0 fail（618 expect）**；`directJoinGate` 单跑 2 pass / 0 fail（495 expect）；app/infra tsc 0；`lint:arch` 0 error/0 warning、`lint:infra`/`lint:consts` 通过；改动文件 ESLint 0 error。
- **PATH-2 第十四批（2027-01-02）**：`paths.ts` 新增 `resolveUserBundlesDir()`（resolver 101→102）；`defaultModels`（2）、`ConfigIO`（2）、`BundleManager`（2）改用新 resolver/`resolveProjectFilePath`/`resolveUserConfigPath`/`resolveConfigDir`，`DependencyGraphScanner` 的 `app/src`（1）改用 `resolveProjectFilePath`；4 文件移除 7 处，该批后全仓 159 文件/241 处，候选 158 文件/167 处，PATH-5 基线同步下调为 158/167。验证：resolver/direct-join/ConfigLoader/ConfigLayers 回归 **80 pass / 0 fail（710 expect）**；`directJoinGate` 单跑 2 pass / 0 fail（486 expect）；app/infra tsc 0；`lint:arch` 0 error/0 warning、`lint:infra`/`lint:consts` 通过；改动文件 ESLint 0 error。
- **PATH-2 第十五批（2027-01-02）**：`paths.ts` 新增 `resolveBuiltinSkillsDir()`/`resolveUserExportsDir()`/`resolvePdfPagesTempDir()`（resolver 102→105）；`skills-handlers`（2）、`UnifiedDreamCycle`（2）、`MemdirService`（2）、`KnowledgeExportTool`（2）、`PdfPageExtractor`（2）改用新 resolver 或既有 `resolveKnowledgeRawDir`/`resolveProjectFilePath`/`resolveUserMemoryDir`；5 文件 direct join 10→0，该批后全仓 154 文件/234 处，候选 153 文件/157 处，PATH-5 基线同步下调为 153/157。验证：resolver/direct-join/技能/Dream/记忆/知识导出/PDF 回归 **88 pass / 0 fail（782 expect）**；`directJoinGate` 单跑 2 pass / 0 fail（471 expect）；app/infra tsc 0；`lint:arch` 0 error/0 warning、`lint:infra`/`lint:consts` 通过；改动文件 ESLint 0 error。
- **PATH-2 第十六批（2027-01-02）**：`paths.ts` 新增 `resolveSessionsPidDir()`/`resolveSessionMemoriesDir()`/`resolveCacheSubDir()`/`resolveUserCredentialsDir()`/`resolveOutputTracesDir()`/`resolveTraceViewerOutputPath()`（resolver 105→111）；`TraceRecording`（2）、`CredentialManager`（2）、`SessionSystemBootstrap`（2）、`ImageDownloader`（2）迁移；4 文件 direct join 8→0，该批后全仓 150 文件/232 处，候选 149 文件/149 处，PATH-5 基线同步下调为 149/149（剩余文件均为 1 处）。验证：resolver/direct-join/Trace/会话记忆/图片缓存回归 **71 pass / 0 fail（593 expect）**；`directJoinGate` 单跑 2 pass / 0 fail（459 expect）；app/infra/service/tool-media tsc 0；`lint:arch` 0 error/0 warning、`lint:infra`/`lint:consts` 通过；改动文件 ESLint 0 error。
- **PATH-2 第十七批（2027-01-02）**：`paths.ts` 新增 `resolveOutputImagesDir()`（resolver 111→112）；`mediaRoots`、`ModelRuntimeAPI`、`CapabilityService`、`utilHandler`、`InstallManager`、`Subagent`、`Version`、`ForkedDreamExecutor`、`SessionAccessFacade`、`chat/manager/bootstrap`、`sendMessageFlow`、`StreamPipeline` 共 12 个文件各 1 处迁移；当前全仓 138 文件/221 处，候选 137 文件/137 处，PATH-5 基线同步下调为 137/137。验证：resolver/direct-join/配置/聊天/能力/插件安装回归 **94 pass / 0 fail（670 expect）**；`directJoinGate` 单跑 2 pass / 0 fail（423 expect）；app/infra tsc 0；`lint:arch` 0 error/0 warning、`lint:infra`/`lint:consts` 通过；改动文件 ESLint 0 error。

---

## 4. 双轨/遗留轨治理方案（order-0，关联 #2956/#2939/#2931）

### 4.1 当前问题

- 生产源码（含 client）`legacy/canary/shadow/fallback/deprecated` 原始命中 2864 行/778 文件；
- 其中合理概念（`SessionShadowScanner/Compare` 只读诊断、`ShadowedRuleDetector` 安全、模型 fallback）与**迁移/旧运行时**（`LegacyMigrationBatch`、`FileSystemUnifiedStorage`、`sessionMessagesRead` 等）混放；
- 缺少统一迁移命名空间/目录与“删除完成”定义；旧轨可留在运行时分支中，且 feature flag 可能被用于切换两套实现；
- 历史会话双轨退场（v0.5.0）+ #2931 说明清理仍在途，但需要可执行的分类/退出/门禁。

### 4.2 目标契约

- **禁止运行时双轨**：运行时禁止 legacy fallback/双读双写/shadow compare（只读诊断工具除外，独立目录/命令）；迁移只允许启动边界一次性单向执行；
- **Feature flag 语义**：只允许控制**新能力开关/灰度**，不允许长期 gate 两套实现；能力开关必须有读取方（与 OBS/CFG 门禁协同）；
- **迁移命名空间**：所有迁移/反向导出/兼容代码进入明确 `migration/` 或启动迁移入口，带 owner、到期、删除条件；运行时目录禁止出现旧轨 fallback；
- **分类与清理**：建立 legacy 分类清单（诊断/安全/迁移/旧运行时/待删除）；每项有 owner/退出条件；用门禁禁止新增运行时 legacy fallback。

### 4.3 任务拆分

| 任务 | 内容 | 验收 |
|---|---|---|
| DT-0 分类清单 | 对 778 文件/2864 行按模块分类，标记合理诊断/安全/迁移/旧运行时/待删除；输出可执行清单 | 每项有分类/owner/退出条件；无未分类 |
| DT-1 迁移命名空间 | 将 `LegacyMigrationBatch`、旧 metadata 迁移等移入启动迁移模块/目录；确保只在启动边界运行 | 运行时路径无迁移代码；启动迁移测试通过 |
| DT-2 删除运行时 fallback | 移除 `FileSystemUnifiedStorage`/`sessionMessagesRead` 等旧存储读取/fallback；与 #2931 退役计划对齐 | 无运行时双读/fallback；相关测试改 kernel-only |
| DT-3 feature flag 语义清理 | 禁止 flag 控制 legacy/new 双实现；清死开关/无读取方 flag（与独立发现联动）；保留能力灰度开关 | flag 注册表/读取方一致；死 flag 清理或登记 |
| DT-4 门禁 | CI 检查：运行时代码出现 legacy fallback/canary/shadow dual-write/旧存储路径；迁移目录白名单/到期；负向样例 | 负向样例红；存量分类清单通过 |
| DT-5 退场与验证 | 每个旧轨项目定义“删旧+删 fallback 测试+文档同步”完成标准；用 XLA replay/canonical digest 验证行为一致 | 旧轨删除可验证；回归/XLA 验收通过 |

### 4.4 0.5.0 最小范围

DT-0 分类 + DT-1/2 只处理会话迭代当前要退役的旧存储；DT-4 加门禁禁止新增运行时 fallback；其余旧轨按 owner/到期分批删除，不能以“保留兼容”无限延期。

### 4.5 实施进展（2027-01-02）

- **DT-0 首轮**：新增 `dual-track-legacy-classification-20270102.md`。首轮 TS/TSX 生产源码扫描 3868 行/895 文件；DT-2 删除旧通道桥接后重扫 **3846 行/894 文件**。shadow 残留清零，legacy 主桶 465 进一步拆分为格式兼容（含本轮新增 106）、HTTP 旧客户端 82、工具别名 56、权限规则 8、工具内部兼容 12、旧导入 13、旧 CLI 默认 12、旧路由 11、旧存储 8、旧端点 7，以及 15 个细分/误报子类；legacy-other 67/40 已全部归类（清零）；normal-fallback 2028/465 抽样未见隐藏旧轨，DT-0 首轮清单完成（非逐行审计）。其余桶保持 normal-fallback 2028、ui-visual 478、shadow-observe 338、deprecation 167、security 112、session-surface 69、tool-visibility 65、canary 57、migration-reply 34。
- 关键结论：`legacyMessageImporter`、`replyShadow` 之外，新增真实候选项：`httpLegacy` 旧客户端 API（82 行/61 文件）、`voiceService` 旧端点回退（7/1）、`OAuthStorage` 旧令牌路径（8/1）、`MemoryFileEnvelope` 旧明文格式（5/1）、`executeLegacy` 工具执行路径（2/1）、CLI 默认 `--legacy-repl`（12/6）、StatusFloatBar 旧 store 字段（4/1）；`bridgeLegacyChannels` 未发现调用方。`loopShadow`/`ProactiveShadowLedger`/`permissionShadow`/`builtinModuleShadow` 为显式开关的灰度或只读诊断；`ShadowedRuleDetector`、`officeLegacy`、`sessionMessagesRead` 为安全检测/格式识别/命名误报。
- **DT-2 首项**：删除无调用方 legacy `packages/channels/src/channels/bridge/ChannelBridgeAdapter.ts`（235 行；`bridgeLegacyChannels` 无调用、无 import/barrel/package 导出命中）。删除后复扫 3846 行/894 文件；channels 包 typecheck 0、app tsc 0、`tests/channels` 831 pass / 0 fail；无残留引用。
- **DT-4 首项（门禁）**：新增 `.trae/architecture/dual-track-runtime-baseline.json` 与 `app/tests/gates/legacyRuntimeGate.test.ts`。冻结 9 个已登记运行时 legacy 符号（`httpLegacy` 61 文件/82 次、旧消息导入 2/2 与 4/6、旧语音回退 1/3、OAuth 旧路径 1/3、`executeLegacy` 1/2、`--legacy-repl` 3/4，`bridgeLegacyChannels`/`LegacyChannel` 为 0）；新文件、出现次数增加或零基线符号回潮即失败。验证：gate 3 pass / 0 fail（19 expect，扫描 6091 文件约 0.86s）；app tsc 0；定向 eslint 0；`gateParity` 5 pass、`gateSelfProof` 14 pass。限制：原始文本计数且仅覆盖已登记符号。
- **DT-3 旧 feature 别名清理**：`LEGACY_FLAG_MAP` 14→7，移除 7 个零生产引用旧别名；`FeatureName` 移除 3 个过期基础字面量。核心 `FEATURE_FLAGS` 仍 147，`baseline.deadFlags` 38→45（7 个核心 flag 不再经旧 shim 字符串被计为消费者，保留待 FF-2/DT-3 继续评估）。验证：`legacyFeatureAliases` 1 pass、`featureFlagContract` 16 pass、`featureFlagsGate` 6 pass；app/infra tsc 0；`lint:feature-flags` 147/147；`lint:infra`/`lint:arch` 通过。
- **FF-2 第三批（#2957，DT-3 后续）**：删除 `packages/kernel/src/core/featureFlags.ts` 的 5 个零消费核心 flag（`VOICE_MODE`、`COMMAND_PIPELINE`、`PRO_VIDEO_GENERATION`、`PRO_OFFICE_SUITE`、`PRO_PDCA_FULL`）及 `ENABLE_VOICE` 旧别名映射。保留 `COORDINATOR_MODE`（variant-matrix/文档引用）与 `PRO_SECURITY_SUITE`（安全开关契约引用）。基线 flags 147→142、deadFlags 45→40。
- 验证：featureFlagContract 16 pass（97 expect）、featureFlagsGate 6 pass、legacyFeatureAliases 1 pass；app/kernel tsc 0；`lint:feature-flags` 142/142、dead 40。
- 待续：DT-0 首轮清单已收尾（normal-fallback 抽样完成、legacy-other 清零）；`COORDINATOR_MODE`/`PRO_SECURITY_SUITE` 专题评估保留；DT-1/2/5 尚未实施；未删除其他旧代码。

---

## 5. 独立发现与后续审计（不等用户点名）

| 发现 | 证据 | 处理 |
|---|---|---|
| Feature flag 死配置面 | 默认表 181 个 flag，启发式约 50 个无精确外部引用（含 `PERMISSION_CHECKS`/`SANDBOX` 已确认无读取点；其它需排除变量/映射读取） | 新增 Issue（见本轮）并要求逐项分类：接入/删除/文档化为非运行开关；加“注册-读取方”门禁 |
| Error-handling 存量 | baseline 941 文件；catchTotal 8859 / silent 1830 / reported 5089 / rethrow 519 / structured 465 / ignoreCatch 956 | 新增 Issue：按 owner 分类 silent catch，禁止新增；基线燃烧，不只棘轮 |
| EventBus 多实例 | 事件总线相关生产 264 行/80 文件，含 ChannelEventBus/SessionLifecycleEventBus/InternalEventBus 等例外 | 后续独立审计：区分合理桥接/领域总线 vs 第二事件事实源，补边界清单 |
| 定时器未 unref | setInterval 生产 245 行/218 文件；`timer-unref-baseline.json` 当前为空（正面） | 纳入持续门禁，不新增违规；无需单独 Issue |
| Skip 测试/重复类名 | 本次扫描脚本受限未取得有效统计 | 下一轮补精确扫描与分类；已知有 skipRegistry 门禁，不凭不完整数据下结论 |

> 下一轮主动审计维度（未被用户点名，先取证再决定是否立 Issue）：缓存/索引失效与预算、插件/MCP 边界与权限、进程/子进程/流/timer 生命周期、SQLite/存储表增长与 retention、前端 store 双事实源、模型 Provider 适配重复、更新/迁移/版本门禁、Dev docs 等本地资料入库治理。

---

## 6. 0.5.0 执行顺序与并行协调

1. **先冻结/协调**：当前会话系统迭代活跃（大量 session 文件/`state-literal-baseline.json` 未提交）；不要在会话迭代未收口时并发改共享基线与 session handler。
2. **0.5.0 最小切片**：
   - 日志：LOG-0/1/2/5（统一 sink/审计 adapter/禁止新增直接写日志）；
   - 可观测：OBS-0/1/2 门禁（阈值/健康单源 + registry 注册门禁）；
   - 路径：PATH-0/1/3/5（owner 表 + typed API + 运行时旧 fallback 收口 + 门禁）；
   - 双轨：DT-0/1/4（分类 + 迁移命名空间 + 禁止新增运行时 fallback）；
   - 独立发现：feature flag 死配置 + error-handling baseline 治理。
3. **后续 milestone**：全量日志审计迁移、文件型指标迁移、303 处直接路径拼接迁移、旧轨存量清理按 owner/基线分批燃烧。
4. **验收**：每项以负向门禁（第二实现/绕过/fallback 必红）+ 测试/读数证明；不把“新模块上线”当作完成，必须以旧路径删除/基线下降为准；XLA Harness 作为只读验证，不并入运行时。

---

## 7. LOG-2/LOG-3 审计日志 sink 登记与门禁进展（2027-01-02，#2944）

- 新增 `.trae/architecture/audit-log-sink-registry.json`：自动扫描生产源码的 `*AuditLogger.ts(x)`，当前登记 **5 个 AuditLogger 实现**：
  - `app/src/commands/framework/CommandAuditLogger.ts`（内存 ring，maxEntries=10000，无直接文件写入）；
  - `packages/infra/src/security/SecurityAuditLogger.ts`（`security-audit.log`，10MB × 10 份，阈值引用 `LOG_RETENTION_POLICY`）；
  - `packages/office/src/office/doc/audit/OfficeAuditLogger.ts`（按日 JSONL，无自动时间清理，待 owner 接入 retention）；
  - `packages/office-doc/src/office-doc/audit/OfficeAuditLogger.ts`（与 office 包同源重复，`duplicateOf` 已登记）；
  - `packages/knowledge/src/knowledge/KnowledgeAuditLogger.ts`（`data/knowledge-audit.log`，`rotateJsonlFileIfNeeded` + retention/maxBytes）。
  - 每个 sink 登记 `symbol` / `owner` / `purpose` / `format` / `storage` / `rotation` / `retention` / `redaction` / `query`，`duplicateOf` 必须指向已登记实现。
- 新增负向门禁 `app/tests/gates/auditLogSinkRegistry.test.ts`：
  - 扫描全部生产 `*AuditLogger.ts(x)`，**未登记即失败**；契约字段缺失、登记文件不存在、`duplicateOf` 悬空均失败；
  - 核对 `.trae/architecture/direct-file-write-sinks-baseline.json` 每条 `file/owner/reason` 完整；
  - 负向自证：新增 `packages/x/src/FooAuditLogger.ts` 未登记必报；
  - 运行结果：**2 pass / 0 fail（129 expects）**。
- 验证：`bun test tests/gates/auditLogSinkRegistry.test.ts` 通过；应用 ESLint 对测试 `--fix` 通过。
- 边界（本 issue 保持开启）：
  - 本轮完成 LOG-2/LOG-3 的分类登记与新增门禁；直接文件写入仍由 `direct-file-write-sinks-baseline.json` 冻结（只减不增）；
  - LOG-1/LOG-2 的统一 sink/audit adapter 收敛、LOG-3 其余存量直接写入迁移，以及 LOG-4 其余 sink 的轮转/保留/查询收口仍待推进；
  - 两份 `OfficeAuditLogger` 尚未合并，仅登记为 `duplicateOf` 关系。
- **LOG-3 首批（2027-01-02）**：`SlowOperationDetector` 不再直接写 `slow_operations.log`，统一走 Logger；直接文件写入基线降至 **23（13 log-audit-sink + 10 data-write）**；`directFileWriteSinks` 2 pass / 0 fail（98 expect）。
