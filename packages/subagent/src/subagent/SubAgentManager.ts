/**
 * 子agent管理核心
 */
import {
  SubAgent,
  SubAgentConfig,
  SubAgentStatus,
  SubAgentType,
  InProcessSubAgentConfig,
  ProcessSubAgentConfig,
  TmuxSubAgentConfig,
  ITermSubAgentConfig,
  CustomSubAgentConfig,
} from './types/SubAgent';
import { SubAgentFactory } from './SubAgentFactory';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('subagent:SubAgentManager');

/**
 * 子agent管理器
 */
export class SubAgentManager {
  private subAgents: Map<string, SubAgent> = new Map();
  private subAgentFactories: Map<string, SubAgentFactory> = new Map();
  private factory: SubAgentFactory;

  /**
   * 构造函数
   * @param factory 子agent工厂
   */
  constructor(factory: SubAgentFactory) {
    this.factory = factory;
  }

  /**
   * 创建子agent
   * @param config 子agent配置
   * @returns 子agent实例
   */
  async createSubAgent(config: SubAgentConfig): Promise<SubAgent> {
    // 检查子agent ID是否已存在
    if (this.subAgents.has(config.id)) {
      throw new AppError(
        `SubAgent with id ${config.id} already exists`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    // 创建子agent
    // issue #1155：优先使用 registerSubAgentType 注册的工厂，避免注册表成为死扩展点
    const registeredFactory = this.subAgentFactories.get(config.type);
    let subAgent: SubAgent;
    if (registeredFactory) {
      subAgent = registeredFactory.createSubAgent(config);
    } else {
      switch (config.type) {
        case SubAgentType.IN_PROCESS:
          subAgent = this.factory.createInProcessSubAgent(
            config as InProcessSubAgentConfig
          );
          break;
        case SubAgentType.PROCESS:
          subAgent = this.factory.createProcessSubAgent(
            config as ProcessSubAgentConfig
          );
          break;
        case SubAgentType.TMUX:
          subAgent = this.factory.createTmuxSubAgent(
            config as TmuxSubAgentConfig
          );
          break;
        case SubAgentType.ITERM:
          subAgent = this.factory.createITermSubAgent(
            config as ITermSubAgentConfig
          );
          break;
        case SubAgentType.CUSTOM:
          subAgent = this.factory.createCustomSubAgent(
            config.type,
            config as CustomSubAgentConfig
          );
          break;
        default:
          throw new AppError(
            `Unknown subagent type: ${config.type}`,
            ErrorCategory.EXECUTION,
            ErrorSeverity.HIGH,
            '1000'
          );
      }
    }

    // B 修复（2026-08-27）：先启动成功再入 Map——原 set 在 start() 前，
    // start 抛错时 Map 残留未启动实例
    try {
      await subAgent.start();
    } catch (startError) {
      // issue #1173：start 失败时回收可能已半启动的实例，stop 失败不覆盖原始 start 错误
      try {
        await subAgent.stop?.();
      } catch (stopError) {
        logger.warn('SubAgent 启动失败后的 stop 清理失败', {
          id: config.id,
          error: String(stopError),
        });
      }
      throw startError;
    }
    this.subAgents.set(config.id, subAgent);

    return subAgent;
  }

  /**
   * 获取子agent
   * @param id 子agent ID
   * @returns 子agent实例
   */
  getSubAgent(id: string): SubAgent | undefined {
    return this.subAgents.get(id);
  }

  /**
   * 获取所有子agent
   * @returns 子agent实例数组
   */
  getSubAgents(): SubAgent[] {
    return Array.from(this.subAgents.values());
  }

  /**
   * 启动子agent
   * @param id 子agent ID
   */
  async startSubAgent(id: string): Promise<void> {
    const subAgent = this.subAgents.get(id);
    if (!subAgent) {
      throw new AppError(
        `SubAgent with id ${id} not found`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    try {
      await subAgent.start();
    } catch (startError) {
      // issue #2017：重新 start 失败时移除失败实例并尝试 stop 回收资源
      try {
        await subAgent.stop?.();
      } catch (stopError) {
        logger.warn('SubAgent 启动失败后的 stop 清理失败', {
          id,
          error: String(stopError),
        });
      }
      this.subAgents.delete(id);
      throw startError;
    }
  }

  /**
   * 停止子agent
   * @param id 子agent ID
   */
  async stopSubAgent(id: string): Promise<void> {
    const subAgent = this.subAgents.get(id);
    if (!subAgent) {
      throw new AppError(
        `SubAgent with id ${id} not found`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    // N4 修复（2026-08-27）：stop 抛错时也确保删除 Map 条目，避免残留
    try {
      await subAgent.stop();
    } finally {
      this.subAgents.delete(id);
    }
  }

  /**
   * 暂停子agent
   * @param id 子agent ID
   */
  async pauseSubAgent(id: string): Promise<void> {
    const subAgent = this.subAgents.get(id);
    if (!subAgent) {
      throw new AppError(
        `SubAgent with id ${id} not found`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    await subAgent.pause();
  }

  /**
   * 恢复子agent
   * @param id 子agent ID
   */
  async resumeSubAgent(id: string): Promise<void> {
    const subAgent = this.subAgents.get(id);
    if (!subAgent) {
      throw new AppError(
        `SubAgent with id ${id} not found`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    await subAgent.resume();
  }

  /**
   * 向子agent发送任务
   * @param id 子agent ID
   * @param task 任务
   */
  async sendTask(id: string, task: any): Promise<void> {
    const subAgent = this.subAgents.get(id);
    if (!subAgent) {
      throw new AppError(
        `SubAgent with id ${id} not found`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    await subAgent.sendMessage(task);
  }

  /**
   * 获取子agent状态
   * @param id 子agent ID
   * @returns 子agent状态
   */
  getSubAgentStatus(id: string): SubAgentStatus {
    const subAgent = this.subAgents.get(id);
    if (!subAgent) {
      throw new AppError(
        `SubAgent with id ${id} not found`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    return subAgent.getStatus();
  }

  /**
   * 注册子agent类型
   * @param type 子agent类型
   * @param factory 子agent工厂
   */
  registerSubAgentType(type: string, factory: SubAgentFactory): void {
    this.subAgentFactories.set(type, factory);
  }

  /**
   * 注销子agent类型
   * @param type 子agent类型
   */
  unregisterSubAgentType(type: string): void {
    this.subAgentFactories.delete(type);
  }

  /**
   * 获取子agent工厂
   * @param type 子agent类型
   * @returns 子agent工厂
   */
  getSubAgentFactory(type: string): SubAgentFactory | undefined {
    return this.subAgentFactories.get(type);
  }

  /**
   * 清理所有子agent
   */
  async cleanup(): Promise<void> {
    const subAgentIds = Array.from(this.subAgents.keys());
    // N4 修复（2026-08-27）：单个失败不中断后续清理（allSettled 语义）
    await Promise.allSettled(subAgentIds.map((id) => this.stopSubAgent(id)));
  }

  /**
   * 获取子agent数量
   * @returns 子agent数量
   */
  size(): number {
    return this.subAgents.size;
  }

  /**
   * 检查子agent是否存在
   * @param id 子agent ID
   * @returns 是否存在
   */
  hasSubAgent(id: string): boolean {
    return this.subAgents.has(id);
  }
}

/**
 * 创建子agent管理器
 * @param factory 子agent工厂
 * @returns 子agent管理器实例
 */
export function createSubAgentManager(
  factory: SubAgentFactory
): SubAgentManager {
  return new SubAgentManager(factory);
}
