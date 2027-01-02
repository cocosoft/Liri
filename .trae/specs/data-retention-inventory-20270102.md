# 数据目录 owner / retention 清单（ST-0 首轮，2027-01-02）

- 状态：首轮（覆盖 `report-data-retention.ts` 的 9 个类别 + ArtifactRetention 白名单；其余目录待续）
- owner：core-skeleton-governance；复审：2027-06-30
- 依据：`scripts/report-data-retention.ts`、`ArtifactRetention.ts`、`SessionPruner.ts`、`BackupManager.ts`、`LogRetentionPolicy.ts`、`SecurityAuditLogger.ts`

| 类别/路径 | owner | retention / 清理 | 入口/事实源 |
|---|---|---|---|
| `app.db`（主库） | infra/monitoring + 各领域 store | `query_logs`/`model_usage_logs` 默认 30 天；inbox 终态 30 天；其他大表见 ST-1 | analyticsRetentionBootstrap / ArtifactRetention / store prune |
| `backups/` | infra/monitoring/backup + ArtifactRetention | DB 备份 maxBackups=7、maxTotalBytes=1536MB（`LIRI_DB_BACKUP_MAX_TOTAL_MB` 可覆盖）；根目录手动迁移快照 30 天 | BackupManager.cleanup / manualBackupKeepDays |
| `traces/` | infra/trace-recording + ArtifactRetention | 7 天（mtime）+ 总字节预算 1GB；调度器定期清理 | ArtifactRetention / ensureArtifactRetentionScheduler |
| `checkpoints/` | ArtifactRetention + SessionPruner | 14 天；被剪枝会话的检查点由 SessionPruner 联动清除 | checkpointKeepDays / SessionPruner |
| `snapshots/` | ArtifactRetention | 30 天 + 每会话保底最近 20 轮 | snapshotKeepDays / snapshotKeepRoundsPerSession |
| `otel-traces/` | ArtifactRetention | 7 天 | otelTraceKeepDays |
| `logs/`（app.log 及轮转件） | infra/monitoring/logs | 单文件 10MB、1h 检查；轮转件 10 个、14 天、总量 100MB；活跃 app.log 不删 | LogRetentionPolicy / ArtifactRetention logKeepDays |
| `security-logs/`（security-audit.log） | infra/security | 单文件 10MB 轮转，保留最多 10 个备份（按大小，无按天 aging） | SecurityAuditLogger.rotateLogIfNeeded |
| `session-kernel/` | service/session（kernel 持久化） | 会话最多 1000、默认 30 天（活跃缓冲 60 分钟）；事件日志压缩由 SessionLogCompression 维护 | SessionPruner / SessionLogCompression |
| `tool-results/`、`run-logs/` | ArtifactRetention | 各 30 天 | toolResultKeepDays / runLogKeepDays |
| `plans/` | ArtifactRetention | 终态计划 30 天（保留 pending/running） | planKeepDays |
| `artifacts/eventloop-blocks/` | ArtifactRetention | 7 天 + 最多 30 份 | eventLoopBlockKeepDays / eventLoopBlockMaxCount |
| `inbox` 终态行 | ArtifactRetention | 30 天（数据库行回收） | inboxKeepDays / purgeInboxRows |

## 收口决策 / 边界（2027-01-02）

- `semantic-index/`：owner=`knowledge`，属**可重建派生缓存**；保留手动清空/重建入口（`semantic-index-handlers`），不自动按时间删除（避免删掉活跃索引导致全量重建抖动）。体积由 `report:data-retention` 诊断读数监控，复审 2027-06-30；若后续需要自动配额，另行接入重建/降级流程。
- `transcripts/`、`fts-index/`：旧链布局；随旧链清理，诊断报告当前为 0 文件，若再次出现需登记。
- `projects/<id>/items.db` 等项目库：随项目删除（项目生命周期 owner），不做跨项目时间 aging。
- ST-1 新增大表按时间 retention：`llm_call_records`（`LLMTracker.pruneBefore` / `pruneLLMCallRecordsBefore`）与 `skill_usage_records`（`SkillDB.pruneUsageBefore`）接入 `analyticsRetentionBootstrap` 的 30 天/6 小时调度；`query_logs` / `model_usage_logs` 原已接入；`task_audit_log` 明确保留审计。测试：`tests/monitoring/retentionPruneTables.test.ts`（2 pass）。
- ST-2 备份：`BackupManager` 保留上限（maxBackups=7 / maxTotalBytes=1536MB）+ 恢复演练测试；ST-4 日志/FTS 闭环（`app.log.<时间戳>` 14 天/100MB、活跃 app.log 不删；`security-audit.log` 10MB×10 轮转并引用 `LOG_RETENTION_POLICY`；旧 FTS 分片实现已不在当前树）。
- ST-6 安全约束：`ArtifactRetention` 只触碰白名单目录、按 mtime 判龄且保留最近 1 份、单点失败 warn 继续；回归 `tests/session/artifactRetention.test.ts` / `tests/infra/backupManagerRetention.test.ts` / `tests/infra/backupManagerRestore.test.ts` 共 **26 pass / 0 fail**（2027-01-02 复跑）。
- data 根下其余目录（attachments、pairings、knowledge、workspace、temp 等）：归各自 owner 的管理/清理入口，当前由 `report:data-retention` 统一读数；后续新增目录须在 ST-0 清单登记。
