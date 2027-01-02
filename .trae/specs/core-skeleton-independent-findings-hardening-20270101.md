# 核心骨架独立发现硬化方案（第二轮主动审计，2027-01-01）

- 状态：🚧 进行中（2027-01-02：FF-3 消费方门禁/基线已存在；FF-2 首批删除 28 个零外部引用死 flag、第二批再删 3 个仅文档引用死 flag，`FEATURE_FLAGS` 178→142、基线 181→142、无消费方 deadFlags 70→38→45→40→9（DT-3 移除 7 个旧别名后口径修正，FF-2 再删 5 个核心死 flag）；TS-0/TS-1 清理已删除测试的过期 skip 登记，`skipRegistry` 门禁恢复通过、无条件 skip 位点为 0，TS-2/TS-3 为 29 条条件 skip 登记补 owner/reviewBy 并门禁必填；EH-2 下调 error-handling 基线 silent 1701→1311（含 mainRuntimeGuard 8 处 + initDeferredPrefetches 15 处 + MemoryStore 7 处 + MediaCache 8 处 catch 显式归类 + *Logger 扫描误报修复 + SnapshotStorage / LinuxAdapter 各 9 处、EmailReader 两份各 9 处、MacAdapter / TeamMemorySyncService 各 8 处、externalDeps / SessionLock / WebSearchTool 各 7 处、BootPipelineIntegrator / STTTestPage / FileOperationTracker / GitFilesystem / chatService / skillStore 各 6 处、ProviderManager / ConsolidationLock / ConfigManager / QQChannel 各 5 处、sqlite3 2 处归类 + Node callback / 统一错误响应 / 前端提示与失败集合 / 日志 helper 判据）、门禁通过；DC-0 48 组同名导出类初部分类落地（5 同包 + 28 office 同源候选 + 15 跨领域），DC-3 同包重复导出类棘轮门禁落地（5 组基线）；ST-0/ST-1 首版清单落地（top 12 表 retention 状态/缺口）；ST-2 备份恢复演练测试落地（真实 SQLite 临时库）；ST-4 闭环（日志轮转/保留与 FTS shard 已核对；旧 shard 实现已移除、无孤儿清理对象）；ST-5 analytics 保留清理 start/skip/fail/complete 事件落地；其余 ST/DC/TS/EH 与日志/可观测/路径/双轨仍待推进）
- 来源：`core-skeleton-audit-supplement-2-20270101.md`、用户要求主动发现并统一治理
- 关联 Issue：数据/保留 #2960、重复类 #2961、skip #2962、feature flag #2957、错误处理 #2958；规则/文档 #2964/#2965；dev_docs #2959；废弃 #2963

---

## 1. 运行时数据与 Retention（#2960）

### 证据

- `app.db` 398.02MB / 108 表；Top：`llm_call_records` 282,672、`skill_usage_records` 155,622、`task_audit_log` 59,593、`kg_edges` 32,069、`kg_lineage` 30,999、`model_usage_logs` 25,986、`query_logs` 24,068、`file_files` 19,977、`cost_records` 9,256、`goal_metrics` 9,217、`approval_audit_log` 7,771、`loop_runs` 5,053、`usage_records` 4,922；
- 多份 `app.db.bak-*`（约 86/289/389/381/329/343MB）和 `backups/app/app-*.db` 3 份各 398MB；`semantic-index/index.jsonl` 768.9MB；`traces/trace_2027-01-01.jsonl` 622.8MB；`transcripts/...jsonl` 37.8MB；多份 10–18MB app.log/security-audit.log；`knowledge/metrics.jsonl` 7.1MB；FTS shards 单会话 45.4MB；
- 26 个显式 CREATE TABLE 名中 18 个未命中直接 delete/retention 模式（启发式，需核实通用清理）。

### 方案

| 任务 | 内容 | 验收 |
|---|---|---|
| ST-0 数据目录 owner/retention 清单 | 列出 data 下 DB/备份/索引/轨迹/日志/FTS/session-kernel 等每类路径的 owner、scope、retention、备份/清理/压缩入口；与 #2946 StorageLayout 对齐 | 无未登记数据类；每类有 owner/retention |
| ST-1 SQLite 大表策略 | 为 `llm_call_records`/`skill_usage_records`/`task_audit_log`/`model_usage_logs`/`query_logs`/`approval_audit_log`/usage 等确定归档/汇总/删除窗口、索引保留与 VACUUM/备份协调；避免误删审计必需数据 | 表级 retention 策略与执行任务；行数/体积受控；审计字段仍可追溯 |
| ST-2 备份去重/轮转 | `.bak-*` 与 `backups/app` 分治：保留最近 N 份/恢复窗口，清理过期（先确认恢复窗口）；避免每次备份整库无限堆积 | 备份总量/上限/轮转验证；恢复演练通过 |
| ST-3 索引/轨迹/转录保留 | semantic-index、traces、transcripts、otel-traces、session-kernel 事件日志按 owner 设保留/压缩/清理；清理不得破坏回放/检索 | 保留策略执行与诊断可见；删除不影响 XLA replay/搜索 |
| ST-4 日志/FTS 保留 | 统一 app.log/security-audit.log 轮转/保留与 FTS shard 孤儿清理；与日志方案 #2944 联动 | 日志总量受限；FTS 孤儿/旧 shard 有清理 |
| ST-5 诊断/预算/门禁 | 数据目录体积/最大文件/备份数纳入监测与告警；超预算阻断/提示；清理任务可观测（开始/跳过/失败/完成） | 健康报告可见；预算测试；清理事件可追踪 |
| ST-6 安全与回滚 | 清理仅针对可重建/过期数据；用户数据/会话保留优先；提供 dry-run/确认与回滚说明 | dry-run 测试；无误删；文档同步 |

**0.5.0 最小切片**：ST-0 清单 + ST-2 备份轮转 + ST-4 日志/FTS 保留 + ST-5 诊断预算；ST-1/ST-3 分批按表/目录执行，先只加监控不贸然删除。

- 实施进展（2027-01-02，ST-5 小批）：`app/src/bootstrap/analyticsRetentionBootstrap.ts` 的 `runAnalyticsRetentionCleanup` 补齐结构化 `phase` 事件：`start`（开始，含 retentionDays/cutoffMs）、`skip`（无过期行，reason=no_expired_rows）、`fail`（query_logs/model_usage_logs 失败及最终含失败收口，带 store/error）、`complete`（有删除时完成计数）；启动后首轮与每 6h 清理均可追踪。未改变清理语义。验证：app tsc 0、env-access/arch 通过。ST-0 清单、ST-2 备份轮转、ST-4 日志/FTS 保留仍待续。

- 实施进展（2027-01-02，ST-0 首轮）：新增 `data-retention-inventory-20270102.md`，覆盖 `report-data-retention.ts` 的 9 个类别与 ArtifactRetention 白名单（app.db、backups、traces、checkpoints、snapshots、otel-traces、logs、security-logs、session-kernel、tool-results/run-logs、plans、eventloop-blocks、inbox 终态行），标注 owner/retention/入口；明确 semantic-index（仅手动清理）、旧 transcripts/fts-index（当前 0 文件）、项目 DB、其余 data 目录与 app.db 表级清单为待补缺口。验证：只读诊断脚本跑通，清单已提交（无行为变更）。

- 实施进展（2027-01-02，ST-1 首版）：新增 `data-retention-tables-st1-20270102.md`（只读盘点，无删除）。`model_usage_logs`/`query_logs` 已有 30 天定时清理；`llm_call_records`（283,354 行）与 `skill_usage_records`（157,144）仅有内存/租户清理，无表级年龄保留；`task_audit_log`（59,604）明确保留审计；`kg_edges`/`kg_lineage`、`goal_metrics` 无年龄保留；`file_files` 的 `FileCleanupService` 与 `cost_records` 的 `pruneOrphanSessions` 有方法但无生产调用方。所有缺口均未删除，待 owner/窗口/归档与回滚方案确认。

- 实施进展（2027-01-02，ST-2 恢复演练）：新增 `app/tests/infra/backupManagerRestore.test.ts`（真实 SQLite 临时库）：`backupDatabase` → 修改数据 → `restore` 回到备份时点；无可用备份时返回失败且不覆盖当前库。验证：restore 测试 2 pass / 0 fail、既有 `backupManagerRetention` 2 pass / 0 fail；app tsc 0。未对真实生产库执行恢复。

- 实施进展（2027-01-02，ST-4 与 LOG-4 联动小批）：`packages/infra/src/security/SecurityAuditLogger.ts` 的默认轮转参数改为引用 `LOG_RETENTION_POLICY.maxFileSizeBytes` / `maxRotatedFiles`（保持 10MB / 10 份）；`app/tests/security/securityAuditLoggerRotation.test.ts` 新增默认阈值/保留数测试（10MB 文件触发轮转、保留 10 份并删除最旧），rotation 测试 3 pass / 0 fail（6 expect）；app/infra tsc 0；定向 eslint 0 error。FTS shard 闭环见下条；app.log 清理与安全审计轮转已有既有测试覆盖。
- 实施进展（2027-01-02，ST-4 闭环）：日志侧：`app/tests/session/artifactRetention.test.ts` 已有 logs 用例（只删 `app.log.<时间戳>`、活跃 `app.log` 永不删，覆盖 otel/tool-results 等），`ArtifactRetention` 使用 `LOG_RETENTION_POLICY.retentionDays`/总量预算；安全审计侧：`SecurityAuditLogger` 10MB×10 轮转、默认参数引用 `LOG_RETENTION_POLICY`，rotation 测试 3 pass / 0 fail。FTS 侧：全仓 tracked FTS 相关文件仅剩 `ftsTypes.ts` 与历史 spec；无 `FTSIndexStore`/`FTS5SearchEngine` 文件、无 `shards/`/`fts-index` 生产读写，`SessionGateway.searchMessagesFTSWithMeta` 与 `SessionMessageSearchProjection` 的 `skippedShards` 恒 0（经 kernel hook/projection）；旧 `transcripts/fts-index` 已于 `tenantPurge` 旧链清理说明中标注。结论：ST-4 日志/FTS 保留闭环，FTS shard 孤儿清理无当前对象；文件 FTS 虚拟表（`file_files_fts`）归 ST-1 表级 retention，不在 shard 范围。

---

## 2. 重复导出类名与多实现清理（#2961）

### 证据

生产源码扫描 **61 个重复 `export class` 名称**，Top：
- `CommandManager`×3、`PerformanceAnalyzer`×3；
- `SessionMemoryManager`、`ExitHandler`、`UserContextService`、`KeybindingManager`、`HeartbeatManager`、`ToolManager`、`FileTypeDetector`、`DenialTracker`、`ConfigValidator`、`ConfigMerger`、`CacheManager`、`MemoryCache`、`PerformanceMonitor`、`PerformanceTimer`、`ContextEngine`、`HookExecutor`、`MemoryStorage`、`SessionCache`、`HeartbeatMonitor`、`CircuitBreaker`、`UnifiedSearchService`、`StreamingContextScrubber`、`OTelTracing`、`InputValidator`、`ResourceManager`、`AppError` 等 ×2；
- `office`/`office-calendar`/`office-doc` 多组同名类（`AIScheduleIndex`、`CalendarError`、`CalendarMerger`、`CalendarTool` 等）。

### 方案

| 任务 | 内容 | 验收 |
|---|---|---|
| DC-0 分类 | 61 组逐一分类：合理领域隔离（改名/命名空间）/ 旧包残留（删）/ 重复实现（合并）/ 兼容 re-export（收敛到单一实现）；标注消费者/owner | 61 组全部分类；无未处理组 |
| DC-1 高重复包清理 | 优先 `infra/performance` vs `infra/utils/{performance,cache,config}`、`config` vs `utils/config`、`office` vs `office-calendar`/`office-doc`；避免误删迁移/历史入口，按 CD01–CD09 | 目标组清理或改名；测试/引用通过 |
| DC-2 app/mcp/client 同名 | `CommandManager`×3、`ToolManager`、`ExitHandler`、`UserContextService`、`SessionMemoryManager` 等确认是否历史残留/领域隔离 | 无未解释同名实现；命名明确 |
| DC-3 门禁 | 新增同名导出类必须登记理由；同一 package/相邻 domain 重复导出类禁止（或白名单带 owner/到期）；负向自证 | 新同名导出类门禁必红；存量清单可追踪 |
| DC-4 验收 | 重复类清单数量下降；行为/测试/typecheck 不回归；与 #2955 基线治理联动 | 清点下降；门禁通过 |

- 实施进展（2027-01-02）：生产源码口径扫描 `app/src` + `client/src` + `packages/*/src`（排除 tests/specs、`__tests__`、`.d.ts`、注释）共 6092 文件，检出 **48 组同名导出类**；其中 **5 组同包重复**（`KeybindingManager`、`ToolManager`、`ErrorBoundary`、`PerformanceAnalyzer`、`CacheManager`）冻结到 `.trae/architecture/duplicate-export-classes-baseline.json`（含 owner/reviewBy/reason），其余 43 组为跨包同名、暂按领域隔离。新增 `app/tests/gates/duplicateExportClasses.test.ts`：同包新增同名导出类必红（含合成负向自证与基线元数据校验）；`bun test tests/gates/duplicateExportClasses.test.ts` → 2 pass / 0 fail、app tsc 0。待续：DC-0 全量 48 组分类、DC-1 清理 5 组同包重复、DC-4 基线逐项下降。

- 实施进展（2027-01-02，DC-0 初部分类）：新增 `duplicate-export-classification-20270102.md`，覆盖全部 48 组：同包 5 组逐组处置（PerformanceAnalyzer 旧实现待迁移、CacheManager 待合并、KeybindingManager V1/V2、ToolManager 兼容包装、ErrorBoundary UI 域隔离）；office 系列 28 组跨包同源候选（calendar 6 / doc 16 / mail 6，DC-1 逐组比对）；跨领域 15 组待 DC-2 复核。未改代码；DC-1/DC-4 仍待执行。

---

## 3. Skip 测试治理（#2962）

- 证据：`.skip(` 29 行/10 文件（含登记样例）；`.skipIf(` 38 行/17 文件；无条件 skip 例 `app/tests/query/CompactionIntegration.test.ts` 7 个 `test.skip`、`app/tests/performance/benchmark.test.ts` `describe.skip('OAuth 认证')`；`skipRegistry` 有 S1/S2/S3 门禁但允许长期登记。
- 任务：TS-0 逐项确认失效原因（缺依赖/平台/历史性能/未实现）；TS-1 修复并恢复执行，或替换为明确条件 skip/删除测试；TS-2 `skipRegistry` 增加 owner/到期/原因；TS-3 门禁禁止无 owner/无到期无条件 skip；TS-4 验收：无条件 skip 清单闭环，门禁通过且存量下降。
- 实施进展（2027-01-02）：`skipRegistry` 失败根因是 `app/tests/session/deleteSessionTrashRetry.test.ts` 已随旧存储清理提交 `3cab39b9fc` 删除，但登记表仍保留该条目；移除过期条目后门禁 11 pass / 0 fail（高风险 3 项元数据齐全且均非阻断，其余 26 条为 env/platform 条件 skip）。全仓无条件 `it/describe/test.skip(` 位点为 0。待续：为剩余条件 skip 条目补 owner/到期元数据并扩展 TS-3 门禁。
- 实施进展（2027-01-02，TS-2/TS-3）：为全部 29 条条件 skip 登记补充 `owner`（责任模块）与 `reviewBy`（复审到期日 `2027-06-30`）；`SkipEntry` 增加 `reviewBy`，门禁新增 `metadataViolations` 校验（owner 必填、reviewBy 必填且为合法 ISO 日期）与负向自证。验证：`bun test tests/gates/skipRegistry.test.ts` → **13 pass / 0 fail**（75 expect）；app tsc 0。到期强制复核（`reviewBy` 过期阻断）仍待后续接入。

---

## 4. Feature flag 死配置治理（#2957）

- 证据：`packages/kernel/src/core/featureFlags.ts` 默认表 181 个 flag；按“除定义/测试外无精确引用”启发式约 50 个疑似无读取方（含已文档化的 `PERMISSION_CHECKS`/`SANDBOX`；其它需排除变量/映射式读取）。
- 任务：FF-0 精确消费方映射（含 `feature(...)`、env 映射、字符串/变量 key）；FF-1 逐项分类有效/映射读取/废弃/待接入；FF-2 删除死 flag，同步安全开关表/project_rules/env 文档/lint:doc-code；FF-3 `注册-消费方` 门禁（新增 flag 必须有读取方或明确登记理由）；FF-4 与测试/README/defaults 同步；验收：181 项有结论，无死开关，门禁负向自证。
- 实施进展（2027-01-02）：FF-3 门禁 + 基线已落地（`scripts/lint-feature-flags.ts`、`.trae/architecture/feature-flag-consumer-baseline.json`、`app/tests/gates/featureFlagsGate.test.ts`）；FF-2 首批按精确引用扫描删除 28 个“默认表定义外零引用”死 flag（通道 8 项、KAIROS 2 项、LOOP 5 项、调试/测试/监控类等，清单见提交 diff），并清理因此变空的注释分区；同步基线后用 `lint:feature-flags --update --reason` 刷新为 flags 150 / deadFlags 41（旧基线含 3 个此前 CFG-3 已删别名，一并同步）。验证：`lint:feature-flags` ✅、`featureFlagsGate.test.ts` + `featureFlagContract.test.ts` 22 pass / 0 fail、app tsc 0、`lint:doc-code`/`lint:env-access`/`lint:arch`/`lint:infra` 通过。剩余 41 个 dead flag（部分有内部映射/测试/文档引用）需逐项分类后继续清理（FF-0/FF-2 待续）。
- 实施进展（2027-01-02，FF-2 第二批）：删除 `ENABLE_ADVANCED_COMMANDS`、`ENABLE_CACHE`（仅 `app/docs/CORE_MODULES.md` 提及）与 `SIMPLE_MODE`（仅历史 env 改名注释提及）；同步移除文档条目与空的“开发调试”分区。基线刷新：flags 150→**147**，deadFlags 41→**38**。验证：`lint:feature-flags` ✅（默认 147 / 基线 147 / dead 38）、featureFlagsGate + featureFlagContract 22 pass / 0 fail、app tsc 0、`lint:doc-code` ✅。剩余 38 个 dead flag 待逐项分类。
- 实施进展（2027-01-02，DT-3 旧 feature 别名清理）：`packages/infra/src/featureflags/index.ts` 的 `LEGACY_FLAG_MAP` 14→7，移除 7 个零生产引用别名（COORDINATOR_MODE/VOICE_MODE/COMMAND_PIPELINE/PRO_VIDEO_GENERATION/PRO_OFFICE_SUITE/PRO_PDCA_FULL/PRO_SECURITY_SUITE），保留 7 个仍有消费者的别名；`types.ts` 的 `FeatureName` 移除 3 个过期基础字面量；新增 `app/tests/config/legacyFeatureAliases.test.ts`。基线刷新：flags 仍 147，deadFlags 38→45（7 个核心 flag 不再经由旧 shim 字符串被误计为消费者；`PRO_SECURITY_SUITE` 仍为核心安全开关契约引用，保留待评估）。验证：alias 1 pass、featureFlagContract 16 pass（97 expect）、featureFlagsGate 6 pass；app/infra tsc 0；`lint:feature-flags` 147/147、dead 45；`lint:infra`/`lint:arch` 通过。
- 实施进展（2027-01-02，FF-2 第三批）：在 DT-3 别名清理后删除 `packages/kernel/src/core/featureFlags.ts` 的 5 个零消费核心 flag（`VOICE_MODE`、`COMMAND_PIPELINE`、`PRO_VIDEO_GENERATION`、`PRO_OFFICE_SUITE`、`PRO_PDCA_FULL`）及 `ENABLE_VOICE: 'VOICE_MODE'` 旧别名映射；保留 `COORDINATOR_MODE`（`app/scripts/variant-matrix.ts` 与变体能力矩阵文档引用）与 `PRO_SECURITY_SUITE`（`SAFETY_SWITCHES`/`project_rules.md` 安全契约）以免误删。基线刷新：flags 147→**142**、deadFlags 45→**40**。验证：featureFlagContract 16 pass（97 expect）、featureFlagsGate 6 pass、legacyFeatureAliases 1 pass；app/kernel tsc 0；`lint:feature-flags` 142/142、dead 40。
- 实施进展（2027-01-02，FF-0/FF-3 动态工具映射口径修正）：`scripts/lint-feature-flags.ts` 新增读取 `TOOL_FLAG_MAP` 目标 flag 并计为消费方（`ToolFeatureFlags` 遍历 `TOOL_FLAG_KEYS` 后经 `getToolFlag` 动态消费；定义文件整体被排除扫描导致误报）。`featureFlagsGate` 新增 `TOOL_FLAG_MAP` 目标视为消费方的正向用例（7 pass / 0 fail，15 expect）。基线刷新：flags 维持 **142**、deadFlags **40→9**；剩余 9 个为 `CLOUD_ACCOUNT`、`CLOUD_SYNC`（测试断言默认关闭）、`COORDINATOR_MODE`/`MCP_SYSTEM`（variant-matrix）、`FEATURE_CHANNELS`（渠道抽取计划保留）、`MODEL_FALLBACK_ON_LOOP`（灰度未接线）、`PRO_SECURITY_SUITE`/`SECURITY_AUDIT`/`SECURITY_SCAN`（安全开关契约），不能按字符串盲删。验证：featureFlagsGate 7 pass、featureFlagContract 16 pass（97 expect）、scripts tsc 0、lint:scripts 0、`lint:feature-flags` 142/142 dead 9。
- 实施进展（2027-01-02，FF-2/FF-4 收口）：新增无消费方存量 flag 登记 `.trae/architecture/feature-flag-dead-registry.json`（9 项全部带 owner/reason/reviewBy=2027-06-30：云账号/云同步预留、variant-matrix 声明、渠道总开关遗留、未接线灰度、安全开关契约）；`lint-feature-flags` 门禁校验登记完整性、字段非空与到期阻断，`featureFlagsGate` 新增缺登记 / 已到期 / 登记文件缺失负向用例；真实仓库 `lint:feature-flags` 142/142 dead 9 全部有登记，featureFlagsGate + featureFlagContract + cloudAccountFlags 28 pass / 0 fail。FF-0..FF-4 完成。

---

## 5. Error-handling 基线治理（#2958）

- 证据：`.trae/architecture/error-handling-baseline.json` 941 文件；`catchTotal=8859`、`silent=1830`、`reported=5089`、`rethrow=519`、`structured=465`、`ignoreCatch=956`；Top silent 含 `DiagnosticService`、`initDeferredPrefetches`、`SettingsPage`、`MemoryStore`、`SnapshotStorage`、`LinuxAdapter`、`EmailReader` 等。
- 任务：EH-0 按 owner/模块分类 silent catch（应传播/统一 handleError/需 `@ignore-catch` 理由/删除代码）；EH-1 关键路径接入统一 Logger/错误指标（与 #2944/#2945）；EH-2 基线只减不增、设 owner/到期；EH-3 门禁禁止新增 silent catch，例外/`@ignore-catch` 必须带理由；EH-4 验收：silent 文件/数量下降，关键路径可归因，基线有 owner/到期。
- 实施进展（2027-01-02）：`lint:error-handling:check` 通过；当前 silent catch 合计 **1677**（低于基线 1701）⇒ 按门禁提示执行 `lint:error-handling:baseline` 下调基线至 1677（files 879，catchTotal 8290 / reported 4752 / rethrow 493 / structured 431 / ignoreCatch 937），锁定存量下降 24；`check` 现为 current=baseline 且 exit 0。现存门禁已覆盖“新增 silent catch 必红”；待续：EH-0/EH-1 的 owner/模块分类与关键路径接入 Logger/指标，EH-2 基线 owner/到期字段，EH-3 例外理由校验扩展。
- 实施进展（2027-01-02，EH-0/EH-1）：对 `app/src/mainRuntimeGuard.ts` 的 8 处静默 catch 显式归类并补 `@ignore-catch` 理由（非致命 chcp/stdout 标题写入、进程已死亡的 kill 探测、锁文件 stat/读取失败不影响启动、ContextManager.destroy 失败不阻塞退出、退出排空只读探针失败按无在飞流/0 条处理、CoreAPI 未就绪无在飞回复）——不改行为；silent 合计 1677→**1669**，files 879→878，基线再次下调至 1669 并通过 `check`（current=baseline=1669，exit 0）。其余 silent catch 继续按 owner/模块分类。

- 实施进展（2027-01-02，EH-0/EH-1）：对 `app/src/entrypoints/initDeferredPrefetches.ts` 的 15 处静默 catch 显式归类并补 `@ignore-catch` 理由（延迟预取 best-effort 模块加载失败、governance 配置加载失败、早期 CoreAPI 未就绪、记忆心跳动作/初始化失败、孤儿边清理失败下次重试、更新检查失败），不改行为；silent 合计 1669→**1654**，files 878→877，基线下调至 1654 并通过 `check`（current=baseline=1654，exit 0）。

- 实施进展（2027-01-02，EH-0/EH-1）：对 `packages/infra/src/memory/stores/MemoryStore.ts` 的 7 处静默 catch 补 `@ignore-catch` 理由（损坏向量 JSON 返回 null、向量库打开失败由打开路径处理/close 幂等、sessions 目录不存在、候选文件不存在跳过、缓存路径失效重查、stat 失败跳过副本、文件 stat 失败返回 null）；不改行为。silent 合计 1654→**1647**，files 877 不变（该文件仍有其他 catch 已上报），基线下调至 1647，`check` current=baseline=1647 exit 0。

- 实施进展（2027-01-02，EH 扫描口径修复）：`scripts/lint-error-handling.ts` 的 `LOG_ENTRY` 由仅匹配 `logger|console|log` 扩展为同时识别 `*Logger` 变量（如 `storeLogger.warn(`），并新增 `reported-prefixed-logger` 自证用例；避免真实已上报 catch 被误判为 silent。重新扫描 silent **1647→1634**，files **877→873**，基线同步下调并通过 `check`（current=baseline=1634，exit 0）；`typecheck:scripts`、`typecheck:root-scripts`、`lint:scripts` 均通过。

- 实施进展（2027-01-02，EH-0/EH-1）：对 `packages/channels/src/channels/cache/MediaCache.ts` 的缓存容错 catch 加 `@ignore-catch` 理由（磁盘缓存不可用/权限/IO、命中探测失败按未命中、缓存文件/目录不存在、stat 失败跳过文件、读取/解析元数据失败返回 null、目录不可读用量按 0）；silent 合计 1634→**1626**，files 873→872，基线下调至 1626，`check` current=baseline=1626 exit 0。

- 实施进展（2027-01-02，EH 扫描口径再修复）：`scripts/lint-error-handling.ts` 新增 `STRUCTURED_RESULT_WRITER`，识别 `addResult/recordResult/addDiagnostic/pushResult` 且对象含 `name/message/level/status` 的结构化结果写入；新增 `structured-result-writer` 与 `silent-result-without-structured-object` 正反自证。`DiagnosticsService` 的 11 处 catch 实为 `this.addResult({ name, level, message })` 结构化诊断误报，另 1 处真实 `return null` 探测降级仍保留 silent。silent **1626→1615**（files 872 不变），基线下调至 1615，`check` current=baseline=1615 exit 0；`errorHandlingGate` 8 pass / 0 fail、scripts tsc 0、`lint:scripts` 通过。
- 实施进展（2027-01-02，EH 扫描结构性结果再扩展）：`STRUCTURED_RETURN` 增加 `errors`/`valid:false`，新增 `STRUCTURED_PUSH` 识别 catch 中 `.push({ error|errors|severity|ok:false|success:false|valid:false })` 的结构化失败项；新增 `structured-push-failure`、`structured-valid-false-return`、`silent-push-without-structured-object` 正反自证。消除 32 处 catch 的结构化结果误报（如 modelBulk/modelConfigTransfer/modelDiagnostics/LlamaModelsDirGuard）。silent **1615→1583**（files **872→858**），基线下调至 1583，`check` current=baseline=1583 exit 0；`errorHandlingGate` 8 pass / 0 fail、scripts tsc 0、`lint:scripts` 通过。
- 实施进展（2027-01-02，EH-0 真实 silent catch）：`app/src/ai/local/llama/HardwareDetector.ts` 7 处 best-effort 硬件探测 catch 补 `@ignore-catch` 理由（CPU 核心数失败默认 4、nvidia-smi 探测失败继续、GPU 内存查询失败继续、nvidia-smi 非 NVIDIA 继续 lspci、lspci 不可用 CPU 降级、外部命令探测失败继续、运行时库探测失败按未安装）；silent **1583→1576**（files **858→857**），基线下调至 1576，`check` current=baseline=1576 exit 0；`errorHandlingGate` 8 pass / 0 fail、app tsc 0、定向 eslint 0。
- 实施进展（2027-01-02，EH-0 真实 silent catch）：`client/src/components/views/SettingsPage.tsx` 12 处 UI best-effort catch 补 `@ignore-catch` 理由（localStorage 读写回退、数据/项目目录配置读取失败保持当前状态、体积预估失败置空、后端端口/状态读取失败回退、Tauri 不可用忽略）；行为不变。silent **1576→1564**（files **857→856**），基线下调至 1564，`check` current=baseline=1564 exit 0；`errorHandlingGate` 8 pass / 0 fail、app tsc 0、client typecheck 0（client 文件不在 app ESLint base path 内）。
- 实施进展（2027-01-02，EH-0 真实 silent catch）：`packages/service/src/services/voice/services/audioPlayer.ts` 7 处 best-effort catch 补 `@ignore-catch` 理由（播放进程终止失败继续清理、状态/错误/完成回调抛错不影响主流程、临时音频文件与临时目录清理失败忽略、kill 失败忽略）；第 225 行 catch 会 rethrow，保持非 silent。silent **1564→1557**（files **856→855**），基线下调至 1557，`check` current=baseline=1557 exit 0；`errorHandlingGate` 8 pass / 0 fail、app tsc 0、service typecheck 0、audio 播放测试 11 pass / 0 fail、定向 eslint 0 errors。
- 实施进展（2027-01-02，EH-0 真实 silent catch）：`packages/service/src/services/voice/services/streamSTTProvider.ts` 9 处 best-effort catch 补 `@ignore-catch` 理由（动态 WebSocket 回退、消息 JSON 解析失败返回 null、探测清理 close、探测失败返回不可用、已关闭/连接中 close 忽略、transcript/error/end 回调异常隔离）；silent **1557→1548**（files **855→854**），基线下调至 1548，`check` current=baseline=1548 exit 0；`errorHandlingGate` 8 pass / 0 fail、app tsc 0、service typecheck 0、定向 eslint 0 errors。voice 测试 487 pass / 1 fail（`recorderPowerShellFallbackCleanup.test.ts` 的 PowerShell 回退 started=false，孤立复跑同样失败，与本轮仅注释改动无关）。
- 实施进展（2027-01-02，EH-0 真实 silent catch）：`packages/infra/src/security/rollback/SnapshotStorage.ts` 9 处 best-effort catch 补 `@ignore-catch` 理由（动态加载 resolver 失败回落默认目录、备份读取/缺失按无处理、备份 stat 失败不计入总量、空目录清理失败忽略、快照目录不可读返回空列表、索引缺失/损坏以空索引重建、跳过不可读会话目录、总量读取失败按 0）；3 处已有日志的 catch 保持 reported。silent **1548→1539**（files **854→853**，ignoreCatch **1003→1012**），基线下调至 1539，`check` current=baseline=1539 exit 0；`snapshotQuota` 6 pass / 0 fail、`errorHandlingGate` 8 pass / 0 fail、app/infra tsc 0、定向 eslint 0 errors（11 个既有 unused warning）。
- 实施进展（2027-01-02，EH-0 真实 silent catch）：`packages/infra/src/utils/computerUse/LinuxAdapter.ts` 9 处 best-effort catch 补 `@ignore-catch` 理由（xrandr 显示器几何/列表降级、截图 identify 尺寸占位、主剪贴板读取失败回退 primary、窗口名/PID 探测失败占位、前台窗口探测失败返回 null、xdg-open 失败回退直接执行、窗口激活失败返回 false）；嵌套/已上报 catch 保持原分类，行为不变。silent **1539→1530**（files **853→852**，ignoreCatch **1012→1021**），基线下调至 1530，`check` current=baseline=1530 exit 0；`computerUseInputSafety`/`computerUseTool` 19 pass / 0 fail（76 expect）、`errorHandlingGate` 8 pass / 0 fail、infra tsc 0、定向 eslint 0 errors（2 个既有 unused warning）。
- 实施进展（2027-01-02，EH-0 真实 silent catch）：`packages/office/src/office/email/EmailReader.ts` 与 `packages/office-mail/src/office-mail/email/EmailReader.ts` 同源两份各 9 处 finally 连接清理 catch 补 `@ignore-catch` 理由（收件箱/搜索 close、标记已读/删除/详情/附件 logout 与 close 失败忽略）；两份文件哈希保持一致，其余已上报/重抛 catch 不变。silent **1530→1512**（files **852→850**，ignoreCatch **1021→1039**），基线下调至 1512，`check` current=baseline=1512 exit 0；mail 测试 49 pass / 0 fail（202 expect）、`errorHandlingGate` 8 pass / 0 fail、app tsc 0、两份定向 eslint 0 errors（各 7 个既有 warning）。
- 实施进展（2027-01-02，EH-0 真实 silent catch）：`packages/infra/src/utils/computerUse/MacAdapter.ts` 8 处 best-effort catch 补 `@ignore-catch` 理由（AppleScript 截图解析回退 screencapture、sips 尺寸占位、主显示器/列表 JSON 解析失败降级、pbpaste 读取失败按空、前台应用探测失败返回 null、open 启动失败返回 false、按应用名激活失败回退 bundle identifier）；3 处重抛保持 rethrow，行为不变。silent **1512→1504**（files **850→849**，ignoreCatch **1039→1047**），基线下调至 1504，`check` current=baseline=1504 exit 0；`computerUseInputSafety`/`computerUseTool` 19 pass / 0 fail（76 expect）、`errorHandlingGate` 8 pass / 0 fail、infra tsc 0、定向 eslint 0 errors（3 个既有 unused warning）。
- 实施进展（2027-01-02，EH-0 真实 silent catch）：`packages/infra/src/memory/services/TeamMemorySyncService.ts` 8 处 best-effort catch 补 `@ignore-catch` 理由（墓碑重试归档失败保留标记、本地团队目录不可读按空、本地正文读取失败按缺失、412/409 远端当前记录不可解析按缺失、本地文件不存在无需归档、rename 失败回退复制后删除、墓碑标记目录不可读按空、unlink 不存在标记忽略）；其余已上报/嵌套 catch 分类不变，行为不变。silent **1504→1496**（files **849→848**，ignoreCatch **1047→1055**），基线下调至 1496，`check` current=baseline=1496 exit 0；team memory 测试 78 pass / 0 fail（291 expect，15 文件）、`errorHandlingGate` 8 pass / 0 fail、infra tsc 0、定向 eslint 0 errors（1 个既有 complexity warning）。
- 实施进展（2027-01-02，EH-0 真实 silent catch）：`packages/infra/src/utils/externalDeps.ts` 7 处 best-effort catch 补 `@ignore-catch` 理由（require.resolve 探测失败按不可用、sharp 三种 require/resolve 尝试暂存错误、外部 require 失败回退 Node 兼容层、pdfjs 两种 resolve 失败暂存错误；函数末尾统一抛错保持不变）；重抛/嵌套 catch 分类不变，行为不变。silent **1496→1489**（files **848→847**，ignoreCatch **1055→1062**），基线下调至 1489，`check` current=baseline=1489 exit 0；`externalDepsAppAnchor`/`renderBlankDetection` 3 pass / 0 fail（6 expect）、`errorHandlingGate` 8 pass / 0 fail、infra tsc 0、定向 eslint 0 errors（1 个既有 unused warning）。
- 实施进展（2027-01-02，EH-3 判据修复）：`scripts/lint-error-handling.ts` 新增 `CALLBACK_ERROR_ENTRY`，把 `callback(err)`/`cb(error)`/`done(e)` 这类 Node 风格错误回传识别为 `rethrow`，并增加 `rethrow-node-callback` 与 `silent-callback-null-first-arg` 正反自证；纠正 `sqlite3.ts` 5 处 callback 误报。silent **1489→1484**（files **847 不变**，rethrow **490→495**），基线下调至 1484，`check` current=baseline=1484 exit 0；`errorHandlingGate` 8 pass / 0 fail、`typecheck:scripts`/`typecheck:root-scripts`/`lint:scripts` 均通过。
- 实施进展（2027-01-02，EH-0 真实 silent catch）：`packages/infra/src/external/sqlite3.ts` 剩余 2 处真实 silent catch 补 `@ignore-catch` 理由（慢查询参数不可序列化时降级为计数摘要、只读探活查询失败按数据库未打开返回 false）；5 处 callback 错误传递已由新判据归为 rethrow，不再标注。silent **1484→1482**（files **847→846**，ignoreCatch **1062→1064**），基线下调至 1482，`check` current=baseline=1482 exit 0；`scopedDbClose`/`scopedResourcesSqlite` 5 pass / 0 fail（15 expect）、`errorHandlingGate` 8 pass / 0 fail、infra tsc 0、定向 eslint 0 errors（51 个既有 warning）。
- 实施进展（2027-01-02，EH-0 真实 silent catch）：`packages/service/src/session/SessionLock.ts` 7 处 best-effort catch 补 `@ignore-catch` 理由（读取锁失败继续获取、释放时锁已删除/竞争、isLocked/getCurrentHolder/readLockFile 失败降级、锁目录创建失败忽略、过期锁已被其他进程释放）；已上报/重抛 catch 不变，行为不变。silent **1482→1475**（files **846→845**，ignoreCatch **1064→1071**），基线下调至 1475，`check` current=baseline=1475 exit 0；SessionLock 3 个测试文件 9 pass / 0 fail（38 expect）、`errorHandlingGate` 8 pass / 0 fail、service tsc 0、定向 eslint 0 errors（7 个既有 unused warning）。
- 实施进展（2027-01-02，EH-0 真实 silent catch）：`packages/tool-web/src/tool-web/WebSearchTool/WebSearchTool.ts` 7 处 best-effort catch 补 `@ignore-catch` 理由（CORE/BASE/Crossref/Semantic Scholar/OpenAlex 响应解析失败按该通道无结果、URL 规范化失败降级、DuckDuckGo 链接解码失败保留原始 href）；结构化/已上报 catch 不变，行为不变。silent **1475→1468**（files **845→844**，ignoreCatch **1071→1078**），基线下调至 1468，`check` current=baseline=1468 exit 0；`webSearchRouting` 15 pass / 0 fail（51 expect）、`outboundNetwork` 18 pass / 0 fail（33 expect）、`toolOutputJsonSchema` 116 pass / 3 fail（既有 getToolSchemas/media_info 用例失败，本批仅注释、与失败无关）、`errorHandlingGate` 8 pass / 0 fail、tool-web tsc 0、定向 eslint 2 个既有 Prettier error（L853–854 未由本批引入，未修改无关行）。
- 实施进展（2027-01-02，EH-0 真实 silent catch）：`app/src/bootstrap/pipeline/BootPipelineIntegrator.ts` 6 处 best-effort catch 补 `@ignore-catch` 理由（config 未就绪跳过探测、信任工作区 env 注入失败非致命、旧 CLI Gateway 开关同步失败忽略、关闭旧 Gateway 配置失败忽略、启动性能 profiler 不可用跳过、性能报告模块不可用跳过）；已上报 catch 不变，行为不变。silent **1468→1462**（files **844→843**，ignoreCatch **1078→1084**），基线下调至 1462，`check` current=baseline=1462 exit 0；bootstrap 测试 13 文件 46 pass / 0 fail（150 expect）、`errorHandlingGate` 8 pass / 0 fail、app tsc 0、定向 eslint 0 errors。
- 实施进展（2027-01-02，EH-0 真实 silent catch）：`client/src/components/views/STTTestPage.tsx` 6 处 best-effort catch 补 `@ignore-catch` 理由（停止清理阶段 AudioContext.close、卸载清理 close/MediaRecorder.stop/音轨停止、sessionStorage 历史数据损坏忽略）；已设置错误态/记录日志的 catch 不变，行为不变。silent **1462→1456**（files **843→842**，ignoreCatch **1084→1090**），基线下调至 1456，`check` current=baseline=1456 exit 0；STTTestPage 客户端测试 6 文件 8 pass / 0 fail、client tsc 0、定向 eslint 通过、`errorHandlingGate` 8 pass / 0 fail。
- 实施进展（2027-01-02，EH-3 判据修复）：`scripts/lint-error-handling.ts` 将 `sendApiError` 纳入统一上报入口，并新增 `STRUCTURED_RESPONSE` 识别 `JSON.stringify({ success:false/ok:false/error ... })` 的 HTTP 错误响应；增加 `reported-sendApiError` 与 `structured-http-error-response` 自证。修正 HTTP 处理器中对应误报（含 `mcp-marketplace-handlers` 6 处，文件 silent 清零）；silent **1456→1429**，files **842→833**，reported 4766→4800、rethrow 495→488、structured 481→486、ignoreCatch 1090→1085；基线下调至 1429，`check` current=baseline=1429 exit 0；`errorHandlingGate` 8 pass / 0 fail、`typecheck:scripts`/`typecheck:root-scripts`/`lint:scripts` 均通过。
- 实施进展（2027-01-02，EH-0 真实 silent catch）：`packages/infra/src/security/rollback/FileOperationTracker.ts` 6 处 best-effort catch 补 `@ignore-catch` 理由（xxHash 文件不存在/hash 降级、stat 前删除、目录不可读、删除检测降级、扫描后删除）；已上报/已有 ignore 的 catch 不变，行为不变。silent **1429→1423**（files **833→832**，ignoreCatch **1085→1091**），基线下调至 1423，`check` current=baseline=1423 exit 0；`fileOpRollbackTracker`/`snapshotQuota` 14 pass / 0 fail（25 expect）、`errorHandlingGate` 8 pass / 0 fail、infra tsc 0、定向 eslint 0 errors（7 个既有 unused warning）。
- 实施进展（2027-01-02，EH-0 真实 silent catch）：`packages/infra/src/utils/git/GitFilesystem.ts` 6 处 best-effort catch 补 `@ignore-catch` 理由（gitDir/HEAD 读取失败返回 null、shallow 不存在按非浅克隆返回 false、分支目录不可读跳过、packed-refs 缺失/不可读跳过、Git config 不可读按无远程 URL 返回 null）；4 处 handleError 已上报 catch 不变，行为不变。silent **1423→1417**（files **832→831**，ignoreCatch **1091→1097**），基线下调至 1417，`check` current=baseline=1417 exit 0；`gitFilesystemResolveCache` 1 pass / 0 fail（3 expect）、`errorHandlingGate` 8 pass / 0 fail、infra tsc 0、定向 eslint 0 errors（1 个既有 unused warning）。
- 实施进展（2027-01-02，EH-0 真实 silent catch）：`client/src/services/chatService.ts` 6 处 best-effort catch 补 `@ignore-catch` 理由（模型列表校验失败按原逻辑切换、工具参数 JSON 解析失败按空对象、恢复失败交循环重试、3 处 SSE 解析失败跳过）；已设置错误态/上报的 catch 不变，行为不变。silent **1417→1411**（files **831→830**，ignoreCatch **1097→1103**），基线下调至 1411，`check` current=baseline=1411 exit 0；chatService 相关客户端测试 5 文件 64 pass / 0 fail、client tsc 0、定向 eslint 0 errors（3 个既有 Prettier warning）、`errorHandlingGate` 8 pass / 0 fail。
- 实施进展（2027-01-02，EH-0 真实 silent catch）：`client/src/stores/skillStore.ts` 6 处 best-effort catch 补 `@ignore-catch` 理由（版本检查缓存解析失败重新开始、localStorage 不可用降级、市场已安装/推荐/分类/来源加载失败保持原列表）；已调用 `set({error})` 的 catch 不变，行为不变。silent **1411→1405**（files **830→829**，ignoreCatch **1103→1109**），基线下调至 1405，`check` current=baseline=1405 exit 0；5 个技能相关客户端测试 17 pass / 0 fail、client tsc 0、定向 eslint 通过、`errorHandlingGate` 8 pass / 0 fail。
- 实施进展（2027-01-02，EH-0 真实 silent catch）：`app/src/ai/providers/ProviderManager.ts` 5 处 best-effort catch 补 `@ignore-catch` 理由（close 幂等、category/requires_auth/owner_key 迁移列已存在、headers JSON 解析失败返回 undefined）；handleError/日志 catch 不变，行为不变。silent **1405→1400**（files **829→828**，ignoreCatch **1109→1114**），基线下调至 1400，`check` current=baseline=1400 exit 0；ProviderManager 相关 4 个测试文件 21 pass / 1 fail（失败为既有 owner_key 静态 SQL 门禁模板数 6 < 7，源码仅注释改动、与本轮无关）；`errorHandlingGate` 8 pass / 0 fail、app tsc 0、定向 eslint 0 errors。
- 实施进展（2027-01-02，EH-3 判据修复）：`scripts/lint-error-handling.ts` 的 `CLIENT_STATE` 纳入 `showNotification`，新增 `FAILURE_COLLECTION_PUSH` 识别 `errors/failures/failed*` 数组 push 为 structured；新增 `reported-showNotification` 与 `structured-failure-collection-push` 自证。修正前端提示/失败集合误报（含 `CronPage` 5 处 silent 清零，未改该文件）；silent **1400→1354**，files **828→808**，reported 4800→4805、structured 486→535、ignoreCatch 1114→1106；基线下调至 1354，`check` current=baseline=1354 exit 0；`errorHandlingGate` 8 pass / 0 fail、`typecheck:scripts`/`typecheck:root-scripts`/`lint:scripts` 均通过。
- 实施进展（2027-01-02，EH-3 判据修复）：`scripts/lint-error-handling.ts` 的 `LOG_ENTRY` 新增函数式日志 helper 识别（`logForDebugging`/`cg3Log` 等 `log[A-Z]*`、`*Log(` 形式）；新增 `reported-log-helper`、`reported-suffixed-log-helper` 自证。修正日志 helper 误报（含 `CacheSystem` 5 处 silent 清零，未改该文件）；silent **1354→1326**，files **808→798**，reported 4805→4836、rethrow 488→486、ignoreCatch 1106→1105；基线下调至 1326，`check` current=baseline=1326 exit 0；`errorHandlingGate` 8 pass / 0 fail、`typecheck:scripts`/`typecheck:root-scripts`/`lint:scripts` 通过（`typecheck:scripts` 在并发 state-machine 提交 `d3979c1e9c` 后复跑通过）。
- 实施进展（2027-01-02，EH-0 真实 silent catch）：`packages/infra/src/chronos/autoDream/ConsolidationLock.ts` 5 处 best-effort catch 补 `@ignore-catch` 理由（无既有锁文件/读取失败按首次获取、会话根不存在返回空、目录名解码失败跳过、会话目录不可读跳过、读取前删除/切换跳过）；logger/handleError 上报 catch 不变，行为不变。silent **1326→1321**（files **798→797**，ignoreCatch **1105→1110**），基线下调至 1321，`check` current=baseline=1321 exit 0；`listSessionsTouchedSince` 1 pass / 0 fail（6 expect）、`errorHandlingGate` 8 pass / 0 fail、infra tsc 0、定向 eslint 0 errors（2 个既有 unused warning）。
- 实施进展（2027-01-02，EH-0 真实 silent catch）：`packages/infra/src/config/ConfigManager.ts` 5 处 best-effort catch 补 `@ignore-catch` 理由（调试快照 JSON.stringify 失败返回 -1 两处、配置快照读取失败返回 null、启动计数更新失败返回 null、JSON 文件读取/解析失败返回 null）；其余已上报/已有 ignore catch 不变，行为不变。silent **1321→1316**（files **797→796**，ignoreCatch **1110→1115**），基线下调至 1316，`check` current=baseline=1316 exit 0；4 个 ConfigManager 配置测试 8 pass / 0 fail（93 expect）、`errorHandlingGate` 8 pass / 0 fail、infra tsc 0、定向 eslint 0 errors（4 个既有 unused warning）。
- 实施进展（2027-01-02，EH-0 真实 silent catch）：`packages/channels/src/channels/qq/QQChannel.ts` 5 处 best-effort catch 补 `@ignore-catch` 理由（错误响应 JSON 解析失败回退原始文本、旧连接关闭失败不影响新连接、TCP 死链 close 属预期错误、断开/重连事件 publish 失败不影响主流程）；其余上报 catch 不变，行为不变。silent **1316→1311**（files **796→795**，ignoreCatch **1115→1120**），基线下调至 1311，`check` current=baseline=1311 exit 0；`qqFileTransferPayload` 5 pass / 0 fail（22 expect）、`errorHandlingGate` 8 pass / 0 fail、channels tsc 0、定向 eslint 0 errors。

---

## 6. 下一轮横向审计与拆分（事件总线 / 前端 storage / 进程监听 / 缓存 / 插件 MCP）

| 信号 | 证据 | 处理 |
|---|---|---|
| 事件总线多实例/桥接 | 288 行/127 文件，含 `UiEventBus`、`ChannelEventBus`、`SessionLifecycleEventBus`、`InternalEventBus`；R01-001 等例外 | 新建独立 Issue 做边界审计/收敛；区分合理领域桥接 vs 第二事实源 |
| 前端 storage | `localStorage/sessionStorage` 100 行/39 文件（如话稿/媒体缓存/认证/任务历史/设置页） | 新建独立 Issue：key 命名空间、敏感数据、迁移/清理、SSR/测试隔离 |
| 进程监听 | `process.on/once` 52 行/26 文件（`ExitRecorder`、CLI、persistence、gracefulShutdown 等） | 先做审计候选：注册/释放/测试隔离分类，确认泄漏或冲突后立 Issue |
| 缓存/Map 注册 | 宽口径 1016 行/662 文件（含普通 Map），不能直接判违规 | 按 owner/预算/失效策略盘点（R01-004 等），禁止无主缓存；不凭宽口径立 bug |
| 插件/MCP | `process.env` 17 行/9 文件，spawn/exec 5 行/4 文件 | 结合 `local-first-boundary`/插件隔离规则审计宿主边界，暂不立 Issue |
| 门禁正面实况 | `lint-unref` 通过；gate-parity 86 条（85 覆盖+1 豁免）；permission-single-source 通过；infra-boundary 通过 | 作为基线保留，后续变化需回归 |

---

## 7. 执行顺序与协调

1. 先做 ST-0/DC-0/TS-0/FF-0/EH-0 只读清单/分类（不改行为，可与会话迭代并行）；
2. 0.5.0 前最小切片：ST-2/ST-4/ST-5、DC-1/DC-3、TS-1/TS-3、FF-2/FF-3、EH-1/EH-3；批量删除按 CD01–CD09 独立提交；
3. 大迁移（DB 大表清理、semantic-index/traces retention、重复类合并、silent catch 清理）与当前会话迭代/存储迁移冻结窗口对齐，避免并发改共享文件/基线；
4. 每项验收用负向门禁 + dry-run/测试 + 可度量下降；不把清理任务与功能重构混合提交；清理执行前保留本地数据/回滚证据。
