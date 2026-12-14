/**
 * KernelServiceRegistry — 内核服务注册表
 * 采用服务定位器模式（非 DI 容器），提供对内核服务的统一访问入口
 * 支持按服务名称注册、按名称获取、检查所有注册服务
 * 支持基于插件 ID 的访问控制（白名单模式）
 * 4.4：继承 EventEmitter，register() 发射 serviceRegistered 事件，供响应式加载订阅
 */

import { EventEmitter } from 'events';
import { getLogger } from '@openliri/infra/monitoring';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';

const logger = getLogger('plugins:api:kernelServiceRegistry');

/**
 * 内核服务标识符枚举
 * 统一管理所有可注册的内核服务名称，避免魔法字符串
 */
export enum KernelServiceId {
  PLUGIN_LOADER = 'kernel.pluginLoader',
  PLUGIN_REGISTRY = 'kernel.pluginRegistry',
  LIFECYCLE_MANAGER = 'kernel.lifecycleManager',
  DEPENDENCY_MANAGER = 'kernel.dependencyManager',
  CONFIG_MANAGER = 'kernel.configManager',
  EVENT_SYSTEM = 'kernel.eventSystem',
  ERROR_SERVICE = 'kernel.errorService',
  DIContainer = 'kernel.diContainer',

  /** 会话管理服务（修复 PLUGIN_LOADER 语义错位：session API 不再复用 pluginLoader 标识） */
  SESSION_MANAGER = 'kernel.sessionManager',

  /** 插件 API 访问控制标识 */
  COMMAND_API = 'kernel.api.command',
  TOOL_API = 'kernel.api.tool',
  SETTINGS_API = 'kernel.api.settings',
  RESOURCE_API = 'kernel.api.resource',
}

/** 服务键（A2b）：内置枚举 | 内核命名空间 | 插件命名空间 `plugin.<pluginId>.<name>` */
export type KernelServiceKey =
  | KernelServiceId
  | `kernel.${string}`
  | `plugin.${string}.${string}`;

/** 访问授权项（A2b）：具体服务键或命名空间通配（`*` / `plugin.<id>.*` / `kernel.*`） */
export type KernelServiceGrant =
  | KernelServiceKey
  | '*'
  | `kernel.*`
  | `kernel.${string}.*`
  | `plugin.*`
  | `plugin.${string}.*`;

/** 服务注册事件数据 */
export interface ServiceRegisteredEvent {
  serviceId: KernelServiceKey;
  instance: unknown;
  timestamp: number;
}

/** 服务注销事件数据（A2b：供宿主停用/挂起依赖方） */
export interface ServiceUnregisteredEvent {
  serviceId: KernelServiceKey;
  ownerPluginId?: string;
  timestamp: number;
}

/**
 * 服务访问权限条目
 * 定义某个插件可以访问哪些内核服务（支持命名空间通配）
 */
export interface ServiceAccessEntry {
  pluginId: string;
  allowedServices: KernelServiceGrant[];
}

/** 授权匹配：精确键或通配命名空间（以 `.*` 结尾；`*` 匹配任意） */
function matchesGrant(grant: string, key: string): boolean {
  if (grant === '*' || grant === key) return true;
  if (grant.endsWith('.*')) {
    return key.startsWith(grant.slice(0, -1));
  }
  return false;
}

/**
 * 内核服务注册表
 * 轻量级服务定位器，仅存储和返回已注册的服务实例
 */
export class KernelServiceRegistry extends EventEmitter {
  /** 服务注册事件（4.4 响应式加载订阅） */
  static readonly SERVICE_REGISTERED = 'serviceRegistered';
  /** 服务注销事件（A2b：宿主据此挂起/停用依赖方） */
  static readonly SERVICE_UNREGISTERED = 'serviceUnregistered';

  private services: Map<string, any> = new Map();
  private accessControl: Map<string, Set<string>> = new Map();
  /** 服务归属：仅登记插件提供的服务（内核服务无 owner） */
  private serviceOwners: Map<string, string> = new Map();
  /** 默认 false；生产路径无开启点（A2a 审计 2026-12-14），仅 dev/test 可显式开启 */
  private allowAllPlugins = false;

  /** A2b：校验注册键与归属（kernel.* 仅内核；plugin.* 必须归 owner 且形如 plugin.<owner>.<name>） */
  private assertValidRegistration(
    key: KernelServiceKey,
    ownerPluginId?: string
  ): void {
    const isKernelNamespace = key.startsWith('kernel.');
    const isPluginNamespace = key.startsWith('plugin.');

    if (!isKernelNamespace && !isPluginNamespace) {
      throw new AppError(
        `Invalid kernel service key: ${key}`,
        ErrorCategory.VALIDATION,
        ErrorSeverity.HIGH,
        'KERNEL_SERVICE_INVALID_KEY',
        { serviceId: key }
      );
    }

    if (isKernelNamespace) {
      if (ownerPluginId) {
        throw new AppError(
          `Plugin "${ownerPluginId}" is not allowed to register kernel namespace service: ${key}`,
          ErrorCategory.PERMISSION,
          ErrorSeverity.HIGH,
          'KERNEL_SERVICE_KERNEL_NAMESPACE_FORBIDDEN',
          { serviceId: key, ownerPluginId }
        );
      }
      if (key === 'kernel.' || key.endsWith('.*')) {
        throw new AppError(
          `Invalid kernel service key: ${key}`,
          ErrorCategory.VALIDATION,
          ErrorSeverity.HIGH,
          'KERNEL_SERVICE_INVALID_KEY',
          { serviceId: key }
        );
      }
      return;
    }

    // plugin.* 命名空间：必须声明 owner，且键必须位于 plugin.<owner>.<name>
    if (!ownerPluginId) {
      throw new AppError(
        `Plugin service requires an owner pluginId: ${key}`,
        ErrorCategory.VALIDATION,
        ErrorSeverity.HIGH,
        'KERNEL_SERVICE_OWNER_REQUIRED',
        { serviceId: key }
      );
    }
    const prefix = `plugin.${ownerPluginId}.`;
    if (
      !key.startsWith(prefix) ||
      key.length <= prefix.length ||
      key.endsWith('.*')
    ) {
      throw new AppError(
        `Plugin "${ownerPluginId}" is not allowed to register service outside its namespace: ${key}`,
        ErrorCategory.PERMISSION,
        ErrorSeverity.HIGH,
        'KERNEL_SERVICE_NAMESPACE_DENIED',
        { serviceId: key, ownerPluginId }
      );
    }
  }

  /**
   * 注册内核/插件服务实例
   * @param serviceId 服务键（枚举 / kernel.* / plugin.<owner>.<name>）
   * @param instance 服务实例
   * @param ownerPluginId 插件提供方的 pluginId（plugin.* 必填；kernel.* 禁止填写）
   */
  register<T>(
    serviceId: KernelServiceKey,
    instance: T,
    ownerPluginId?: string
  ): void {
    const key = serviceId;

    this.assertValidRegistration(key, ownerPluginId);

    if (this.services.has(key)) {
      // A2a：重复注册 fail-fast（不再 warning 后覆盖）
      throw new AppError(
        `Kernel service already registered: ${key}`,
        ErrorCategory.VALIDATION,
        ErrorSeverity.HIGH,
        'KERNEL_SERVICE_ALREADY_REGISTERED',
        { serviceId: key }
      );
    }

    this.services.set(key, instance);
    if (ownerPluginId) {
      this.serviceOwners.set(key, ownerPluginId);
    }
    logger.info(`✅ Kernel service registered: ${key}`);

    // 4.4：发射服务注册事件，供响应式加载（pending 插件自动激活）订阅
    this.emit(KernelServiceRegistry.SERVICE_REGISTERED, {
      serviceId: key,
      instance,
      timestamp: Date.now(),
    } satisfies ServiceRegisteredEvent);
  }

  /**
   * 注销服务实例（A2a/A2b）
   * 权限：内核调用（不传 requesterPluginId）或服务 owner 插件；其他插件 ⇒ fail-fast。
   * 不存在的服务：幂等 no-op。
   */
  unregister(serviceId: KernelServiceKey, requesterPluginId?: string): void {
    const key = serviceId;

    if (requesterPluginId) {
      const owner = this.serviceOwners.get(key);
      if (owner !== requesterPluginId) {
        throw new AppError(
          `Plugin "${requesterPluginId}" is not allowed to unregister service: ${key}`,
          ErrorCategory.PERMISSION,
          ErrorSeverity.HIGH,
          'KERNEL_SERVICE_UNREGISTER_DENIED',
          {
            serviceId: key,
            requesterPluginId,
            owner: owner ?? null,
          }
        );
      }
    }

    if (!this.services.has(key)) {
      logger.debug(`Kernel service not registered, skip unregister: ${key}`);
      return;
    }

    const ownerPluginId = this.serviceOwners.get(key);
    this.services.delete(key);
    this.serviceOwners.delete(key);
    logger.info(`🗑️ Kernel service unregistered: ${key}`);
    this.emit(KernelServiceRegistry.SERVICE_UNREGISTERED, {
      serviceId: key,
      ownerPluginId,
      timestamp: Date.now(),
    } satisfies ServiceUnregisteredEvent);
  }

  /**
   * 获取内核服务实例（带访问控制）
   * @param serviceId 服务标识符
   * @param pluginId 发起请求的插件 ID（可选，用于访问控制）
   * @returns 服务实例
   */
  resolve<T>(serviceId: KernelServiceKey, pluginId?: string): T {
    const key = serviceId;

    if (pluginId && !this.allowAllPlugins) {
      const allowed = this.accessControl.get(pluginId);
      if (!allowed || ![...allowed].some((grant) => matchesGrant(grant, key))) {
        throw new AppError(
          `Plugin "${pluginId}" is not allowed to access service: ${key}`,
          ErrorCategory.PERMISSION,
          ErrorSeverity.HIGH,
          'KERNEL_SERVICE_ACCESS_DENIED'
        );
      }
    }

    const instance = this.services.get(key);

    if (!instance) {
      throw new AppError(
        `Kernel service not registered: ${key}`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'KERNEL_SERVICE_NOT_FOUND'
      );
    }

    return instance as T;
  }

  /**
   * 获取内核服务实例（不检查访问控制，仅供内核模块内部使用）
   * @param serviceId 服务标识符
   * @returns 服务实例，不存在时返回 undefined
   */
  resolveInternal<T>(serviceId: KernelServiceKey): T | undefined {
    return this.services.get(serviceId) as T | undefined;
  }

  /**
   * 设置插件对特定服务的访问权限
   * @param pluginId 插件 ID
   * @param allowedServices 允许访问的服务列表
   */
  grantAccess(pluginId: string, allowedServices: KernelServiceGrant[]): void {
    const existing = this.accessControl.get(pluginId) || new Set();

    for (const service of allowedServices) {
      existing.add(service);
    }

    this.accessControl.set(pluginId, existing);
  }

  /**
   * 撤销插件对所有服务的访问权限
   * @param pluginId 插件 ID
   */
  revokeAccess(pluginId: string): void {
    this.accessControl.delete(pluginId);
  }

  /**
   * 检查插件是否有权访问指定服务
   * @param pluginId 插件 ID
   * @param serviceId 服务标识符
   * @returns 是否有访问权限
   */
  hasAccess(pluginId: string, serviceId: KernelServiceKey): boolean {
    if (this.allowAllPlugins) return true;

    const allowed = this.accessControl.get(pluginId);
    return allowed
      ? [...allowed].some((grant) => matchesGrant(grant, serviceId))
      : false;
  }

  /**
   * 获取有权限访问指定服务的所有插件列表
   * @param serviceId 服务键
   * @returns 有权限的插件 ID 列表
   */
  getAuthorizedPlugins(serviceId: KernelServiceKey): string[] {
    const result: string[] = [];

    for (const [pluginId, allowed] of this.accessControl.entries()) {
      if ([...allowed].some((grant) => matchesGrant(grant, serviceId))) {
        result.push(pluginId);
      }
    }

    return result;
  }

  /**
   * 设置是否允许所有插件访问所有服务（用于开发/调试模式）
   * @param allow 是否允许
   */
  setAllowAllPlugins(allow: boolean): void {
    this.allowAllPlugins = allow;
  }

  /**
   * 检查服务是否已注册
   * @param serviceId 服务标识符
   * @returns 是否已注册
   */
  hasService(serviceId: KernelServiceKey): boolean {
    return this.services.has(serviceId);
  }

  /**
   * 获取所有已注册服务的标识符列表
   * @returns 已注册服务列表
   */
  getRegisteredServices(): KernelServiceKey[] {
    return Array.from(this.services.keys()) as KernelServiceKey[];
  }

  /**
   * 获取所有已授权的访问条目
   * @returns 访问条目列表
   */
  getAccessEntries(): ServiceAccessEntry[] {
    return Array.from(this.accessControl.entries()).map(
      ([pluginId, allowedServices]) => ({
        pluginId,
        allowedServices: Array.from(allowedServices) as KernelServiceGrant[],
      })
    );
  }

  /**
   * 清空所有注册和访问控制
   */
  clear(): void {
    this.services.clear();
    this.serviceOwners.clear();
    this.accessControl.clear();
    this.allowAllPlugins = false;
    logger.info('Kernel service registry cleared');
  }
}

let registryInstance: KernelServiceRegistry | null = null;

/**
 * 获取内核服务注册表单例
 */
export function getKernelServiceRegistry(): KernelServiceRegistry {
  if (!registryInstance) {
    registryInstance = new KernelServiceRegistry();
  }
  return registryInstance;
}

/**
 * 重置内核服务注册表单例（仅用于测试）
 */
export function resetKernelServiceRegistry(): void {
  if (registryInstance) {
    registryInstance.clear();
    registryInstance = null;
  }
}
