/**
 * SessionSupervisor 会话监管器
 * 负责会话生命周期管理：健康检查、空闲检测、自动回收
 */

import { getLogger, getOTelTracing } from '@openliri/infra/monitoring';
import { SpanStatusCode } from '@opentelemetry/api';
import { handleError } from '@openliri/infra/error';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { dirname, join } from 'path';
import { resolveDataDir } from '@openliri/infra/environment';
import { ResetPolicyDecider } from '../policy/index.js';
import type { ResetPolicy } from '../policy/index.js';

const logger = getLogger('session:supervisor');

/** 会话摘要信息（供监管器评估用） */
export interface SessionSummary {
  id: string;
  lastActivityAt: number;
  status: string;
  createdAt: number;
}

/** 会话存储适配接口 */
export interface SessionStore {
  listSessions(): Promise<SessionSummary[]>;
  markIdle(sessionId: string): Promise<void>;
  deleteSession(sessionId: string): Promise<void>;
}

/** 监管器配置 */
export interface SessionSupervisorConfig {
  /** 空闲阈值（毫秒），超过此时间无活动则标记为 stale */
  staleThreshold: number;
  /** 强制回收阈值（毫秒），超过此时间未回收则强制删除 */
  forceRecycleThreshold: number;
  /** 检查周期（毫秒） */
  checkInterval: number;
  /** 重置策略（可选），不设置则回退到 staleThreshold 逻辑 */
  resetPolicy?: ResetPolicy;
  /** #2691：空闲超限告警去重持久化文件（缺省 dataDir/session-supervisor-idle-warned.json） */
  warnedStateFilePath?: string;
}

/** 默认配置 */
const DEFAULT_CONFIG: SessionSupervisorConfig = {
  staleThreshold: 30 * 60 * 1000,
  forceRecycleThreshold: 2 * 60 * 60 * 1000,
  checkInterval: 5 * 60 * 1000,
};

/**
 * 会话监管器
 * 定时检查所有会话的活动状态，自动标记和回收空闲会话
 */
export class SessionSupervisor {
  private store: SessionStore;
  private config: SessionSupervisorConfig;
  private timer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;
  /** 2026-12-25：已提示过“空闲超限但保留数据”的会话 id（按会话去重，避免每 5min 刷屏） */
  private readonly warnedIdleSessionIds = new Set<string>();
  /** #2691：告警去重状态持久化路径与脏标记，避免重启重放历史 idle 会话 */
  private warnedStateFilePath: string | null = null;
  private warnedStateDirty = false;
  private policyDecider: ResetPolicyDecider | null = null;
  /** 按会话清理检查点的回调（联动清理，避免被回收会话留下孤儿检查点） */
  private cleanupSessionCheckpoints?: (sessionId: string) => Promise<void>;

  /**
   * @param store - 会话存储适配器
   * @param config - 可选配置，不传则使用默认值
   * @param cleanupSessionCheckpoints - 可选：删除会话后联动清理检查点
   */
  constructor(
    store: SessionStore,
    config?: Partial<SessionSupervisorConfig>,
    cleanupSessionCheckpoints?: (sessionId: string) => Promise<void>
  ) {
    this.store = store;
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.cleanupSessionCheckpoints = cleanupSessionCheckpoints;
    if (this.config.resetPolicy) {
      this.policyDecider = new ResetPolicyDecider();
    }
    // #2691：加载跨重启告警去重状态（损坏文件忽略并按空集合继续）
    try {
      this.warnedStateFilePath =
        this.config.warnedStateFilePath ??
        join(resolveDataDir(), 'session-supervisor-idle-warned.json');
      if (existsSync(this.warnedStateFilePath)) {
        const raw = JSON.parse(
          readFileSync(this.warnedStateFilePath, 'utf-8')
        ) as unknown;
        const ids = Array.isArray(raw)
          ? raw
          : raw &&
              typeof raw === 'object' &&
              Array.isArray((raw as { ids?: unknown }).ids)
            ? (raw as { ids: unknown[] }).ids
            : [];
        for (const id of ids) {
          if (typeof id === 'string' && id.length > 0)
            this.warnedIdleSessionIds.add(id);
        }
      }
    } catch {
      // @ignore-catch — 警告状态文件损坏/不可读时按空状态重建（下次告警会重新持久化）
      this.warnedStateFilePath = null;
      this.warnedIdleSessionIds.clear();
    }
  }

  private persistWarnedState(): void {
    if (!this.warnedStateDirty || !this.warnedStateFilePath) return;
    try {
      mkdirSync(dirname(this.warnedStateFilePath), { recursive: true });
      writeFileSync(
        this.warnedStateFilePath,
        JSON.stringify({ ids: [...this.warnedIdleSessionIds] }, null, 2),
        'utf-8'
      );
      this.warnedStateDirty = false;
    } catch (err) {
      logger.debug('[SessionSupervisor] 告警去重状态持久化失败（忽略）', {
        error: String(err),
      });
    }
  }

  private markWarned(sessionId: string): void {
    if (this.warnedIdleSessionIds.has(sessionId)) return;
    this.warnedIdleSessionIds.add(sessionId);
    this.warnedStateDirty = true;
  }

  private clearWarned(sessionId: string): void {
    if (!this.warnedIdleSessionIds.has(sessionId)) return;
    this.warnedIdleSessionIds.delete(sessionId);
    this.warnedStateDirty = true;
  }

  /**
   * 设置或更新重置策略
   */
  setResetPolicy(policy: ResetPolicy): void {
    this.config.resetPolicy = policy;
    if (!this.policyDecider) {
      this.policyDecider = new ResetPolicyDecider();
    }
  }

  /**
   * 获取当前重置策略
   */
  getResetPolicy(): ResetPolicy | undefined {
    return this.config.resetPolicy;
  }

  /**
   * 启动定期检查
   */
  start(): void {
    if (this.timer !== null) {
      return;
    }

    this.timer = setInterval(() => {
      this.check().catch((e) => {
        handleError(e, { module: 'session:supervisor', action: 'check:timer' });
      });
    }, this.config.checkInterval);

    this.timer.unref();
  }

  /**
   * 停止定期检查
   */
  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * 释放资源
   */
  dispose(): void {
    this.disposed = true;
    this.stop();
  }

  /**
   * 执行一次会话健康检查
   */
  async check(): Promise<void> {
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('SessionSupervisor.check');

    try {
      if (this.disposed) {
        otel.endSpanSafe(span);
        return;
      }

      const now = Date.now();
      const sessions = await this.store.listSessions();
      const aliveIds = new Set<string>();
      const idleOverThreshold: Array<{
        sessionId: string;
        status: string;
        idleMinutes: number;
      }> = [];

      for (const session of sessions) {
        aliveIds.add(session.id);
        try {
          const idleTime = now - session.lastActivityAt;

          if (session.status === 'idle' || session.status === 'ended') {
            if (idleTime >= this.config.forceRecycleThreshold) {
              // H1 修复（2026-08-13）：空闲/结束会话不再物理删除——原实现
              // store.deleteSession 是 fs.rm 会话目录（session.json + messages.jsonl），
              // 2h 无活动的 idle/ended 会话会被静默物理删除，数据不可恢复。
              // 单机桌面场景回收是纯负收益，改为仅记录日志（会话数据保留，
              // 状态仍为 idle，用户可随时重新打开）。
              // 2026-12-25：告警按会话去重（原实现每 5min 对每个 idle 会话重复 warn）。
              if (!this.warnedIdleSessionIds.has(session.id)) {
                this.markWarned(session.id);
                idleOverThreshold.push({
                  sessionId: session.id,
                  status: session.status,
                  idleMinutes: Math.round(idleTime / 60000),
                });
              }
            } else {
              this.clearWarned(session.id);
            }
            continue;
          }
          this.clearWarned(session.id);

          if (this.policyDecider && this.config.resetPolicy) {
            const action = this.policyDecider.evaluate(
              {
                id: session.id,
                lastActivityAt: session.lastActivityAt,
                createdAt: session.createdAt,
                status: session.status,
              },
              this.config.resetPolicy
            );

            if (action.action === 'mark_idle') {
              await this.store.markIdle(session.id);
            } else if (action.action === 'reset') {
              await this.store.markIdle(session.id);
              if (!this.config.resetPolicy.preserveMetadata) {
                logger.warn(
                  `[SessionSupervisor] 会话 ${session.id} 每日重置触发`
                );
              }
            }
          } else {
            if (idleTime >= this.config.staleThreshold) {
              await this.store.markIdle(session.id);
            }
          }
        } catch (sessionErr) {
          // 2026-12-26（根因隔离）：单会话坏数据不得中止整轮监管扫描。
          await handleError(sessionErr, {
            module: 'session:supervisor',
            action: 'check_session',
            context: { sessionId: session.id },
            rethrow: false,
          });
        }
      }

      // 2026-12-26（Phase 34）：同轮新超阈的 idle 会话合并为一条 warn，避免重启时
      // 每个 idle 会话逐条刷屏（实测一次启动 25 条）；按会话去重语义保持不变。
      if (idleOverThreshold.length > 0) {
        logger.warn(
          '[SessionSupervisor] 会话空闲超限，跳过物理删除（数据保留）',
          {
            count: idleOverThreshold.length,
            thresholdMinutes: Math.round(
              this.config.forceRecycleThreshold / 60000
            ),
            sessions: idleOverThreshold,
          }
        );
      }

      // 清理已不存在/已删除会话的告警去重记录，避免集合长期增长
      for (const id of [...this.warnedIdleSessionIds]) {
        if (!aliveIds.has(id)) this.clearWarned(id);
      }
      this.persistWarnedState();

      otel.endSpanSafe(span);
    } catch (e) {
      otel.recordError(span, e instanceof Error ? e : new Error(String(e)));
      otel.endSpanSafe(span, SpanStatusCode.ERROR);
      await handleError(e, {
        module: 'session:supervisor',
        action: 'check',
        rethrow: false,
      });
    }
  }

  /**
   * 获取当前配置（只读副本）
   */
  getConfig(): SessionSupervisorConfig {
    return { ...this.config };
  }
}
