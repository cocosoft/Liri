/**
 * 细粒度权限管理器
 * 负责管理和检查细粒度权限
 */

import type {
  PermissionStorage,
  PermissionRule,
  Role,
  User,
  Resource,
  PermissionContext,
  PermissionDecision,
} from './Permission.js';
import {
  PermissionAction,
  RoleType,
  ResourceType,
  OperationType,
} from './Permission.js';
import { createHash } from 'node:crypto';
import { createFilePermissionStorage } from './FilePermissionStorage.js';
import { evaluatePermissionCondition } from './conditionEvaluator.js';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { TTLCache } from '@openliri/infra/utils/cache';

const logger = getLogger('permission:fineGrainedPermissionManager');

/** 稳定序列化（键排序 + 深度/环保护），供条件感知的缓存键使用 */
function stableSerialize(
  value: unknown,
  seen: WeakSet<object> = new WeakSet(),
  depth = 0
): string {
  if (depth > 8) return '"[depth]"';
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'bigint') return JSON.stringify(value.toString());
    if (typeof value === 'function' || typeof value === 'symbol') {
      return JSON.stringify(String(value));
    }
    return JSON.stringify(value) ?? 'undefined';
  }
  if (seen.has(value)) return '"[circular]"';
  seen.add(value);
  let serialized: string;
  if (Array.isArray(value)) {
    serialized = `[${value
      .map((item) => stableSerialize(item, seen, depth + 1))
      .join(',')}]`;
  } else {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    serialized = `{${keys
      .map(
        (key) =>
          `${JSON.stringify(key)}:${stableSerialize(record[key], seen, depth + 1)}`
      )
      .join(',')}}`;
  }
  seen.delete(value);
  return serialized;
}

/**
 * 细粒度权限管理器类
 */
export class FineGrainedPermissionManager {
  /** 权限存储 */
  private storage: PermissionStorage;
  /** 缓存 */
  private cache: TTLCache<PermissionDecision>;

  /**
   * 构造函数
   * @param storage 权限存储
   */
  constructor(storage?: PermissionStorage) {
    this.storage = storage || createFilePermissionStorage();
    this.cache = new TTLCache<PermissionDecision>(500, 5 * 60 * 1000);
  }

  /**
   * 检查权限
   * @param context 权限上下文
   * @returns 权限决策
   */
  async checkPermission(
    context: PermissionContext
  ): Promise<PermissionDecision> {
    // 生成缓存键：纳入存储版本 ⇒ 文件被其他实例/进程修改后立即失效
    const storageVersion = this.storage.getCacheVersion
      ? await this.storage.getCacheVersion()
      : '';
    const cacheKey = `${this.generateCacheKey(context)}:${storageVersion}`;

    // 检查缓存
    const cached = this.cache.get(cacheKey);
    if (cached) {
      return cached;
    }

    try {
      // 获取用户
      let user: User | null = null;
      if (context.userId) {
        user = await this.storage.getUser(context.userId);
      }

      // 获取用户角色
      const roles = user?.roles || [RoleType.GUEST];

      // 收集所有相关规则
      const rules: PermissionRule[] = [];

      // 获取资源规则
      const resourceRules = await this.storage.getRulesByResource(
        context.resource.id
      );
      rules.push(...resourceRules);

      // 获取角色规则
      for (const role of roles) {
        const roleObj = await this.storage.getRoleByName(role);
        if (roleObj) {
          rules.push(...roleObj.permissions);
          const roleRules = await this.storage.getRulesByRole(roleObj.id);
          rules.push(...roleRules);
        }
      }

      // 获取用户规则
      if (user) {
        rules.push(...user.permissions);
        const userRules = await this.storage.getRulesByUser(user.id);
        rules.push(...userRules);
      }

      // 按优先级排序（数字越小优先级越高）
      rules.sort((a, b) => a.priority - b.priority);

      // 检查规则
      for (const rule of rules) {
        // 检查操作类型
        if (
          rule.operation !== OperationType.ALL &&
          rule.operation !== context.operation
        ) {
          continue;
        }

        // 检查条件
        if (
          rule.condition &&
          !this.evaluateCondition(rule.condition, context)
        ) {
          continue;
        }

        // 找到匹配的规则
        const decision: PermissionDecision = {
          action: rule.action,
          reason: `Matched rule ${rule.id}`,
          ruleId: rule.id,
        };

        // 缓存结果
        this.cache.set(cacheKey, decision);

        return decision;
      }

      // 默认决策
      const defaultDecision: PermissionDecision = {
        action: PermissionAction.ASK,
        reason: 'No matching rules found',
      };

      // 缓存结果
      this.cache.set(cacheKey, defaultDecision);

      return defaultDecision;
    } catch (error) {
      await handleError(error, {
        module: 'permission:fine_grained',
        action: 'check_permission',
      });
      return {
        action: PermissionAction.DENY,
        reason: 'Error checking permission',
      };
    }
  }

  /**
   * 生成缓存键
   * @param context 权限上下文
   * @returns 缓存键
   */
  private generateCacheKey(context: PermissionContext): string {
    const payload = stableSerialize({
      userId: context.userId || 'anonymous',
      role: context.role || 'guest',
      resource: {
        id: context.resource?.id,
        type: context.resource?.type,
        name: context.resource?.name,
        path: context.resource?.path,
      },
      operation: context.operation,
      input: context.input ?? null,
      environment: context.environment ?? null,
    });
    return createHash('sha256').update(payload).digest('hex');
  }

  /**
   * 评估条件（仅接受声明式 JSON；非法/恶意条件按不匹配处理）
   * @param condition 条件表达式
   * @param context 权限上下文
   * @returns 条件是否满足
   */
  private evaluateCondition(
    condition: string,
    context: PermissionContext
  ): boolean {
    try {
      return evaluatePermissionCondition(condition, context);
    } catch (error) {
      logger.warn('细粒度权限规则条件非法，按不匹配处理', {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /**
   * 添加权限规则
   * @param rule 权限规则
   * @returns 规则ID
   */
  async addRule(rule: PermissionRule): Promise<string> {
    const id = await this.storage.saveRule(rule);
    this.clearCache();
    return id;
  }

  /**
   * 更新权限规则
   * @param rule 权限规则
   */
  async updateRule(rule: PermissionRule): Promise<void> {
    await this.storage.updateRule(rule);
    this.clearCache();
  }

  /**
   * 删除权限规则
   * @param id 规则ID
   */
  async deleteRule(id: string): Promise<void> {
    await this.storage.deleteRule(id);
    this.clearCache();
  }

  /**
   * 添加资源
   * @param resource 资源
   * @returns 资源ID
   */
  async addResource(resource: Resource): Promise<string> {
    const id = await this.storage.saveResource(resource);
    this.clearCache();
    return id;
  }

  /**
   * 获取资源
   * @param id 资源ID
   * @returns 资源
   */
  async getResource(id: string): Promise<Resource | null> {
    return await this.storage.getResource(id);
  }

  /**
   * 根据路径获取资源
   * @param path 资源路径
   * @param type 资源类型
   * @returns 资源
   */
  async getResourceByPath(
    path: string,
    type: ResourceType
  ): Promise<Resource | null> {
    return await this.storage.getResourceByPath(path, type);
  }

  /**
   * 添加用户
   * @param user 用户
   * @returns 用户ID
   */
  async addUser(user: User): Promise<string> {
    const id = await this.storage.saveUser(user);
    this.clearCache();
    return id;
  }

  /**
   * 获取用户
   * @param id 用户ID
   * @returns 用户
   */
  async getUser(id: string): Promise<User | null> {
    return await this.storage.getUser(id);
  }

  /**
   * 添加角色
   * @param role 角色
   * @returns 角色ID
   */
  async addRole(role: Role): Promise<string> {
    const id = await this.storage.saveRole(role);
    this.clearCache();
    return id;
  }

  /**
   * 获取角色
   * @param id 角色ID
   * @returns 角色
   */
  async getRole(id: string): Promise<Role | null> {
    return await this.storage.getRole(id);
  }

  /**
   * 清除缓存
   */
  clearCache(): void {
    this.cache.clear();
  }

  /**
   * 获取权限存储
   * @returns 权限存储
   */
  getStorage(): PermissionStorage {
    return this.storage;
  }
}

/**
 * 创建细粒度权限管理器实例
 * @param storage 权限存储
 * @returns 细粒度权限管理器实例
 */
export function createFineGrainedPermissionManager(
  storage?: PermissionStorage
): FineGrainedPermissionManager {
  return new FineGrainedPermissionManager(storage);
}

/**
 * 进程内**单例**（2026-11-11，P2-4）。
 *
 * 为什么需要：`FilePermissionStorage` 的 mtime 读缓存是**实例字段**，
 * 而工具判定（`PermissionManager.checkFineGrainedRules`）每次都会创建管理器 ⇒
 * 缓存永不命中，且构造函数还会做 4 次 `existsSync` 并打一条 INFO（每次工具调用一条）。
 * 单例让「一次解析、后续按 mtime 复用」真正生效。
 *
 * 写入方（CLI / HTTP 命令层）走独立实例落盘 ⇒ 文件 mtime 变化会被本单例的
 * `readFile` 检测到并重读，不存在「写了读不到」的窗口。
 *
 * 需要注入自定义存储（测试 / 多租户实验）时仍用
 * {@link createFineGrainedPermissionManager}，不要走本单例。
 */
let fineGrainedSingleton: FineGrainedPermissionManager | null = null;

export function getFineGrainedPermissionManager(): FineGrainedPermissionManager {
  fineGrainedSingleton ??= new FineGrainedPermissionManager();
  return fineGrainedSingleton;
}
