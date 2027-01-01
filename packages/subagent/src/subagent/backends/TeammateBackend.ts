/**
 * Teammate后端接口
 * 定义不同类型teammate的通用接口
 * */

import type { Message } from '@modules/session/types/message';
import type {
  SubAgent,
  SubAgentConfig,
} from '@modules/subagent/types/SubAgent';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('subagent:backends:TeammateBackend');

export interface TeammateConfig {
  name: string;
  model?: string;
  description?: string;
  capabilities?: string[];
  memoryLimit?: number;
  systemPrompt?: string;
  tools?: any[];
}

export interface TeammateHandle {
  id: string;
  name: string;
  backend: TeammateBackend;
  agent: SubAgent;
  config: TeammateConfig;
  status: TeammateStatus;
  createdAt: number;
}

export type MessageHandler = (message: Message) => void;
export type TeammateStatusHandler = (status: TeammateStatus) => void;

export type TeammateStatus =
  | 'pending'
  | 'starting'
  | 'running'
  | 'stopping'
  | 'stopped'
  | 'error';

/** 队友后端状态转移规则表（唯一转移事实源，2027-01-02 迁移） */
export const TEAMMATE_TRANSITIONS: Record<TeammateStatus, TeammateStatus[]> = {
  pending: ['starting', 'stopping', 'stopped', 'error'],
  starting: ['running', 'stopping', 'stopped', 'error'],
  running: ['stopping', 'stopped', 'error'],
  stopping: ['stopped', 'error'],
  stopped: ['starting', 'error'],
  error: ['starting', 'stopping', 'stopped', 'error'],
};

export type TeammateBackendType = 'in_process' | 'tmux' | 'iterm' | 'pane';

export interface TeammateBackend {
  readonly type: TeammateBackendType;

  spawn(config: TeammateConfig): Promise<TeammateHandle>;

  kill(handle: TeammateHandle): Promise<void>;

  sendMessage(handle: TeammateHandle, message: Message): Promise<void>;

  onMessage(handle: TeammateHandle, callback: MessageHandler): void;

  offMessage(handle: TeammateHandle, callback: MessageHandler): void;

  getStatus(handle: TeammateHandle): Promise<TeammateStatus>;

  onStatusChange(handle: TeammateHandle, callback: TeammateStatusHandler): void;

  restart(handle: TeammateHandle): Promise<void>;

  isHealthy(handle: TeammateHandle): Promise<boolean>;
}

export interface TeammateBackendFactory {
  createBackend(type: TeammateBackendType): TeammateBackend;
  getSupportedTypes(): TeammateBackendType[];
}

export abstract class BaseTeammateBackend implements TeammateBackend {
  abstract readonly type: TeammateBackendType;

  protected handles: Map<string, TeammateHandle> = new Map();
  protected messageHandlers: Map<string, Set<MessageHandler>> = new Map();
  protected statusHandlers: Map<string, Set<TeammateStatusHandler>> = new Map();

  async spawn(config: TeammateConfig): Promise<TeammateHandle> {
    const id = `${this.type}-${config.name}-${Date.now()}`;
    const handle: TeammateHandle = {
      id,
      name: config.name,
      backend: this,
      agent: null as unknown as SubAgent,
      config,
      status: 'pending',
      createdAt: Date.now(),
    };

    this.handles.set(id, handle);
    this.messageHandlers.set(id, new Set());
    this.statusHandlers.set(id, new Set());

    this.updateStatus(handle, 'starting');

    let createdAgent: SubAgent | null = null;
    try {
      const agent = await this.createAgent(config);
      createdAgent = agent;
      // issue #1013：与 SubAgentManager 同口径 —— start 成功后才置 running/入表
      await agent.start?.();
      handle.agent = agent;
      this.updateStatus(handle, 'running');
      return handle;
    } catch (error) {
      // issue #2011：start 失败回收已创建的半启动 agent
      if (createdAgent) {
        try {
          await createdAgent.stop?.();
        } catch (stopError) {
          logger.warn('Teammate spawn 失败后的 stop 清理失败', {
            id: handle.id,
            error: String(stopError),
          });
        }
      }
      // BUG 7 修复（2026-08-27）：createAgent 失败时清理已注册的 handle
      //（原残留：manager 因 await 抛错不持有，backend 内部 Map 永久残留）
      this.updateStatus(handle, 'error');
      this.handles.delete(handle.id);
      this.messageHandlers.delete(handle.id);
      this.statusHandlers.delete(handle.id);
      throw error;
    }
  }

  async kill(handle: TeammateHandle): Promise<void> {
    this.updateStatus(handle, 'stopping');

    try {
      if (handle.agent) {
        await handle.agent.stop?.();
      }
      // BUG 14 修复（2026-08-27）：先发 stopped 事件再删 statusHandlers——
      // 原顺序导致 TeammateManager.handleStatusChange 永远收不到 stopped
      this.updateStatus(handle, 'stopped');
      this.handles.delete(handle.id);
      this.messageHandlers.delete(handle.id);
      this.statusHandlers.delete(handle.id);
    } catch (error) {
      // issue #896：stop 失败同属失败收口 —— Manager 收到 error 已移除活跃记录，
      // 后端也必须删除句柄/处理器，避免留下无法寻址的孤儿 handle。
      this.updateStatus(handle, 'error');
      this.handles.delete(handle.id);
      this.messageHandlers.delete(handle.id);
      this.statusHandlers.delete(handle.id);
      throw error;
    }
  }

  async sendMessage(handle: TeammateHandle, message: Message): Promise<void> {
    if (!handle.agent) {
      throw new AppError(
        `Teammate ${handle.id} has no agent`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    const agent = handle.agent as any;
    if (typeof agent.sendMessage === 'function') {
      await agent.sendMessage(message);
    } else if (typeof agent.handleMessage === 'function') {
      await agent.handleMessage(message);
    } else {
      // BUG 10 修复（2026-08-27）：无消息处理函数时抛错而非静默成功
      throw new AppError(
        `Teammate ${handle.name} 不支持消息投递（无 sendMessage/handleMessage）`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }
  }

  onMessage(handle: TeammateHandle, callback: MessageHandler): void {
    const handlers = this.messageHandlers.get(handle.id);
    if (handlers) {
      handlers.add(callback);
    }
  }

  offMessage(handle: TeammateHandle, callback: MessageHandler): void {
    const handlers = this.messageHandlers.get(handle.id);
    if (handlers) {
      handlers.delete(callback);
    }
  }

  async getStatus(handle: TeammateHandle): Promise<TeammateStatus> {
    return handle.status;
  }

  onStatusChange(
    handle: TeammateHandle,
    callback: TeammateStatusHandler
  ): void {
    const handlers = this.statusHandlers.get(handle.id);
    if (handlers) {
      handlers.add(callback);
    }
  }

  async restart(handle: TeammateHandle): Promise<void> {
    try {
      this.updateStatus(handle, 'stopping');

      if (handle.agent) {
        await handle.agent.stop?.();
      }

      this.updateStatus(handle, 'starting');

      let createdAgent: SubAgent | null = null;
      try {
        const agent = await this.createAgent(handle.config);
        createdAgent = agent;
        // issue #1013：重启后的新 agent 同样必须 start 才能进入 RUNNING
        await agent.start?.();
        handle.agent = agent;
        this.updateStatus(handle, 'running');
      } catch (startError) {
        // issue #2011：restart 失败同样 stop 回收半创建 agent
        if (createdAgent) {
          try {
            await createdAgent.stop?.();
          } catch (stopError) {
            logger.warn('Teammate restart 失败后的 stop 清理失败', {
              id: handle.id,
              error: String(stopError),
            });
          }
        }
        throw startError;
      }
    } catch (error) {
      // issue #889：与 spawn() 失败清理同口径 —— Manager 收到 error 会移除活跃
      // 记录，后端也必须删除句柄/处理器，否则留下无法寻址的孤儿 handle。
      this.updateStatus(handle, 'error');
      this.handles.delete(handle.id);
      this.messageHandlers.delete(handle.id);
      this.statusHandlers.delete(handle.id);
      throw error;
    }
  }

  async isHealthy(handle: TeammateHandle): Promise<boolean> {
    if (handle.status !== 'running') {
      return false;
    }

    if (!handle.agent) {
      return false;
    }

    const agent = handle.agent as any;
    if (typeof agent.isHealthy === 'function') {
      return agent.isHealthy();
    }

    return true;
  }

  protected abstract createAgent(config: TeammateConfig): Promise<SubAgent>;

  protected updateStatus(handle: TeammateHandle, status: TeammateStatus): void {
    handle.status = status;
    const handlers = this.statusHandlers.get(handle.id);
    if (handlers) {
      handlers.forEach((callback) => callback(status));
    }
  }

  protected notifyMessage(handle: TeammateHandle, message: Message): void {
    const handlers = this.messageHandlers.get(handle.id);
    if (handlers) {
      handlers.forEach((callback) => callback(message));
    }
  }

  protected getHandle(id: string): TeammateHandle | undefined {
    return this.handles.get(id);
  }

  protected getAllHandles(): TeammateHandle[] {
    return Array.from(this.handles.values());
  }
}
