# app.db 大表 retention 清单（ST-1 首版，2027-01-02）

- 状态：首版（只读盘点；未做任何删除/阈值变更）
- owner：core-skeleton-governance；复审：2027-06-30
- 行数来源：`scripts/report-data-retention.ts --json`（本机 2027-01-02 只读快照，未提交用户数据；行数会变化）
- 依据：代码检索（prune/cleanup/DELETE/retention）与相关模块实现

| 表 | 行数（快照） | 现有清理/保留 | 缺口/结论 |
|---|---:|---|---|
| `llm_call_records` | 283,354 | `LLMTracker.cleanupOldSessions` 仅清内存 sessionStats，未删 DB 行 | 无表级年龄保留；需定归档/删除窗口 |
| `skill_usage_records` | 157,144 | `SkillDB.deleteUsageByOwnerPrefix`（仅租户清除） | 无年龄保留；需定保留策略 |
| `task_audit_log` | 59,604 | `cleanupExpiredTasks` 明确保留审计日志；无表级 prune | 审计保留待 owner/合规决策（不得直接删） |
| `kg_edges` | 32,069 | 删除 API/孤儿边清理；无年龄保留 | 需确认历史知识边缘的归档/清理策略 |
| `kg_lineage` | 30,999 | 删除 API/业务删除；无年龄保留 | 同上 |
| `model_usage_logs` | 26,614 | `analyticsRetentionBootstrap` 默认 30 天、每 6h 清理 | 已有定时 retention |
| `query_logs` | 24,808 | `QueryLogStore.pruneAll` 由 analyticsRetention 调度（30 天） | 已有定时 retention |
| `file_files` / `file_files_fts` | 19,977 × 3 | 视频等业务按条删除；`FileCleanupService.cleanupExpired`（软删 30 天）仅导出、无生产调用方 | 需接线软删清理或确认手动执行 |
| `cost_records` | 9,938 | `deleteSessionRecords` 业务删除；`pruneOrphanSessions` 无调用方；无按龄清理 | 需定保留/归档窗口（预算对账数据） |
| `goal_metrics` | 9,219 | 业务清理/delete 未发现 | 无年龄保留；需保留策略 |

## 待续

- 上述缺口均未实施删除；需按业务/审计价值定 owner、窗口与归档、预热/容量与回滚方案（ST-1/ST-6）。
- 其余表（`usage_records`、`approval_audit_log`、`loop_runs`、`file_files_fts_docsize` 等）与 FTS 分片保留纳入完整表级清单（ST-1 续）。
- 任务/文件/成本等已有清理方法（`cleanupExpiredTasks`、`FileCleanupService`、`pruneOrphanSessions`）需确认调用调度与 owner；ST-5 清理事件仍待补齐。
- 与 ST-0 清单（`data-retention-inventory-20270102.md`）对齐：数据目录策略、表级策略和备份/恢复演练分开推进。
