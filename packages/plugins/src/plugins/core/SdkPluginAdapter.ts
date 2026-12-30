/**
 * SdkPluginAdapter — SDK Plugin → plugins 体系适配层（报告 4.0 方案 A）
 *
 * 职责：
 * 1. 生命周期映射：SDK `initialize/activate/deactivate/destroy` ↔ plugins 体系生命周期
 * 2. 声明式服务注入（inject）：动态校验已注册服务目录 + 自动 grantAccess，
 *    服务实例以参数形式跨过 SDK 隔离边界挂载到 context.services
 *
 * SDK 隔离边界：本文件位于 plugins 核心侧，可以引用 KernelServiceRegistry；
 * plugin-sdk 侧仅通过 createPluginContext 接收 services 参数，不引用核心模块。
 */

import { getLogger } from '@openliri/infra/monitoring';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import {
  createPluginContext,
  getInjectedServiceIds,
  type Plugin as SdkPlugin,
  type PluginContext,
  type ToolRegistration,
} from '@modules/plugin-sdk';
import {
  KernelServiceRegistry,
  type KernelServiceKey,
  type KernelServiceGrant,
} from '../api/KernelServiceRegistry';
import { getServiceProviderPluginId } from '../utils/dependencyResolver';
// T25-08 P1（2026-10-25）：声明 → Tool 的装配收敛为**唯一实现**（子进程宿主共用同一路径）
import {
  buildRegisteredTool,
  toRuntimeToolMeta,
} from '../utils/toolRegistration';
import { resolvePluginToolRuntimeProvider } from '../host/pluginToolRuntimePort';

const logger = getLogger('plugins:core:sdkPluginAdapter');

/** 注入解析结果 */
export interface InjectedServicesResult {
  /** 成功解析并注入的服务（serviceId → 实例） */
  services: Record<string, unknown>;
  /** 缺失的必需服务（inject 声明但未注册） */
  missingRequired: string[];
  /** 缺失的可选服务（injectOptional 声明但未注册） */
  missingOptional: string[];
}

/** 上下文可选部分（log/config/events/utils），由宿主按需提供 */
export type ContextExtras = Pick<
  PluginContext,
  'log' | 'config' | 'events' | 'utils'
>;

/**
 * SDK 插件适配器
 * 将 plugin-sdk 程序化注册的插件接入 plugins 体系，并执行声明式服务注入。
 */
export class SdkPluginAdapter {
  /** 插件级可逆副作用（4.3）：pluginId → 逆操作列表，卸载时 LIFO 执行 */
  private _disposers = new Map<string, Array<() => void | Promise<void>>>();
  /** 插件提供的服务名（A2b）：pluginId → 已注册的服务键集合 */
  private _providedServices = new Map<string, Set<string>>();

  constructor(private readonly registry: KernelServiceRegistry) {}

  /**
   * 登记并发布插件提供的服务（A2b）
   * 约束：服务名必须已在本插件 `provides` 声明，且由 registry 校验 `plugin.<自身id>.<name>` 归属。
   * @param plugin SDK 插件
   * @param serviceName 服务键
   * @param instance 服务实例
   */
  provideService(
    plugin: SdkPlugin,
    serviceName: string,
    instance: unknown
  ): void {
    const declared = plugin.provides ?? [];
    if (!declared.includes(serviceName)) {
      throw new AppError(
        `Plugin "${plugin.id}" cannot provide undeclared service: ${serviceName}`,
        ErrorCategory.VALIDATION,
        ErrorSeverity.HIGH,
        'PLUGIN_SERVICE_NOT_DECLARED',
        { pluginId: plugin.id, serviceName }
      );
    }
    this.registry.register(
      serviceName as KernelServiceKey,
      instance,
      plugin.id
    );
    const owned = this._providedServices.get(plugin.id) ?? new Set<string>();
    owned.add(serviceName);
    this._providedServices.set(plugin.id, owned);
    logger.debug(`Plugin ${plugin.id} provided service: ${serviceName}`);
  }

  /** 注销插件提供的全部服务（A2b；插件 dispose/注销时调用） */
  releaseProvidedServices(pluginId: string): void {
    const owned = this._providedServices.get(pluginId);
    if (!owned || owned.size === 0) return;
    this._providedServices.delete(pluginId);
    for (const serviceName of owned) {
      try {
        this.registry.unregister(serviceName as KernelServiceKey, pluginId);
      } catch (error) {
        logger.warn(`Plugin ${pluginId} release service failed`, {
          serviceName,
          error,
        });
      }
    }
  }

  /**
   * 解析并注入声明式服务（动态校验：已注册服务目录）
   * P0 阶段：缺失必需服务即标记 missingRequired，由调用方按 fail-fast 拒绝；
   * P1 升级为挂起等待（响应式加载）。
   * @param plugin SDK 插件
   */
  resolveInject(plugin: SdkPlugin): InjectedServicesResult {
    const { required, optional } = getInjectedServiceIds(plugin);
    const services: Record<string, unknown> = {};
    const missingRequired: string[] = [];
    const missingOptional: string[] = [];

    for (const serviceId of required) {
      const instance = this.registry.resolveInternal(
        serviceId as KernelServiceKey
      );
      if (instance !== undefined) {
        services[serviceId] = instance;
      } else {
        missingRequired.push(serviceId);
      }
    }

    for (const serviceId of optional) {
      const instance = this.registry.resolveInternal(
        serviceId as KernelServiceKey
      );
      if (instance !== undefined) {
        services[serviceId] = instance;
      } else {
        missingOptional.push(serviceId);
      }
    }

    if (missingRequired.length > 0 || missingOptional.length > 0) {
      logger.warn(`SDK plugin ${plugin.id} missing injected services`, {
        missingRequired,
        missingOptional,
      });
    }

    return { services, missingRequired, missingOptional };
  }

  /**
   * 为插件自动授予 inject 声明服务的访问权限（4.1 授权串联）
   * @param pluginId 插件 ID
   * @param plugin SDK 插件
   */
  grantInjectedAccess(pluginId: string, plugin: SdkPlugin): void {
    const { required, optional } = getInjectedServiceIds(plugin);
    const all = [...required, ...optional];
    if (all.length === 0) return;
    this.registry.grantAccess(pluginId, all as KernelServiceGrant[]);
    logger.debug(`Granted inject access for ${pluginId}`, {
      services: all,
    });
  }

  /**
   * 构造插件上下文（services 以参数形式跨过隔离边界注入）
   * 同时注入 onDispose（4.3 可逆副作用）：插件注册的逆操作在注销时按 LIFO 执行。
   * @param plugin SDK 插件
   * @param services 已解析的服务实例映射
   * @param extras 可选上下文（log/config/events/utils）
   */
  createContext(
    plugin: SdkPlugin,
    services: Record<string, unknown>,
    extras?: Partial<ContextExtras>
  ): PluginContext {
    const context = createPluginContext({
      pluginId: plugin.id,
      pluginName: plugin.name,
      version: plugin.version,
      services,
      ...extras,
    });

    // 4.3：可逆副作用桥接——登记逆操作，注销时 LIFO 释放
    context.onDispose = (disposer: () => void | Promise<void>): void => {
      const list = this._disposers.get(plugin.id) ?? [];
      list.push(disposer);
      this._disposers.set(plugin.id, list);
    };

    // A2b：服务提供桥接——校验声明与命名空间后登记 owner 并发布到内核服务注册表
    context.provide = (serviceName: string, instance: unknown): void => {
      this.provideService(plugin, serviceName, instance);
    };

    return context;
  }

  /**
   * 释放插件的可逆副作用（4.3）：按 LIFO 顺序执行全部逆操作
   * @param pluginId 插件 ID
   */
  async releaseDisposers(pluginId: string): Promise<void> {
    const list = this._disposers.get(pluginId);
    if (!list || list.length === 0) return;

    // LIFO：后注册的逆操作先执行（对齐 Cordis ctx.effect 逆序撤销）
    const reversed = [...list].reverse();
    this._disposers.delete(pluginId);

    for (const disposer of reversed) {
      try {
        await disposer();
      } catch (error) {
        logger.warn(`SDK plugin ${pluginId} disposer failed`, { error });
      }
    }
  }

  /**
   * 清空插件的可逆副作用（失败回滚时调用）
   * @param pluginId 插件 ID
   */
  clearDisposers(pluginId: string): void {
    this._disposers.delete(pluginId);
  }

  /**
   * 静态校验层（4.4）：inject 第三方服务的提供者插件必须在 dependencies 中声明
   * 命名约定：非 `kernel.*` 服务名首段即提供者插件名（如 "myPlugin.search" → 提供者 myPlugin）。
   * 系统服务（kernel.*）由内核提供，跳过校验。
   * @param plugin SDK 插件
   * @returns 缺少提供者声明的服务列表（非阻断，宿主按 warning 处理）
   */
  validateProviderDependencies(plugin: SdkPlugin): string[] {
    const { required } = getInjectedServiceIds(plugin);
    const declared = new Set<string>([
      ...(plugin.dependencies ?? []),
      ...(plugin.optionalDependencies ?? []),
    ]);
    const missing: string[] = [];

    for (const serviceId of required) {
      // 评审修订 v4（P1-4）：改用内核单一函数，消除 split 启发式重复
      const providerName = getServiceProviderPluginId(serviceId);
      if (providerName && !declared.has(providerName)) {
        missing.push(serviceId);
      }
    }

    if (missing.length > 0) {
      logger.warn(
        `SDK plugin ${plugin.id} 注入的第三方服务未声明提供者插件（静态校验）`,
        { services: missing }
      );
    }

    return missing;
  }

  /**
   * 将 SDK 插件声明的工具注册进全局单例 ToolRegistry（PY-0）
   * ToolRegistration → Tool 适配：
   * - parameters（JSON Schema properties 风格）→ ToolParam[]
   * - execute 返回值包成 ToolResult
   * 冲突语义：onConflict='error'，与已注册工具撞名时报错而非静默覆盖（P0-3）。
   * @param plugin SDK 插件
   */
  registerTools(plugin: SdkPlugin): void {
    const registrations: ToolRegistration[] = plugin.tools ?? [];
    if (registrations.length === 0) return;

    const registry = resolvePluginToolRuntimeProvider().getToolRegistry();
    // #2280：工具注册事务化，任一撞名失败回滚已注册的工具与 runtime meta
    const registeredNames: string[] = [];
    try {
      for (const registration of registrations) {
        // 先注册工具（撞名会抛错）⇒ 成功后再登记元数据，避免"有元数据没工具"的残留
        registry.registerTool(
          buildRegisteredTool(registration, registration.execute),
          { onConflict: 'error' }
        );
        // C3：类别 / 包 / 风险与工具注册**同生命周期**（卸载时一并撤销）
        resolvePluginToolRuntimeProvider().registerRuntimeToolMeta(
          registration.name,
          toRuntimeToolMeta(plugin.id, registration)
        );
        registeredNames.push(registration.name);
      }
    } catch (error) {
      for (const name of registeredNames) {
        try {
          registry.unregisterTool(name);
        } catch {
          // ignore rollback failure
        }
        try {
          resolvePluginToolRuntimeProvider().unregisterRuntimeToolMeta(name);
        } catch {
          // ignore rollback failure
        }
      }
      throw error;
    }
    logger.info(
      `SDK plugin ${plugin.id} registered ${registrations.length} tools`,
      {
        names: registrations.map((t) => t.name),
      }
    );
  }

  /**
   * 注销 SDK 插件的全部工具（全局单例 ToolRegistry 中该插件注册的）
   * @param plugin SDK 插件
   */
  unregisterTools(plugin: SdkPlugin): void {
    const registrations: ToolRegistration[] = plugin.tools ?? [];
    if (registrations.length === 0) return;

    const registry = resolvePluginToolRuntimeProvider().getToolRegistry();
    for (const registration of registrations) {
      registry.unregisterTool(registration.name);
      // C3：撤销元数据（否则报表 / 三态开关残留"已卸载工具"的条目）
      resolvePluginToolRuntimeProvider().unregisterRuntimeToolMeta(
        registration.name
      );
    }
    logger.info(
      `SDK plugin ${plugin.id} unregistered ${registrations.length} tools`
    );
  }

  /**
   * 执行 SDK 生命周期钩子
   * 映射：initialize↔initialize / activate↔start / deactivate↔stop / destroy↔unload
   * @param phase 生命周期阶段
   * @param plugin SDK 插件
   * @param context 插件上下文
   */
  async runLifecycle(
    phase: 'initialize' | 'activate' | 'deactivate' | 'destroy',
    plugin: SdkPlugin,
    context: PluginContext
  ): Promise<void> {
    const hook = plugin[phase];
    if (typeof hook !== 'function') return;

    try {
      await hook(context);
      logger.debug(`SDK plugin ${plugin.id} ${phase} completed`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new AppError(
        `SDK plugin ${plugin.id} ${phase} failed: ${message}`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'SDK_PLUGIN_LIFECYCLE_FAILED'
      );
    }
  }
}
