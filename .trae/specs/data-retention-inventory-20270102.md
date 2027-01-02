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

## 待续 / 缺口

- `semantic-index/`：由 knowledge 语义索引使用，存在手动清空/重建入口（semantic-index-handlers），未见自动时间保留策略，需补 owner/retention 决策。
- `transcripts/`、`fts-index/`：旧链布局；`tenantPurge.ts` 注释显示随旧链清理，诊断报告当前为 0 文件，若再次出现需登记。
- `projects/<id>/items.db` 等项目库：随项目删除，暂无时间 aging 策略，待 owner 复核。
- data 根下其余目录（attachments、pairings、knowledge、workspace、temp 等）与 app.db 表级清单：ST-0/ST-1 后续补齐。ST-4 已核对闭环：`app.log.<时间戳>` 由 `ArtifactRetention` 按 14 天/100MB 总量预算清理且活跃 `app.log` 不删；`security-audit.log` 由 `SecurityAuditLogger` 10MB×10 轮转，默认参数引用 `LOG_RETENTION_POLICY`，均有测试覆盖；旧 FTS 分片实现 `FTSIndexStore`/`FTS5SearchEngine` 已不在当前树，会话搜索经 kernel hook，`skippedShards` 恒 0，无 shard 孤儿清理对象。
