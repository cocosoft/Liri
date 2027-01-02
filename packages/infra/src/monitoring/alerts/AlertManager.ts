/**
 * 告警管理器
 * 提供告警规则、通知和抑制功能
 */

import { EventEmitter } from 'events';
import { logForDebugging } from '@openliri/infra/utils/debug';
import { errorMessage } from '@openliri/infra/error';
import {
  RUNTIME_CPU_WARN_PERCENT,
  RUNTIME_ERROR_RATE_WARN_PERCENT,
  RUNTIME_HEAP_USED_WARN_BYTES,
  RUNTIME_RESPONSE_TIME_WARN_MS,
} from '@openliri/infra/runtimeHost/defaults';
// C1（2026-10-09）：silence id 熵源改用 crypto
import { randomIdSuffix } from '@openliri/infra/utils/common';

import { getLogger } from '..';
const logger = getLogger('monitoring:alerts:AlertManager');

/**
 * 告警级别
 */
export enum AlertLevel {
  INFO = 'info',
  WARNING = 'warning',
  ERROR = 'error',
  CRITICAL = 'critical',
}

/**
 * 告警规则
 */
export interface AlertRule {
  id: string;
  name: string;
  description: string;
  level: AlertLevel;
  condition: (metrics: Record<string, number[]>) => boolean;
  message: string;
  enabled: boolean;
  cooldown: number; // 冷却时间（毫秒）
  lastTriggered?: number;
}

/**
 * 告警通知
 */
export interface AlertNotification {
  id: string;
  ruleId: string;
  ruleName: string;
  level: AlertLevel;
  message: string;
  timestamp: number;
  metrics: Record<string, number[]>;
}

/**
 * 告警处理器
 */
export type AlertHandler = (
  notification: AlertNotification
) => void | Promise<void>;

/**
 * 告警静默规则
 */
export interface AlertSilence {
  id: string;
  matcher: Record<string, string>;
  startsAt: number;
  endsAt: number;
  reason?: string;
  createdBy?: string;
  createdAt: number;
  updatedAt?: number;
}

/**
 * 告警管理器配置
 */
export interface AlertManagerConfig {
  enabled: boolean;
  maxAlerts: number;
  defaultCooldown: number;
  handlers: AlertHandler[];
}

/**
 * 告警管理器
 */
export class AlertManager extends EventEmitter {
  private config: AlertManagerConfig;
  private rules: Map<string, AlertRule>;
  private alerts: AlertNotification[];
  private handlers: AlertHandler[];
  private silences: Map<string, AlertSilence>;
  private silencedAlerts: AlertNotification[];

  /**
   * 构造函数
   * @param config 配置
   */
  constructor(config?: Partial<AlertManagerConfig>) {
    super();
    this.config = {
      enabled: true,
      maxAlerts: 100,
      defaultCooldown: 300000, // 5分钟
      handlers: [],
      ...config,
    };

    this.rules = new Map();
    this.alerts = [];
    this.handlers = [...this.config.handlers];
    this.silences = new Map();
    this.silencedAlerts = [];

    // 注册默认规则
    this.registerDefaultRules();
  }

  /**
   * 注册默认规则
   */
  private registerDefaultRules(): void {
    // 内存使用告警
    this.registerRule({
      id: 'memory-high',
      name: '内存使用过高',
      description: '当内存使用超过阈值时触发',
      level: AlertLevel.WARNING,
      condition: (metrics) => {
        const memoryValues = metrics['memory.heapUsed'];
        if (!memoryValues || memoryValues.length === 0) return false;
        const latest = memoryValues[memoryValues.length - 1];
        return latest > RUNTIME_HEAP_USED_WARN_BYTES;
      },
      message: `内存使用超过${RUNTIME_HEAP_USED_WARN_BYTES / (1024 * 1024 * 1024)}GB`,
      enabled: true,
      cooldown: 300000,
    });

    // CPU使用告警
    this.registerRule({
      id: 'cpu-high',
      name: 'CPU使用过高',
      description: '当CPU使用超过阈值时触发',
      level: AlertLevel.WARNING,
      condition: (metrics) => {
        const cpuValues = metrics['cpu.user'];
        if (!cpuValues || cpuValues.length === 0) return false;
        const latest = cpuValues[cpuValues.length - 1];
        return latest > RUNTIME_CPU_WARN_PERCENT;
      },
      message: `CPU使用超过${RUNTIME_CPU_WARN_PERCENT}%`,
      enabled: true,
      cooldown: 300000,
    });

    // 响应时间告警
    this.registerRule({
      id: 'response-time-high',
      name: '响应时间过长',
      description: '当响应时间超过阈值时触发',
      level: AlertLevel.WARNING,
      condition: (metrics) => {
        const responseValues = metrics['response.time'];
        if (!responseValues || responseValues.length === 0) return false;
        const latest = responseValues[responseValues.length - 1];
        return latest > RUNTIME_RESPONSE_TIME_WARN_MS;
      },
      message: `响应时间超过${RUNTIME_RESPONSE_TIME_WARN_MS / 1000}秒`,
      enabled: true,
      cooldown: 300000,
    });

    // 错误率告警
    this.registerRule({
      id: 'error-rate-high',
      name: '错误率过高',
      description: '当错误率超过阈值时触发',
      level: AlertLevel.ERROR,
      condition: (metrics) => {
        const errorValues = metrics['error.rate'];
        if (!errorValues || errorValues.length === 0) return false;
        const latest = errorValues[errorValues.length - 1];
        return latest > RUNTIME_ERROR_RATE_WARN_PERCENT;
      },
      message: `错误率超过${RUNTIME_ERROR_RATE_WARN_PERCENT}%`,
      enabled: true,
      cooldown: 300000,
    });
  }

  /**
   * 注册告警规则
   * @param rule 规则
   */
  registerRule(rule: AlertRule): void {
    this.rules.set(rule.id, rule);
    logForDebugging(`注册告警规则: ${rule.name}`, { level: 'info' });
  }

  /**
   * 注销告警规则
   * @param ruleId 规则ID
   */
  unregisterRule(ruleId: string): void {
    this.rules.delete(ruleId);
    logForDebugging(`注销告警规则: ${ruleId}`, { level: 'info' });
  }

  /**
   * 启用告警规则
   * @param ruleId 规则ID
   */
  enableRule(ruleId: string): void {
    const rule = this.rules.get(ruleId);
    if (rule) {
      rule.enabled = true;
    }
  }

  /**
   * 禁用告警规则
   * @param ruleId 规则ID
   */
  disableRule(ruleId: string): void {
    const rule = this.rules.get(ruleId);
    if (rule) {
      rule.enabled = false;
    }
  }

  /**
   * 添加告警处理器
   * @param handler 处理器
   */
  addHandler(handler: AlertHandler): void {
    this.handlers.push(handler);
  }

  /**
   * 移除告警处理器
   * @param handler 处理器
   */
  removeHandler(handler: AlertHandler): void {
    const index = this.handlers.indexOf(handler);
    if (index > -1) {
      this.handlers.splice(index, 1);
    }
  }

  /**
   * 评估告警规则
   * @param metrics 指标数据
   */
  evaluateRules(metrics: Record<string, number[]>): void {
    if (!this.config.enabled) {
      return;
    }

    for (const rule of this.rules.values()) {
      if (!rule.enabled) {
        continue;
      }

      // 检查冷却时间
      if (rule.lastTriggered) {
        const cooldown = rule.cooldown || this.config.defaultCooldown;
        if (Date.now() - rule.lastTriggered < cooldown) {
          continue;
        }
      }

      try {
        if (rule.condition(metrics)) {
          this.triggerAlert(rule, metrics);
        }
      } catch (error) {
        logForDebugging(
          `评估告警规则失败: ${rule.name} - ${errorMessage(error)}`,
          {
            level: 'error',
          }
        );
      }
    }
  }

  /**
   * 检查告警是否被静默
   * @param rule 告警规则
   * @returns 是否被静默
   */
  private isAlertSilenced(rule: AlertRule): boolean {
    const now = Date.now();

    for (const silence of this.silences.values()) {
      if (now < silence.startsAt || now > silence.endsAt) {
        continue;
      }

      let matches = true;
      for (const [key, value] of Object.entries(silence.matcher)) {
        if (key === 'ruleId' && value === rule.id) {
          continue;
        }
        matches = false;
        break;
      }

      if (matches) {
        return true;
      }
    }

    return false;
  }

  /**
   * 触发告警
   * @param rule 规则
   * @param metrics 指标数据
   */
  private triggerAlert(
    rule: AlertRule,
    metrics: Record<string, number[]>
  ): void {
    rule.lastTriggered = Date.now();

    const notification: AlertNotification = {
      id: `${rule.id}_${Date.now()}`,
      ruleId: rule.id,
      ruleName: rule.name,
      level: rule.level,
      message: rule.message,
      timestamp: Date.now(),
      metrics,
    };

    // 检查静默规则
    if (this.isAlertSilenced(rule)) {
      this.silencedAlerts.push(notification);
      if (this.silencedAlerts.length > this.config.maxAlerts) {
        this.silencedAlerts.shift();
      }
      this.emit('alertSilenced', notification);
      logForDebugging(`告警被静默: ${rule.name} - ${rule.message}`, {
        level: 'info',
      });
      return;
    }

    this.alerts.push(notification);

    // 限制告警数量
    if (this.alerts.length > this.config.maxAlerts) {
      this.alerts.shift();
    }

    // 发送事件
    this.emit('alert', notification);

    // 调用处理器
    for (const handler of this.handlers) {
      try {
        const result = handler(notification);
        if (result instanceof Promise) {
          result.catch((error) => {
            logForDebugging(`告警处理器失败: ${errorMessage(error)}`, {
              level: 'error',
            });
          });
        }
      } catch (error) {
        logForDebugging(`告警处理器失败: ${errorMessage(error)}`, {
          level: 'error',
        });
      }
    }

    logForDebugging(`触发告警: ${rule.name} - ${rule.message}`, {
      level: 'warn',
    });
  }

  /**
   * 获取所有告警
   * @returns 告警列表
   */
  getAlerts(): AlertNotification[] {
    return [...this.alerts];
  }

  /**
   * 获取最近的告警
   * @param count 数量
   * @returns 告警列表
   */
  getRecentAlerts(count: number = 10): AlertNotification[] {
    return this.alerts.slice(-count);
  }

  /**
   * 清除所有告警
   */
  clearAlerts(): void {
    this.alerts = [];
  }

  /**
   * 创建静默规则
   * @param silence 静默规则（不含 id）
   * @returns 创建的静默规则
   */
  createSilence(silence: Omit<AlertSilence, 'id' | 'createdAt'>): AlertSilence {
    const id = `silence_${Date.now()}_${randomIdSuffix(9)}`;
    const newSilence: AlertSilence = {
      ...silence,
      id,
      createdAt: Date.now(),
    };
    this.silences.set(id, newSilence);
    this.emit('silenceCreated', newSilence);
    return newSilence;
  }

  /**
   * 更新静默规则
   * @param id 静默规则 ID
   * @param updates 更新内容
   * @returns 更新后的静默规则，未找到返回 undefined
   */
  updateSilence(
    id: string,
    updates: Partial<Omit<AlertSilence, 'id' | 'createdAt'>>
  ): AlertSilence | undefined {
    const silence = this.silences.get(id);
    if (!silence) {
      return undefined;
    }
    const updated: AlertSilence = {
      ...silence,
      ...updates,
      id,
      createdAt: silence.createdAt,
      updatedAt: Date.now(),
    };
    this.silences.set(id, updated);
    this.emit('silenceUpdated', updated);
    return updated;
  }

  /**
   * 删除静默规则
   * @param id 静默规则 ID
   * @returns 是否删除成功
   */
  deleteSilence(id: string): boolean {
    const deleted = this.silences.delete(id);
    if (deleted) {
      this.emit('silenceDeleted', id);
    }
    return deleted;
  }

  /**
   * 获取静默规则
   * @param id 静默规则 ID
   * @returns 静默规则
   */
  getSilence(id: string): AlertSilence | undefined {
    return this.silences.get(id);
  }

  /**
   * 获取所有静默规则
   * @returns 静默规则列表
   */
  listSilences(): AlertSilence[] {
    return Array.from(this.silences.values());
  }

  /**
   * 获取已静默的告警
   * @returns 已静默的告警列表
   */
  listSilencedAlerts(): AlertNotification[] {
    return [...this.silencedAlerts];
  }

  /**
   * 清除已过期的静默规则
   * @returns 清除的数量
   */
  clearExpiredSilences(): number {
    const now = Date.now();
    let count = 0;
    for (const [id, silence] of this.silences) {
      if (now > silence.endsAt) {
        this.silences.delete(id);
        this.emit('silenceDeleted', id);
        count++;
      }
    }
    return count;
  }

  /**
   * 获取所有规则
   * @returns 规则列表
   */
  getRules(): AlertRule[] {
    return Array.from(this.rules.values());
  }

  /**
   * 获取规则
   * @param ruleId 规则ID
   * @returns 规则
   */
  getRule(ruleId: string): AlertRule | undefined {
    return this.rules.get(ruleId);
  }

  /**
   * 获取告警统计
   * @returns 统计信息
   */
  getStats(): {
    totalAlerts: number;
    silencedAlerts: number;
    totalSilences: number;
    alertsByLevel: Record<AlertLevel, number>;
    activeRules: number;
    totalRules: number;
  } {
    const alertsByLevel: Record<AlertLevel, number> = {
      [AlertLevel.INFO]: 0,
      [AlertLevel.WARNING]: 0,
      [AlertLevel.ERROR]: 0,
      [AlertLevel.CRITICAL]: 0,
    };

    for (const alert of this.alerts) {
      alertsByLevel[alert.level]++;
    }

    return {
      totalAlerts: this.alerts.length,
      silencedAlerts: this.silencedAlerts.length,
      totalSilences: this.silences.size,
      alertsByLevel,
      activeRules: Array.from(this.rules.values()).filter((r) => r.enabled)
        .length,
      totalRules: this.rules.size,
    };
  }
}

/**
 * 全局告警管理器实例
 */
let alertManager: AlertManager | null = null;

/**
 * 获取告警管理器实例
 * @param config 配置
 * @returns 告警管理器实例
 */
export function getAlertManager(
  config?: Partial<AlertManagerConfig>
): AlertManager {
  if (!alertManager) {
    alertManager = new AlertManager(config);
  }
  return alertManager;
}

/**
 * 创建告警管理器实例
 * @param config 配置
 * @returns 告警管理器实例
 */
export function createAlertManager(
  config?: Partial<AlertManagerConfig>
): AlertManager {
  return new AlertManager(config);
}
