/**
 * 监控服务
 * 提供性能指标收集、日志监控和健康检查功能
 */

import fs from 'fs';
import path from 'path';
import { resolveLogsDir } from '@openliri/infra/environment';
import { getPerformanceProfiler } from '@openliri/kernel';
import { performanceUtils } from '@openliri/kernel';
import { getRuntimeConfig, configManager } from '@openliri/infra/config';
// B8（2026-11-01）：改走 core 剖析门面 —— 去掉 `monitoring → performance` 边（与
// `performance → monitoring` 构成 R7 内环）。语义不变：SPI 由 performance 侧注册。
import { profileCheckpoint } from '@openliri/kernel/profilerFacade';
import { getLogger, Logger } from './index';
import { flushFile } from './logs/Logger.js';
import { LOG_RETENTION_POLICY } from './logs/config/LogRetentionPolicy.js';
import { handleError } from '@openliri/infra/error';
import {
  RUNTIME_ALERT_COOLDOWN_MS,
  RUNTIME_CPU_STARTUP_GRACE_MS,
  RUNTIME_CPU_WARN_PERCENT,
  RUNTIME_ERROR_RATE_WARN_PERCENT,
  RUNTIME_HEALTH_CHECK_INTERVAL_MS,
  RUNTIME_MEMORY_WARN_THRESHOLDS_MB,
  RUNTIME_METRICS_INTERVAL_MS,
  RUNTIME_RESPONSE_TIME_WARN_MS,
} from '@openliri/infra/runtimeHost/defaults';
import {
  AlertPresetLoader,
  createAlertPresetLoader,
} from './alerts/AlertPresetLoader.js';
import {
  BackupManager,
  createDefaultBackupManager,
} from './backup/BackupManager.js';
import {
  isMemoryUnderPressure,
  getMemoryPressureMonitor,
} from './memoryPressure/MemoryPressureMonitor.js';

// 阶段标签（阻塞探针 P2 扩展，2026-09-22）：实现已归位 `common/phaseStack`（B6 解环），
// 与既有插桩点同源（它们经 `@openliri/infra/diagnostics` 的同名转出取用同一份状态）
import { withPhaseSync } from '@openliri/infra/common';

const logger = getLogger('monitoring:service');

/** 轮转文件名特征：`<name>.log.<ISO>`（由 `rotateLogs()` 生成，ISO 里 `:`/`.` 已被替换为 `-`） */
const ROTATED_LOG_RE =
  /^(.*\.log)\.\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;

/**
 * 从目录条目里挑出**应删除**的轮转文件（纯函数，供单测）。
 *
 * 只保留最近 `keep` 个：轮转名内嵌 ISO 时间戳 ⇒ 字典序即时间序。
 * `keep <= 0` 视为"不限"（返回空数组，绝不因误配把日志全删）。
 */
/**
 * 按总容量预算选择需删除的最旧轮转文件（纯函数，供单测）。
 * 仅统计已轮转文件；`maxTotalBytes <= 0` 视为不限。
 */
export function selectRotatedLogsOverBudget(
  entries: Array<{ name: string; size: number }>,
  maxTotalBytes: number
): string[] {
  if (maxTotalBytes <= 0) return [];
  const rotated = entries
    .filter((entry) => ROTATED_LOG_RE.test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  let total = rotated.reduce((sum, entry) => sum + entry.size, 0);
  const toDelete: string[] = [];
  for (const entry of rotated) {
    if (total <= maxTotalBytes) break;
    toDelete.push(entry.name);
    total -= entry.size;
  }
  return toDelete;
}

export function selectRotatedLogsToDelete(
  names: string[],
  keep: number
): string[] {
  if (keep <= 0) return [];
  // 按源日志文件分组（app.log.* / worker.log.*），每组独立保留最近 keep 个
  const groups = new Map<string, string[]>();
  for (const name of names) {
    const match = ROTATED_LOG_RE.exec(name);
    if (!match) continue;
    const base = match[1];
    const group = groups.get(base) ?? [];
    group.push(name);
    groups.set(base, group);
  }
  const toDelete: string[] = [];
  for (const group of groups.values()) {
    group.sort();
    toDelete.push(...group.slice(0, Math.max(0, group.length - keep)));
  }
  return toDelete.sort();
}

/**
 * 监控配置
 */
export interface MonitoringConfig {
  enabled: boolean;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  metricsInterval: number; // 指标收集间隔（毫秒）
  logRotationInterval: number; // 日志轮换间隔（毫秒）
  maxLogSize: number; // 最大日志大小（字节）
  /**
   * 轮转文件**保留个数**（LRO-14，2026-10-26）。
   *
   * 此前只有阈值、没有上限 ⇒ 每小时一个 10MB+ 文件、**从不删除**（实测已积 10 个 ≈ 130MB）。
   * 注意：`logs/config/LogConfig.ts` 里的 `maxFiles: 5` 是**另一份未被消费的声明**（死配置），
   * 真实策略以本字段为准（单一事实源）。
   */
  maxRotatedLogs: number;
  healthCheckInterval: number; // 健康检查间隔（毫秒）
  alertThresholds: {
    memoryUsage: number; // 内存使用阈值（字节）
    cpuUsage: number; // CPU使用阈值（百分比）
    responseTime: number; // 响应时间阈值（毫秒）
    errorRate: number; // 错误率阈值（百分比）
  };
}

/**
 * 系统状态
 */
export interface SystemStatus {
  uptime: number;
  memory: NodeJS.MemoryUsage;
  cpu: NodeJS.CpuUsage;
  disk: {
    total: number;
    free: number;
    used: number;
    usage: number;
  };
  network: {
    interfaces: any[];
  };
  loadAverage: number[];
  process: {
    pid: number;
    title: string;
    version: string;
    env: string;
  };
}

/**
 * 监控服务
 */
export class MonitoringService {
  private config: MonitoringConfig;
  private metrics: Map<string, number[]> = new Map();
  private alerts: string[] = [];
  private startTime: number;
  private metricsTimer: NodeJS.Timeout | null = null;
  private healthCheckTimer: NodeJS.Timeout | null = null;
  private logRotationTimer: NodeJS.Timeout | null = null;
  private performanceProfiler = getPerformanceProfiler();
  private presetLoader: AlertPresetLoader;
  private backupManager: BackupManager;
  /** 内存告警冷却（2026-08-30）：Bun 进程 RSS 基线高（>1GB 常态），
   * 每次采集（5s）都超阈值会连续刷屏 warn（实测 05:58 每 5s 一条）。
   * 冷却窗口内同告警只报一次，保留真实告警能力同时去噪。 */
  private lastMemoryAlertAt = 0;
  /** 2026-12-26（Phase 35）：CPU 告警 60s 冷却（与内存告警同口径，避免启动尖峰连续刷屏） */
  private lastCpuAlertAt = 0;
  constructor(config: Partial<MonitoringConfig> = {}) {
    this.config = {
      enabled: true,
      logLevel: 'info',
      metricsInterval: RUNTIME_METRICS_INTERVAL_MS,
      logRotationInterval: LOG_RETENTION_POLICY.rotationIntervalMs, // 1小时
      maxLogSize: LOG_RETENTION_POLICY.maxFileSizeBytes, // 10MB
      maxRotatedLogs: LOG_RETENTION_POLICY.maxRotatedFiles, // 保留最近 10 个轮转文件（LRO-14）
      healthCheckInterval: RUNTIME_HEALTH_CHECK_INTERVAL_MS,
      alertThresholds: {
        memoryUsage: RUNTIME_MEMORY_WARN_THRESHOLDS_MB[0] * 1024 * 1024,
        cpuUsage: RUNTIME_CPU_WARN_PERCENT,
        responseTime: RUNTIME_RESPONSE_TIME_WARN_MS,
        errorRate: RUNTIME_ERROR_RATE_WARN_PERCENT,
      },
      ...config,
    };
    this.startTime = Date.now();
    this.presetLoader = createAlertPresetLoader();
    this.backupManager = createDefaultBackupManager();
  }

  /**
   * 启动监控服务
   */
  start(): void {
    profileCheckpoint('monitoring_start_start');
    if (!this.config.enabled) {
      profileCheckpoint('monitoring_start_end');
      return;
    }

    this.performStartupBackup();
    this.loadAlertPresets();
    this.startMetricsCollection();
    this.startHealthCheck();
    this.startLogRotation();
    this.log('info', '监控服务已启动');
    profileCheckpoint('monitoring_start_end');
  }

  /**
   * 加载预置告警规则
   */
  private loadAlertPresets(): void {
    try {
      const projectRoot =
        getRuntimeConfig<string>('paths.projectDir') || process.cwd();
      // 顺序：① 打包产物内（Tauri `resources` 映射到 `app/src/...`）→ ② 源码仓
      // （P28 迁入 `packages/infra` 后的真实位置）→ ③ 旧的同级回退位置。
      const candidates = [
        path.join(projectRoot, 'app', 'src', 'monitoring', 'alerts', 'presets'),
        path.join(
          projectRoot,
          'packages',
          'infra',
          'src',
          'monitoring',
          'alerts',
          'presets'
        ),
        path.join(projectRoot, 'alerts', 'presets'),
      ];
      const presetsDir =
        candidates.find((p) => fs.existsSync(p)) ?? candidates[0];
      this.presetLoader.setPresetsDir(presetsDir);
      const result = this.presetLoader.loadAllPresets();

      if (result.loadedRules > 0) {
        this.log('info', `已加载 ${result.loadedRules} 条预置告警规则`);
      }

      if (result.failedFiles.length > 0) {
        this.log(
          'warn',
          `${result.failedFiles.length} 个预置文件加载失败: ${result.failedFiles.join(', ')}`
        );
      }
    } catch (error) {
      this.log(
        'error',
        `加载预置告警规则失败: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * 执行启动时数据库备份
   * 在数据库连接初始化之前执行，避免拷贝锁定文件
   */
  private performStartupBackup(): void {
    try {
      const results = this.backupManager.backupIfNeeded();
      const succeeded = results.filter((r) => r.success);
      const failed = results.filter((r) => !r.success);

      if (succeeded.length > 0) {
        this.log(
          'info',
          `已备份 ${succeeded.length}/${results.length} 个数据库`
        );
      }

      // 2026-12-26（Phase 19）：保留策略清理必须无条件执行——
      // 未到备份间隔时本次不会新建备份，若只在成功备份后清理，旧备份会永久超限
      //（实测 backups/app 7×398MB=2.78GB，超过 1.5GB 上限）。
      const cleanupResults = this.backupManager.cleanup();
      const totalDeleted = cleanupResults.reduce(
        (sum, r) => sum + r.deletedCount,
        0
      );
      if (totalDeleted > 0) {
        this.log('info', `已清理 ${totalDeleted} 个旧备份文件`);
      }

      const fileNotFound = failed.filter((r) =>
        r.error?.includes('文件不存在')
      );
      const realFailed = failed.filter((r) => !r.error?.includes('文件不存在'));

      if (fileNotFound.length > 0) {
        this.log(
          'debug',
          `${fileNotFound.length} 个数据库尚未创建（跳过备份）: ${fileNotFound.map((r) => r.name).join(', ')}`
        );
      }

      if (realFailed.length > 0) {
        this.log(
          'warn',
          `${realFailed.length} 个数据库备份失败: ${realFailed.map((r) => `${r.name}(${r.error})`).join(', ')}`
        );
      }
    } catch (error) {
      this.log(
        'warn',
        `启动时数据库备份异常: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * 停止监控服务
   */
  stop(): void {
    if (this.metricsTimer) {
      clearInterval(this.metricsTimer);
      this.metricsTimer = null;
    }
    if (this.healthCheckTimer) {
      clearInterval(this.healthCheckTimer);
      this.healthCheckTimer = null;
    }
    if (this.logRotationTimer) {
      clearInterval(this.logRotationTimer);
      this.logRotationTimer = null;
    }

    this.log('info', '监控服务已停止');
  }

  /**
   * 开始指标收集
   */
  private startMetricsCollection(): void {
    this.metricsTimer = setInterval(() => {
      // 阶段标签（2026-09-22）：阻塞探针"阶段外"占比 3/6 且本模块是阻塞前最高频前置模块
      // ⇒ 给三个**周期性后台任务**加标签，直接检验"周期任务自身阻塞事件循环"的假设。
      withPhaseSync('monitoring:collectMetrics', () => this.collectMetrics());
    }, this.config.metricsInterval);
    // 不阻塞进程退出（周期性指标采集，可放弃）
    this.metricsTimer.unref?.();
  }

  /**
   * 开始健康检查
   * 2026-09-02（v1.1 复查 §3.1）：内存压力期动态提速到 10s，
   * 恢复正常后回到配置间隔——OS kswapd 式"水位期高频采样"
   */
  private startHealthCheck(): void {
    const schedule = () => {
      const delay = isMemoryUnderPressure()
        ? 10_000
        : this.config.healthCheckInterval;
      this.healthCheckTimer = setTimeout(() => {
        withPhaseSync('monitoring:performHealthCheck', () =>
          this.performHealthCheck()
        );
        schedule();
      }, delay);
    };
    schedule();
  }

  /**
   * 开始日志轮换
   */
  private startLogRotation(): void {
    this.logRotationTimer = setInterval(() => {
      withPhaseSync('monitoring:rotateLogs', () => {
        void this.rotateLogs();
      });
    }, this.config.logRotationInterval);
    // 不阻塞进程退出（周期性日志轮换，可放弃）
    this.logRotationTimer.unref?.();
  }

  /**
   * 收集性能指标
   */
  private collectMetrics(): void {
    profileCheckpoint('monitoring_collect_metrics_start');
    try {
      // 收集内存使用情况
      const memoryUsage = process.memoryUsage();
      this.addMetric('memory.heapUsed', memoryUsage.heapUsed);
      this.addMetric('memory.heapTotal', memoryUsage.heapTotal);
      this.addMetric('memory.rss', memoryUsage.rss);
      this.addMetric('memory.external', memoryUsage.external);

      // 收集CPU使用情况
      const cpuUsage = process.cpuUsage();
      this.addMetric('cpu.user', cpuUsage.user);
      this.addMetric('cpu.system', cpuUsage.system);

      // 收集系统负载
      if (process.platform === 'linux') {
        try {
          const loadAvg = require('os').loadavg();
          this.addMetric('system.load.1m', loadAvg[0]);
          this.addMetric('system.load.5m', loadAvg[1]);
          this.addMetric('system.load.15m', loadAvg[2]);
        } catch (error) {
          // 非关键监控指标收集，系统负载获取失败不影响主流程
          handleError(error, {
            module: 'monitoring:service',
            action: '获取系统负载',
          });
        }
      }

      // 检查阈值
      this.checkThresholds(memoryUsage, cpuUsage);
    } catch (error) {
      this.log(
        'error',
        `指标收集失败: ${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      profileCheckpoint('monitoring_collect_metrics_end');
    }
  }

  /**
   * 执行健康检查
   */
  private performHealthCheck(): void {
    profileCheckpoint('monitoring_health_check_start');
    try {
      const status = this.getSystemStatus();
      logger.info('健康检查: 系统状态正常', {
        uptime: status.uptime,
        // #2806：memory 与 checkThresholds / RuntimeHealthProbe 同用 RSS，
        // heapUsed 单独列出，避免同进程出现 656MB（heap）vs 1.6GB（rss）两套口径。
        memory: `${(status.memory.rss / 1024 / 1024).toFixed(2)} MB`,
        heapUsed: `${(status.memory.heapUsed / 1024 / 1024).toFixed(2)} MB`,
        cpu: `${((status.cpu.user + status.cpu.system) / 1000).toFixed(2)} ms`,
        // v1.1（复查 §3.5）：内存水位计数随健康检查周期上报
        pressure: getMemoryPressureMonitor().getCounters(),
      });
    } catch (error) {
      this.log(
        'error',
        `健康检查失败: ${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      profileCheckpoint('monitoring_health_check_end');
    }
  }

  /**
   * 轮换日志
   */
  private async rotateLogs(): Promise<void> {
    try {
      const logDir = resolveLogsDir();
      await fs.promises.mkdir(logDir, { recursive: true });

      const logFiles = (await fs.promises.readdir(logDir)).filter((file) =>
        file.endsWith('.log')
      );

      for (const file of logFiles) {
        const filePath = path.join(logDir, file);
        // 先等待该文件缓冲队列落盘，避免 rename 后旧缓冲写入新文件造成乱序
        await flushFile(filePath);
        let stats: fs.Stats;
        try {
          stats = await fs.promises.stat(filePath);
        } catch {
          // @ignore-catch: 文件在轮转前被移除时跳过
          continue;
        }

        if (stats.size > this.config.maxLogSize) {
          const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
          const rotatedFile = path.join(logDir, `${file}.${timestamp}`);
          await fs.promises.rename(filePath, rotatedFile);
          // 安全地确保当前日志文件存在：appendFile('') 不存在时创建，已存在时不截断并发写入。
          await fs.promises.appendFile(filePath, '');
          this.log('info', `日志已轮换: ${file} -> ${rotatedFile}`);
        }
      }

      // LRO-14（2026-10-26）：**保留上限**。按源文件分组独立保留最近 N 个。
      const stale = selectRotatedLogsToDelete(
        await fs.promises.readdir(logDir),
        this.config.maxRotatedLogs
      );
      for (const name of stale) {
        try {
          await fs.promises.unlink(path.join(logDir, name));
        } catch {
          // @ignore-catch: 单文件删除失败不阻断其余清理
        }
      }
      if (stale.length > 0) {
        this.log(
          'info',
          `日志清理: 删除 ${stale.length} 个旧轮转文件（按文件保留最近 ${this.config.maxRotatedLogs} 个）: ${stale.join(', ')}`
        );
      }

      // 总容量预算：按最旧优先淘汰，避免多源/多文件叠加无限增长
      const remaining = await fs.promises.readdir(logDir);
      const rotatedEntries: Array<{ name: string; size: number }> = [];
      for (const name of remaining) {
        if (!ROTATED_LOG_RE.test(name)) continue;
        try {
          const stat = await fs.promises.stat(path.join(logDir, name));
          rotatedEntries.push({ name, size: stat.size });
        } catch {
          // @ignore-catch: 单文件 stat 失败跳过
        }
      }
      const overBudget = selectRotatedLogsOverBudget(
        rotatedEntries,
        LOG_RETENTION_POLICY.maxTotalBytes
      );
      for (const name of overBudget) {
        try {
          await fs.promises.unlink(path.join(logDir, name));
        } catch {
          // @ignore-catch: 单文件删除失败不阻断其余清理
        }
      }
      if (overBudget.length > 0) {
        this.log(
          'info',
          `日志清理: 超过总容量预算，删除 ${overBudget.length} 个最旧轮转文件: ${overBudget.join(', ')}`
        );
      }
    } catch (error) {
      this.log(
        'error',
        `日志轮换失败: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * 添加指标
   */
  addMetric(name: string, value: number): void {
    if (!this.metrics.has(name)) {
      this.metrics.set(name, []);
    }
    const values = this.metrics.get(name)!;
    values.push(value);
    if (values.length > 100) {
      values.shift();
    }
  }

  /**
   * 检查阈值
   */
  private checkThresholds(
    memoryUsage: NodeJS.MemoryUsage,
    cpuUsage: NodeJS.CpuUsage
  ): void {
    // 检查内存使用（冷却 60s 去重，避免 RSS 基线高的 Bun 应用连续刷屏）
    if (memoryUsage.rss > this.config.alertThresholds.memoryUsage) {
      const now = Date.now();
      if (now - this.lastMemoryAlertAt >= RUNTIME_ALERT_COOLDOWN_MS) {
        this.lastMemoryAlertAt = now;
        // #2889：告警带 heap/external 明细，避免只能看到 RSS 无法判断压力来源
        const rssMb = (memoryUsage.rss / 1024 / 1024).toFixed(2);
        const heapUsedMb = (memoryUsage.heapUsed / 1024 / 1024).toFixed(2);
        const heapTotalMb = (memoryUsage.heapTotal / 1024 / 1024).toFixed(2);
        const externalMb = (memoryUsage.external / 1024 / 1024).toFixed(2);
        const alert = `内存使用超过阈值: ${rssMb} MB（heap ${heapUsedMb}/${heapTotalMb} MB，external ${externalMb} MB）`;
        this.addAlert(alert);
      }
    }

    // 检查CPU使用（正确计算方式）
    // 注意：process.cpuUsage()返回的是微秒数，需要与时间差比较
    // 这里我们简化处理，只在开发环境显示警告
    if (configManager.env('NODE_ENV') !== 'production') {
      const now = Date.now();
      const elapsedMs = now - this.startTime;
      // #1848：启动宽限期内（冷启动装载/索引初始化）不按累计 CPU/极小 elapsed 误报
      if (elapsedMs < RUNTIME_CPU_STARTUP_GRACE_MS) return;
      const cpuPercent = (cpuUsage.user + cpuUsage.system) / elapsedMs / 10;
      if (cpuPercent > this.config.alertThresholds.cpuUsage) {
        if (now - this.lastCpuAlertAt >= RUNTIME_ALERT_COOLDOWN_MS) {
          this.lastCpuAlertAt = now;
          const alert = `CPU使用超过阈值: ${cpuPercent.toFixed(2)}%`;
          this.addAlert(alert);
        }
      }
    }
  }

  /**
   * 添加告警
   */
  addAlert(message: string): void {
    const alert = `${new Date().toISOString()}: ${message}`;
    this.alerts.push(alert);
    if (this.alerts.length > 100) {
      this.alerts.shift();
    }
    this.log('warn', message);
  }

  /**
   * 获取系统状态
   */
  getSystemStatus(): SystemStatus {
    const uptime = process.uptime();
    const memory = process.memoryUsage();
    const cpu = process.cpuUsage();
    const loadAverage = require('os').loadavg();
    const networkInterfaces = require('os').networkInterfaces();

    // 简化的磁盘使用情况
    // （原 Unix `df -k` 分支已删除：结果从未被解析/使用，属死分支；阻塞源收敛 2026-10-04 台账 V-2）
    const disk = {
      total: 0,
      free: 0,
      used: 0,
      usage: 0,
    };

    return {
      uptime,
      memory,
      cpu,
      disk,
      network: {
        interfaces: Object.values(networkInterfaces).flat(),
      },
      loadAverage,
      process: {
        pid: process.pid,
        title: process.title,
        version: process.version,
        env: configManager.env('NODE_ENV') || 'development',
      },
    };
  }

  /**
   * 获取性能报告
   */
  getPerformanceReport(): string {
    const report = this.performanceProfiler.getReport();
    return report;
  }

  /**
   * 获取指标数据
   */
  getMetrics(): Record<string, number[]> {
    const result: Record<string, number[]> = {};
    for (const [name, values] of this.metrics.entries()) {
      result[name] = values;
    }
    return result;
  }

  /**
   * 获取告警
   */
  getAlerts(): string[] {
    return [...this.alerts];
  }

  /** 暴露告警阈值给健康报告等只读消费者，避免多处维护不同判定口径 */
  getAlertThresholds(): Readonly<MonitoringConfig['alertThresholds']> {
    return this.config.alertThresholds;
  }

  /**
   * 清除告警
   */
  clearAlerts(): void {
    this.alerts = [];
  }

  /**
   * 记录日志（委托给规范 Logger）
   */
  private log(
    level: 'debug' | 'info' | 'warn' | 'error',
    message: string,
    metadata?: any
  ): void {
    const currentLevelIndex = ['debug', 'info', 'warn', 'error'].indexOf(
      this.config.logLevel
    );
    const messageLevelIndex = ['debug', 'info', 'warn', 'error'].indexOf(level);

    if (messageLevelIndex >= currentLevelIndex) {
      switch (level) {
        case 'debug':
          logger.debug(message, metadata);
          break;
        case 'info':
          logger.info(message, metadata);
          break;
        case 'warn':
          logger.warning(message, metadata);
          break;
        case 'error':
          logger.error(message, metadata);
          break;
      }
    }
  }

  /**
   * 生成监控报告
   */
  generateReport(): string {
    const lines: string[] = [];
    lines.push('='.repeat(80));
    lines.push('MONITORING REPORT');
    lines.push('='.repeat(80));
    lines.push('');

    // 系统状态
    const status = this.getSystemStatus();
    lines.push('SYSTEM STATUS:');
    lines.push(
      `  Uptime: ${performanceUtils.formatTime(status.uptime * 1000)}`
    );
    lines.push(
      `  Memory RSS: ${(status.memory.rss / 1024 / 1024).toFixed(2)} MB / Heap: ${(status.memory.heapUsed / 1024 / 1024).toFixed(2)} MB / ${(status.memory.heapTotal / 1024 / 1024).toFixed(2)} MB`
    );
    lines.push(
      `  CPU: ${((status.cpu.user + status.cpu.system) / 1000).toFixed(2)}%`
    );
    lines.push(`  Load Average: ${status.loadAverage.join(', ')}`);
    lines.push('');

    // 指标数据
    lines.push('METRICS:');
    for (const [name, values] of this.metrics.entries()) {
      if (values.length > 0) {
        const avg = values.reduce((a, b) => a + b, 0) / values.length;
        const max = Math.max(...values);
        const min = Math.min(...values);
        lines.push(
          `  ${name}: avg=${avg.toFixed(2)}, max=${max.toFixed(2)}, min=${min.toFixed(2)}`
        );
      }
    }
    lines.push('');

    // 告警
    lines.push('ALERTS:');
    if (this.alerts.length > 0) {
      this.alerts.slice(-10).forEach((alert) => {
        lines.push(`  - ${alert}`);
      });
    } else {
      lines.push('  No alerts');
    }
    lines.push('');

    // 性能报告
    lines.push('PERFORMANCE REPORT:');
    lines.push(this.getPerformanceReport());
    lines.push('');

    lines.push('='.repeat(80));
    return lines.join('\n');
  }

  /**
   * 显示监控报告
   */
  displayReport(): void {
    logger.info(this.generateReport());
  }
}

/**
 * 全局监控服务实例
 */
let monitoringService: MonitoringService | null = null;

/**
 * 获取监控服务
 */
export function getMonitoringService(
  config?: Partial<MonitoringConfig>
): MonitoringService {
  if (!monitoringService) {
    monitoringService = new MonitoringService(config);
  }
  return monitoringService;
}

/**
 * 获取并启动监控服务
 */
export function getAndStartMonitoringService(
  config?: Partial<MonitoringConfig>
): MonitoringService {
  const service = getMonitoringService(config);
  service.start();
  return service;
}

// 使用 Proxy 懒加载，避免模块加载时立即初始化导致循环依赖 TDZ
const _defaultMonitoringService = new Proxy({} as MonitoringService, {
  get(_, prop: keyof MonitoringService) {
    const instance = getMonitoringService();
    const value = instance[prop];
    if (typeof value === 'function') {
      return value.bind(instance);
    }
    return value;
  },
});

export default _defaultMonitoringService;
