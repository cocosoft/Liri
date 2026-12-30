/**
 * Teammate管理器
 * 管理多个teammate的生命周期
 * */

import type { Message } from '@modules/session/types/message';
import {
  TeammateBackend,
  TeammateConfig,
  TeammateHandle,
  TeammateBackendType,
  TeammateStatus,
  MessageHandler,
} from './backends/TeammateBackend';
import { InProcessTeammateBackend } from './backends/InProcessTeammateBackend';
import { getLogger } from '@openliri/infra/monitoring';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { getTaskConcurrencyLimits } from '@openliri/infra/constants/taskLimits';

const logger = getLogger('subagent:teammateManager');

export interface TeamManagerConfig {
  maxTeammates?: number;
  defaultBackendType?: TeammateBackendType;
  enableMessageBroadcast?: boolean;
  enableStatusTracking?: boolean;
}

export interface TeamMember {
  handle: TeammateHandle;
  joinedAt: number;
  lastActiveAt: number;
  messageCount: number;
}

export class TeammateManager {
  private backends: Map<TeammateBackendType, TeammateBackend> = new Map();
  private activeTeammates: Map<string, TeammateHandle> = new Map();
  private teamMembers: Map<string, TeamMember> = new Map();
  private messageHistory: Map<string, Message[]> = new Map();
  private config: TeamManagerConfig;
  private globalMessageHandlers: Set<MessageHandler> = new Set();
  /** issue #1135：在途 spawn 的名称/名额占位（避免检查与 await 之间被并发绕过） */
  private pendingSpawnNames: Set<string> = new Set();
  private pendingSpawnCount = 0;

  constructor(config: TeamManagerConfig = {}) {
    this.config = {
      // 1-4（2026-09-03）：默认值收敛到 tasks/limits.ts（env TASK_MAX_TEAMMATES）；显式 config 仍优先
      maxTeammates: getTaskConcurrencyLimits().maxTeammates,
      defaultBackendType: 'in_process',
      enableMessageBroadcast: true,
      enableStatusTracking: true,
      ...config,
    };

    this.registerBuiltInBackends();
  }

  private registerBuiltInBackends(): void {
    this.registerBackend('in_process', new InProcessTeammateBackend());
  }

  registerBackend(type: TeammateBackendType, backend: TeammateBackend): void {
    if (this.backends.has(type)) {
      logger.warning(`Backend type ${type} already registered, replacing...`);
    }
    this.backends.set(type, backend);
  }

  async spawnTeammate(
    type: TeammateBackendType,
    config: TeammateConfig
  ): Promise<TeammateHandle> {
    const limit =
      this.config.maxTeammates ?? getTaskConcurrencyLimits().maxTeammates;
    if (this.activeTeammates.size + this.pendingSpawnCount >= limit) {
      throw new AppError(
        `Maximum number of teammates (${limit}) reached`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    const backend = this.backends.get(type);
    if (!backend) {
      throw new AppError(
        `Backend type ${type} not registered`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    const existingTeammate = this.findTeammateByName(config.name);
    if (existingTeammate || this.pendingSpawnNames.has(config.name)) {
      throw new AppError(
        `Teammate with name ${config.name} already exists`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    // issue #1135：检查通过后同步占位（名称 + 名额），await 期间并发 spawn 必须被拒
    this.pendingSpawnCount++;
    this.pendingSpawnNames.add(config.name);
    try {
      const handle = await backend.spawn(config);
      this.activeTeammates.set(handle.id, handle);

      this.teamMembers.set(handle.id, {
        handle,
        joinedAt: Date.now(),
        lastActiveAt: Date.now(),
        messageCount: 0,
      });

      this.messageHistory.set(handle.id, []);

      if (this.config.enableStatusTracking) {
        backend.onStatusChange(handle, (status) => {
          this.handleStatusChange(handle.id, status);
        });
      }

      logger.info(`Teammate ${config.name} (${type}) spawned successfully`);
      return handle;
    } finally {
      this.pendingSpawnCount--;
      this.pendingSpawnNames.delete(config.name);
    }
  }

  async killTeammate(teammateId: string): Promise<void> {
    const handle = this.activeTeammates.get(teammateId);
    if (!handle) {
      throw new AppError(
        `Teammate ${teammateId} not found`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    try {
      await handle.backend.kill(handle);
    } finally {
      // kill 异常路径清理（2026-08-27）：agent.stop 抛错时也确保不残留
      this.activeTeammates.delete(teammateId);
      this.teamMembers.delete(teammateId);
      this.messageHistory.delete(teammateId);
    }

    logger.info(`Teammate ${teammateId} terminated`);
  }

  async sendMessageToTeammate(
    teammateId: string,
    message: Message
  ): Promise<void> {
    // 缺陷 1 修复（2026-08-26）：先按 ID 精确匹配，未命中再按名字回退——
    // SendMessageTool 投递时 to 是接收者名字（如 "worker"），而 teammate ID 含
    // 时间戳不可预测（inprocess-worker-<ts>），原仅 get(id) 恒失败（假投递）
    const handle =
      this.activeTeammates.get(teammateId) ??
      this.findTeammateByName(teammateId);
    if (!handle) {
      throw new AppError(
        `Teammate ${teammateId} not found`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    await handle.backend.sendMessage(handle, message);
    // BUG 8 修复（2026-08-27）：统计按 handle.id 更新——原用传入的 teammateId
    //（名字）作 key，teamMembers 以 handle.id 为 key，lastActiveAt/messageCount 永不更新
    this.updateLastActive(handle.id);
    this.recordMessage(handle.id, message);
  }

  async broadcastMessage(message: Message): Promise<void> {
    if (!this.config.enableMessageBroadcast) {
      throw new AppError(
        'Message broadcast is disabled',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    const promises = Array.from(this.activeTeammates.values()).map((handle) =>
      handle.backend
        .sendMessage(handle, message)
        .then(() => {
          // issue #1140：广播成功投递与单播同口径更新成员统计/历史
          this.updateLastActive(handle.id);
          this.recordMessage(handle.id, message);
        })
        .catch((error) => {
          logger.error(`Failed to send broadcast to ${handle.name}:`, {
            error,
          });
        })
    );

    await Promise.allSettled(promises);
    this.globalMessageHandlers.forEach((handler) => handler(message));
  }

  async broadcastMessageExcluding(
    message: Message,
    excludeTeammateId: string
  ): Promise<void> {
    // issue #2015：与 broadcastMessage 同口径受 enableMessageBroadcast 约束并通知全局处理器
    if (!this.config.enableMessageBroadcast) {
      throw new AppError(
        'Message broadcast is disabled',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }
    const promises = Array.from(this.activeTeammates.values())
      .filter((handle) => handle.id !== excludeTeammateId)
      .map((handle) =>
        handle.backend
          .sendMessage(handle, message)
          .then(() => {
            // issue #1140：排除式广播同样只对成功接收者记账
            this.updateLastActive(handle.id);
            this.recordMessage(handle.id, message);
          })
          .catch((error) => {
            logger.error(`Failed to send message to ${handle.name}:`, {
              error,
            });
          })
      );

    await Promise.allSettled(promises);
    this.globalMessageHandlers.forEach((handler) => handler(message));
  }

  async terminateAll(): Promise<void> {
    const teammateIds = Array.from(this.activeTeammates.keys());
    await Promise.allSettled(teammateIds.map((id) => this.killTeammate(id)));

    logger.info(`All ${teammateIds.length} teammates terminated`);
  }

  onTeammateMessage(teammateId: string, callback: MessageHandler): void {
    const handle = this.activeTeammates.get(teammateId);
    if (!handle) {
      throw new AppError(
        `Teammate ${teammateId} not found`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    handle.backend.onMessage(handle, callback);
  }

  onGlobalMessage(callback: MessageHandler): () => void {
    this.globalMessageHandlers.add(callback);
    return () => {
      this.globalMessageHandlers.delete(callback);
    };
  }

  getTeammate(teammateId: string): TeammateHandle | undefined {
    return this.activeTeammates.get(teammateId);
  }

  getTeammateByName(name: string): TeammateHandle | undefined {
    return this.findTeammateByName(name);
  }

  getActiveTeammates(): TeammateHandle[] {
    return Array.from(this.activeTeammates.values());
  }

  getTeamMembers(): TeamMember[] {
    return Array.from(this.teamMembers.values());
  }

  getTeammateCount(): number {
    return this.activeTeammates.size;
  }

  async getTeammateStatus(teammateId: string): Promise<TeammateStatus> {
    const handle = this.activeTeammates.get(teammateId);
    if (!handle) {
      throw new AppError(
        `Teammate ${teammateId} not found`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    return handle.backend.getStatus(handle);
  }

  async restartTeammate(teammateId: string): Promise<void> {
    const handle = this.activeTeammates.get(teammateId);
    if (!handle) {
      throw new AppError(
        `Teammate ${teammateId} not found`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    await handle.backend.restart(handle);
    logger.info(`Teammate ${teammateId} restarted`);
  }

  getMessageHistory(teammateId: string): Message[] {
    return this.messageHistory.get(teammateId) || [];
  }

  private findTeammateByName(name: string): TeammateHandle | undefined {
    for (const handle of this.activeTeammates.values()) {
      if (handle.name === name) {
        return handle;
      }
    }
    return undefined;
  }

  private updateLastActive(teammateId: string): void {
    const member = this.teamMembers.get(teammateId);
    if (member) {
      member.lastActiveAt = Date.now();
    }
  }

  private recordMessage(teammateId: string, message: Message): void {
    const member = this.teamMembers.get(teammateId);
    if (member) {
      member.messageCount++;
    }

    const history = this.messageHistory.get(teammateId);
    if (history) {
      history.push(message);

      const maxHistorySize = 1000;
      if (history.length > maxHistorySize) {
        history.shift();
      }
    }
  }

  private handleStatusChange(teammateId: string, status: TeammateStatus): void {
    logger.info(`Teammate ${teammateId} status changed to ${status}`);

    if (status === 'stopped' || status === 'error') {
      this.activeTeammates.delete(teammateId);
      this.teamMembers.delete(teammateId);
      // N2 修复（2026-08-27）：非 killTeammate 路径（agent 自发停止）同样清理
      // messageHistory——原只删 activeTeammates/teamMembers，Map 残留
      this.messageHistory.delete(teammateId);
    }
  }

  async isHealthy(teammateId: string): Promise<boolean> {
    const handle = this.activeTeammates.get(teammateId);
    if (!handle) {
      return false;
    }

    // issue #2016：running + agent 存在 + backend 健康检查全部通过才算健康
    if (handle.status !== 'running' || !handle.agent) {
      return false;
    }
    try {
      return await handle.backend.isHealthy(handle);
    } catch {
      return false;
    }
  }

  async getTeamHealth(): Promise<{
    total: number;
    healthy: number;
    unhealthy: number;
    details: Record<string, boolean>;
  }> {
    const details: Record<string, boolean> = {};
    let healthy = 0;

    for (const id of this.activeTeammates.keys()) {
      const isHealthy = await this.isHealthy(id);
      details[id] = isHealthy;
      if (isHealthy) {
        healthy++;
      }
    }

    return {
      total: this.activeTeammates.size,
      healthy,
      unhealthy: this.activeTeammates.size - healthy,
      details,
    };
  }
}

let globalTeammateManager: TeammateManager | null = null;

export function getTeammateManager(): TeammateManager {
  if (!globalTeammateManager) {
    globalTeammateManager = new TeammateManager();
  }
  return globalTeammateManager;
}

export function setTeammateManager(manager: TeammateManager): void {
  globalTeammateManager = manager;
}
