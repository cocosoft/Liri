/**
 * 日志轮转/保留策略唯一事实源（Phase 2 收敛）。
 *
 * 消费方：MonitoringService 的轮转参数、ArtifactRetention 的日志保留天数、
 * /v1/monitor/logs/diagnostics 的诊断展示。
 */
export const LOG_RETENTION_POLICY = {
  /** 单文件轮转阈值：10MB */
  maxFileSizeBytes: 10 * 1024 * 1024,
  /** 轮转检查周期：1 小时 */
  rotationIntervalMs: 60 * 60 * 1000,
  /** 目录内保留的轮转文件上限（最近 N 个） */
  maxRotatedFiles: 10,
  /** 轮转日志总容量预算：按最旧优先淘汰，防止总量无限增长 */
  maxTotalBytes: 100 * 1024 * 1024,
  /** 轮转日志按年龄清理的天数 */
  retentionDays: 14,
} as const;
