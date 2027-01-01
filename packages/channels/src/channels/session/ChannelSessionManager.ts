/**
 * ChannelSessionManager 通道会话管理器
 */
import { EventEmitter } from 'events';

import type { ChannelId, MessageContext } from '../types/IChannel.js';
import { channelEventBus, ChannelEvents } from '../events/ChannelEventBus.js';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getChannelServicePorts } from '../servicePorts';
import { StateMachine } from '@openliri/infra/state/engine/StateMachine';
import { StateMachineRegistry } from '@openliri/infra/state/engine/StateMachineRegistry';
import type { TransitionRules } from '@openliri/infra/state/engine/types';

const logger = getLogger('channels:session');

/**
 * 通道会话状态
 */
export type ChannelSessionStatus =
  | 'active'
  | 'idle'
  | 'waiting'
  | 'closed'
  | 'error';

/**
 * 通道会话状态转移规则表（唯一转移事实源，2027-01-02 迁移）。
 * `closed` 为终态（回收时会话直接从 Map 删除）；其余态可经活动/等待/超时/错误互通。
 */
export const CHANNEL_SESSION_TRANSITIONS: TransitionRules<ChannelSessionStatus> =
  {
    active: ['idle', 'waiting', 'closed', 'error'],
    idle: ['active', 'waiting', 'closed', 'error'],
    waiting: ['active', 'idle', 'closed', 'error'],
    closed: [],
    error: ['active', 'idle', 'waiting', 'closed'],
  };

/**
 * 通道会话
 */
export interface ChannelSession {
  id: string;
  channelId: ChannelId;
  conversationId: string;
  participantId: string;
  participantName?: string;
  status: ChannelSessionStatus;
  createdAt: number;
  lastActivityAt: number;
  messageCount: number;
  metadata: Record<string, unknown>;
  /**
   * PR3（2026-10-09）：当前占用本会话的 Execution（`@openliri/service/execution`）。
   *
   * 语义边界（见 spec §3-PR3）：Session **只**据此避免被 idle 清理误回收；
   * generation / heartbeat / cancel **不**由 Session 承担（归 `ExecutionManager`）。
   */
  activeExecutionId?: string;
}

/**
 * 通道会话事件
 */
export interface ChannelSessionEvent {
  sessionId: string;
  type: 'created' | 'updated' | 'closed' | 'timeout' | 'error';
  timestamp: number;
  data?: Record<string, unknown>;
}

/**
 * 通道会话管理器
 */
export class ChannelSessionManager extends EventEmitter {
  private sessions: Map<string, ChannelSession> = new Map();
  private machines: Map<string, StateMachine<ChannelSessionStatus>> = new Map();
  private idleTimeout: number;

  constructor(idleTimeoutMs: number = 30 * 60 * 1000) {
    super();

    this.idleTimeout = idleTimeoutMs;
  }

  /** 获取会话状态机实例（R09-002：注册到 StateMachineRegistry；注册表被重置时自愈重登记） */
  getStateMachine(sessionId: string): StateMachine<ChannelSessionStatus> {
    const machine = this.machines.get(sessionId);
    if (!machine) {
      throw new Error(`Channel session state machine not found: ${sessionId}`);
    }
    const registry = StateMachineRegistry.getInstance();
    const registryId = `channel:session:${sessionId}`;
    if (
      registry.find(registryId) !== (machine as unknown as StateMachine<string>)
    ) {
      registry.register(registryId, machine as unknown as StateMachine<string>);
    }
    return machine;
  }

  private registerSessionMachine(session: ChannelSession): void {
    const machine = new StateMachine<ChannelSessionStatus>({
      initialState: session.status,
      rules: CHANNEL_SESSION_TRANSITIONS,
      contextId: `channel:session:${session.id}`,
      criticalStates: ['error'],
    });
    this.machines.set(session.id, machine);
    StateMachineRegistry.getInstance().register(
      `channel:session:${session.id}`,
      machine as unknown as StateMachine<string>
    );
  }

  private unregisterSessionMachine(sessionId: string): void {
    this.machines.delete(sessionId);
    StateMachineRegistry.getInstance().unregister(
      `channel:session:${sessionId}`
    );
  }

  private transitionSessionStatus(
    session: ChannelSession,
    status: ChannelSessionStatus,
    reason: string
  ): void {
    const machine = this.getStateMachine(session.id);
    machine.transition(status, reason);
    session.status = machine.getState();
  }

  /**
   * 创建会话
   */
  create(
    channelId: ChannelId,
    conversationId: string,
    participantId: string,
    participantName?: string
  ): ChannelSession {
    const sessionId = `ch_session_${channelId}_${conversationId}_${Date.now()}`;

    const session: ChannelSession = {
      id: sessionId,
      channelId,
      conversationId,
      participantId,
      participantName,
      status: 'active',
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      messageCount: 0,
      metadata: {},
    };

    this.sessions.set(sessionId, session);
    this.registerSessionMachine(session);

    const event: ChannelSessionEvent = {
      sessionId,
      type: 'created',
      timestamp: Date.now(),
      data: { channelId, conversationId, participantId },
    };

    this.emit('session:created', event);
    channelEventBus.publish(ChannelEvents.SESSION_CREATED, event);

    return session;
  }

  /**
   * 获取会话
   */
  get(sessionId: string): ChannelSession | undefined {
    return this.sessions.get(sessionId);
  }

  /**
   * 查找会话（按会话ID、渠道ID或参与者ID）
   */
  find(filter: {
    sessionId?: string;
    channelId?: ChannelId;
    conversationId?: string;
    participantId?: string;
  }): ChannelSession[] {
    const results: ChannelSession[] = [];

    for (const session of this.sessions.values()) {
      if (filter.sessionId && session.id !== filter.sessionId) {
        continue;
      }

      if (filter.channelId && session.channelId !== filter.channelId) {
        continue;
      }

      if (
        filter.conversationId &&
        session.conversationId !== filter.conversationId
      ) {
        continue;
      }

      if (
        filter.participantId &&
        session.participantId !== filter.participantId
      ) {
        continue;
      }

      results.push(session);
    }

    return results;
  }

  /**
   * 更新会话活动
   */
  touch(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);

    if (!session) {
      return false;
    }

    session.lastActivityAt = Date.now();
    session.messageCount++;

    if (session.status === 'idle') {
      this.transitionSessionStatus(session, 'active', 'touch');
    }

    return true;
  }

  /**
   * 更新会话来自消息上下文
   */
  touchFromMessage(context: MessageContext): ChannelSession | undefined {
    const sessions = this.find({
      channelId: context.channelId,
      conversationId: context.conversationId || context.senderId,
      participantId: context.senderId,
    });

    if (sessions.length > 0) {
      this.touch(sessions[0].id);

      return sessions[0];
    }

    return undefined;
  }

  /**
   * 设置会话状态
   */
  setStatus(sessionId: string, status: ChannelSessionStatus): boolean {
    const session = this.sessions.get(sessionId);

    if (!session) {
      return false;
    }

    this.transitionSessionStatus(session, status, 'setStatus');
    session.lastActivityAt = Date.now();

    const event: ChannelSessionEvent = {
      sessionId,
      type: status === 'closed' ? 'closed' : 'updated',
      timestamp: Date.now(),
      data: { status },
    };

    this.emit('session:updated', event);
    channelEventBus.publish(ChannelEvents.SESSION_UPDATED, event);

    return true;
  }

  /**
   * PR3（2026-10-09）：登记本会话当前的执行（防 `cleanIdle` 在长任务运行期间误回收）。
   *
   * 仅供"存在/活动"维度使用；generation/heartbeat/cancel 归 `ExecutionManager`。
   */
  beginExecution(sessionId: string, executionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    session.activeExecutionId = executionId;
    return true;
  }

  /**
   * PR3（2026-10-09）：结束执行登记。
   *
   * 仅当 `executionId` 匹配才清除 —— 防止"晚到的旧执行"清掉新执行的登记（fencing 一致）。
   */
  endExecution(sessionId: string, executionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    if (session.activeExecutionId !== executionId) return false;
    delete session.activeExecutionId;
    return true;
  }

  /**
   * 关闭会话
   */
  close(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);

    if (!session) {
      return false;
    }

    this.transitionSessionStatus(session, 'closed', 'close');
    session.lastActivityAt = Date.now();

    const event: ChannelSessionEvent = {
      sessionId,
      type: 'closed',
      timestamp: Date.now(),
    };

    this.emit('session:closed', event);
    channelEventBus.publish(ChannelEvents.SESSION_CLOSED, event);

    return true;
  }

  /**
   * 获取或创建会话
   */
  getOrCreate(
    channelId: ChannelId,
    conversationId: string,
    participantId: string,
    participantName?: string
  ): ChannelSession {
    const existing = this.find({
      channelId,
      conversationId,
      participantId,
    });

    if (existing.length > 0) {
      this.touch(existing[0].id);

      return existing[0];
    }

    return this.create(
      channelId,
      conversationId,
      participantId,
      participantName
    );
  }

  /**
   * 清理空闲会话
   *
   * P2-1（4.10）：除标记 idle 外，已关闭会话与"已 idle 且再次超时"的会话直接回收，
   * 确保 session Map 有界（配合模块级 10 分钟定时器）。
   */
  cleanIdle(): number {
    const now = Date.now();
    let count = 0;

    for (const [sessionId, session] of this.sessions.entries()) {
      if (session.status === 'closed') {
        // 已关闭会话直接回收
        this.sessions.delete(sessionId);
        this.unregisterSessionMachine(sessionId);
        count++;
        continue;
      }

      // PR3（2026-10-09）：有执行在跑（activeExecutionId）⇒ 跳过（既不标 idle 也不回收）。
      // 会话"活动"与"执行生命周期"解耦：长任务可能长时间无新消息（lastActivityAt 陈旧），
      // 但执行仍在进行 ⇒ 不得据 lastActivityAt 回收。
      if (session.activeExecutionId) {
        continue;
      }

      if (now - session.lastActivityAt > this.idleTimeout) {
        if (session.status === 'idle') {
          // 已标记 idle 且再次超时 → 回收
          this.sessions.delete(sessionId);
          this.unregisterSessionMachine(sessionId);
          const event: ChannelSessionEvent = {
            sessionId,
            type: 'closed',
            timestamp: now,
          };
          this.emit('session:closed', event);
          channelEventBus.publish(ChannelEvents.SESSION_CLOSED, event);
          count++;
          continue;
        }

        this.transitionSessionStatus(session, 'idle', 'cleanIdle');

        const event: ChannelSessionEvent = {
          sessionId,
          type: 'timeout',
          timestamp: now,
        };

        this.emit('session:timeout', event);
        channelEventBus.publish(ChannelEvents.SESSION_TIMEOUT, event);
        count++;
      }
    }

    return count;
  }

  /**
   * 获取所有会话
   */
  getAll(): ChannelSession[] {
    return Array.from(this.sessions.values());
  }

  /**
   * 获取活跃会话
   */
  getActive(): ChannelSession[] {
    return this.getAll().filter((s) => s.status === 'active');
  }

  /**
   * 获取统计信息
   */
  getStats(): {
    total: number;
    active: number;
    idle: number;
    closed: number;
    byChannel: Record<string, number>;
  } {
    let active = 0;
    let idle = 0;
    let closed = 0;
    const byChannel: Record<string, number> = {};

    for (const session of this.sessions.values()) {
      byChannel[session.channelId] = (byChannel[session.channelId] || 0) + 1;

      if (session.status === 'active') {
        active++;
      } else if (session.status === 'idle' || session.status === 'waiting') {
        idle++;
      } else if (session.status === 'closed') {
        closed++;
      }
    }

    return {
      total: this.sessions.size,
      active,
      idle,
      closed,
      byChannel,
    };
  }

  /**
   * 记录 Inbox 项与渠道会话的关联（委托给 InboxManager.linkSession）
   */
  async linkInboxItem(sessionId: string, inboxItemId: string): Promise<void> {
    try {
      const inboxManager = getChannelServicePorts().inbox.manager();
      await inboxManager.linkSession(sessionId, inboxItemId);
    } catch (err) {
      await handleError(err, {
        module: 'channels:session',
        action: 'linkInboxItem',
        context: { sessionId, inboxItemId },
      });
    }
  }

  /**
   * 查询某渠道会话关联的所有 Inbox 项 ID
   */
  async getInboxItemIds(sessionId: string): Promise<string[]> {
    try {
      const inboxManager = getChannelServicePorts().inbox.manager();
      const items = await inboxManager.getBySession(sessionId);
      return items.map((i) => i.id);
    } catch (err) {
      await handleError(err, {
        module: 'channels:session',
        action: 'getInboxItemIds',
        context: { sessionId },
      });
      return [];
    }
  }
}

export const channelSessionManager = new ChannelSessionManager();

// P2-1（4.10）：空闲会话清理定时器（每 10 分钟），防 session Map 无限增长。
// .unref() 不阻塞进程退出；超时 30min 的空闲会话由 cleanIdle() 回收。
setInterval(
  () => {
    try {
      const cleaned = channelSessionManager.cleanIdle();
      if (cleaned > 0) {
        logger.info(`空闲会话清理完成: ${cleaned} 个`);
      }
    } catch (err) {
      void handleError(err, {
        module: 'channels:session',
        action: 'cleanIdleInterval',
      });
    }
  },
  10 * 60 * 1000
).unref();
