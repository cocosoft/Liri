import { SessionMetadata } from './SessionMetadata';
import type { SessionMessage } from './SessionMessage';
import { SessionState } from './SessionState';
import type { SessionSource } from '../key/SessionSource';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('session:models:session');

/**
 * 会话模型接口
 */
export interface Session {
  /**
   * 会话唯一标识符
   */
  id: string;

  /**
   * 会话创建时间
   */
  createdAt: Date;

  /**
   * 会话更新时间
   */
  updatedAt: Date;

  /**
   * 会话元数据
   */
  metadata: SessionMetadata;

  /**
   * 会话状态
   */
  state: SessionState;

  /**
   * 会话消息列表
   */
  messages: SessionMessage[];

  /**
   * 会话来源信息
   */
  source?: SessionSource;
}

/**
 * 会话模型类
 */
export class Session implements Session {
  /**
   * 创建一个新的会话实例
   * @param id 会话ID
   * @param metadata 会话元数据
   * @param state 会话状态
   * @param messages 会话消息列表
   */
  constructor(
    public id: string,
    public metadata: SessionMetadata,
    public state: SessionState,
    public messages: SessionMessage[] = [],
    public createdAt: Date = new Date(),
    public updatedAt: Date = new Date(),
    public source?: SessionSource
  ) {}

  /**
   * 更新会话
   */
  update(): void {
    this.updatedAt = new Date();
  }

  /**
   * 添加消息到会话
   * @param message 会话消息
   */
  addMessage(message: SessionMessage): void {
    this.messages.push(message);
    this.update();
  }

  /**
   * 更新会话元数据
   * @param metadata 会话元数据
   */
  updateMetadata(metadata: Partial<SessionMetadata>): void {
    if (metadata.title !== undefined) this.metadata.title = metadata.title;
    if (metadata.tags !== undefined) this.metadata.tags = metadata.tags;
    if (metadata.mode !== undefined) this.metadata.mode = metadata.mode;
    if (metadata.worktreeState !== undefined)
      this.metadata.worktreeState = metadata.worktreeState;
    if (metadata.prLink !== undefined) this.metadata.prLink = metadata.prLink;
    // P0-fix（H4）：补全静默丢弃的字段 —— model/workspaceId/providerId/
    // tasksOverride/tokenUsage/sessionSource 此前传入后被忽略，调用方以为
    // 元数据更新成功实际未生效（如 token 用量、模型绑定）。
    if (metadata.model !== undefined) this.metadata.model = metadata.model;
    if (metadata.workspaceId !== undefined)
      this.metadata.workspaceId = metadata.workspaceId;
    if (metadata.providerId !== undefined)
      this.metadata.providerId = metadata.providerId;
    if (metadata.tasksOverride !== undefined)
      this.metadata.tasksOverride = metadata.tasksOverride;
    if (metadata.tokenUsage !== undefined)
      this.metadata.tokenUsage = metadata.tokenUsage;
    if (metadata.sessionSource !== undefined)
      this.metadata.sessionSource = metadata.sessionSource;
    this.update();
  }

  /**
   * 更新会话状态
   * @param state 会话状态
   */
  updateState(state: Partial<SessionState>): void {
    const from = this.state.currentState;
    // L1-fix: 走 SessionState.updateState 词汇表校验（SESSION_STATES 8 状态枚举），
    // 原实现直接赋值 currentState 绕过校验，旧值 'active' 可被写入。
    if (state.currentState !== undefined) {
      this.state.updateState(state.currentState);
    }
    if (state.history !== undefined) this.state.history = state.history;
    if (state.config !== undefined) this.state.config = state.config;
    this.update();

    if (state.currentState !== undefined && state.currentState !== from) {
      logger.debug('会话状态切换（Session 层）', {
        sessionId: this.id,
        from,
        to: state.currentState,
      });
    }
  }

  /**
   * 序列化会话
   * @returns 序列化后的会话对象
   */
  toJSON(): object {
    return {
      id: this.id,
      createdAt: this.createdAt.toISOString(),
      updatedAt: this.updatedAt.toISOString(),
      metadata: this.metadata.toJSON(),
      state: this.state.toJSON(),
      messages: this.messages.map((message) => message.toJSON()),
      source: this.source ?? undefined,
    };
  }

  /**
   * 从JSON创建会话
   * @param data JSON数据
   * @returns 会话实例
   */
  static fromJSON(data: any): Session {
    // 2026-12-26（根因）：旧实现直接传 plain object ⇒ SessionStore 缓存路径
    // Session.fromJSON(cached.value.toJSON()) 后 metadata 无 toJSON()，
    // 导致 SessionSupervisor 每 5 分钟抛 `this.metadata.toJSON is not a function`。
    return new Session(
      data.id,
      SessionMetadata.fromJSON(data.metadata ?? {}),
      SessionState.fromJSON(data.state ?? {}),
      data.messages || [],
      new Date(data.createdAt),
      new Date(data.updatedAt),
      data.source
    );
  }
}
