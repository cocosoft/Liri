/**
 * A6-4-3：内置模块影子登记与观察（只读对拍）
 *
 * 做什么：
 * - 经 `PluginHost.registerBuiltinModuleShadows()` 以只读影子方式登记 70 个内置模块描述符；
 * - 与真实 `ModuleRegistry` 中已注册描述符/禁用集合对拍元数据、依赖、服务声明与钩子位；
 * - 输出结构化报告并记录日志，**不执行任何模块/插件生命周期钩子**。
 *
 * 开关：`BUILTIN_MODULE_SHADOW=observe|true` 才启用；默认关闭时仅返回 `null`，
 * 不登记、不改变现有调度与启动行为。观察面失败不得反向阻断启动（由调用方兜底告警）。
 */
import {
  createBuiltinModuleDescriptors,
  moduleInitializer,
  moduleRegistry,
  type UnifiedLifecycleDescriptor,
} from '@modules/modules';
import type { BuiltinModuleDescriptor } from '@openliri/plugins/core/BuiltinModulePluginAdapter';
import { getLogger } from '@openliri/infra/monitoring';
import { getBuiltinModuleShadowMode } from './builtinModuleShadowFlag';

const logger = getLogger('entrypoints:builtin-module-shadow');

/** 影子登记宿主最小接口（便于测试注入；真实实现为 `PluginHost`） */
export interface BuiltinModuleShadowHost {
  registerBuiltinModuleShadows(
    descriptors: readonly BuiltinModuleDescriptor[]
  ): void;
  getBuiltinModuleShadows(): BuiltinModuleDescriptor[];
  getBuiltinModuleShadowCount(): number;
}

export interface BuiltinModuleShadowMismatch {
  moduleId: string;
  fields: string[];
}

export interface BuiltinModuleShadowReport {
  shadowCount: number;
  registryCount: number;
  disabledModuleIds: string[];
  /** 应有但未在 ModuleRegistry 注册（非禁用导致） */
  missingInRegistry: string[];
  /** 已禁用却仍在 ModuleRegistry 注册（异常） */
  unexpectedRegisteredDisabled: string[];
  /** 在 ModuleRegistry 中注册但影子面不存在（异常） */
  extraInRegistry: string[];
  mismatches: BuiltinModuleShadowMismatch[];
  consistent: boolean;
}

export interface BuiltinModuleShadowObservationOptions {
  /** 影子描述符来源（默认由 `MODULE_DEFINITIONS` 投射） */
  descriptors?: readonly BuiltinModuleDescriptor[];
  /** 真实注册表描述符快照（默认当前 `moduleRegistry.getLifecycleDescriptors()`） */
  actualDescriptors?: ReadonlyMap<string, UnifiedLifecycleDescriptor>;
  /** 已禁用模块 id（默认当前 `moduleInitializer.getDisabledModuleIds()`） */
  disabledModuleIds?: readonly string[];
}

function sameStringList(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined
): boolean {
  const a = left ?? [];
  const b = right ?? [];
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function compareDescriptorFields(
  shadow: BuiltinModuleDescriptor,
  actual: UnifiedLifecycleDescriptor
): string[] {
  const fields: string[] = [];
  if (shadow.displayName !== actual.displayName) fields.push('displayName');
  if (shadow.version !== actual.version) fields.push('version');
  if (!sameStringList(shadow.dependencies, actual.dependencies)) {
    fields.push('dependencies');
  }
  if (
    !sameStringList(shadow.optionalDependencies, actual.optionalDependencies)
  ) {
    fields.push('optionalDependencies');
  }
  if (!sameStringList(shadow.inject, actual.inject)) fields.push('inject');
  if (!sameStringList(shadow.injectOptional, actual.injectOptional)) {
    fields.push('injectOptional');
  }
  if (!sameStringList(shadow.provides, actual.provides))
    fields.push('provides');
  for (const hook of ['onLoad', 'onReady', 'onDestroy', 'onDispose'] as const) {
    if (typeof shadow[hook] !== typeof actual[hook]) fields.push(hook);
  }
  return fields;
}

/**
 * 执行一次影子登记与对拍（不执行钩子、不写正式注册表）
 */
export function observeBuiltinModuleShadow(
  host: BuiltinModuleShadowHost,
  options: BuiltinModuleShadowObservationOptions = {}
): BuiltinModuleShadowReport {
  const descriptors = options.descriptors ?? createBuiltinModuleDescriptors();
  host.registerBuiltinModuleShadows(descriptors);

  const shadowDescriptors = host.getBuiltinModuleShadows();
  const shadowById = new Map(
    shadowDescriptors.map((descriptor) => [descriptor.id, descriptor])
  );
  const actualMap =
    options.actualDescriptors ?? moduleRegistry.getLifecycleDescriptors();
  const disabledIds = [
    ...(options.disabledModuleIds ?? moduleInitializer.getDisabledModuleIds()),
  ];
  const disabledSet = new Set(disabledIds);

  const missingInRegistry: string[] = [];
  const unexpectedRegisteredDisabled: string[] = [];
  const extraInRegistry: string[] = [];
  const mismatches: BuiltinModuleShadowMismatch[] = [];

  for (const shadow of shadowDescriptors) {
    const actual = actualMap.get(shadow.id);
    if (!actual) {
      if (!disabledSet.has(shadow.id)) missingInRegistry.push(shadow.id);
      continue;
    }
    if (disabledSet.has(shadow.id)) {
      unexpectedRegisteredDisabled.push(shadow.id);
    }
    const fields = compareDescriptorFields(shadow, actual);
    if (fields.length > 0) {
      mismatches.push({ moduleId: shadow.id, fields });
    }
  }

  for (const actualId of actualMap.keys()) {
    if (!shadowById.has(actualId)) extraInRegistry.push(actualId);
  }

  missingInRegistry.sort();
  unexpectedRegisteredDisabled.sort();
  extraInRegistry.sort();
  mismatches.sort((a, b) => a.moduleId.localeCompare(b.moduleId));

  const consistent =
    missingInRegistry.length === 0 &&
    unexpectedRegisteredDisabled.length === 0 &&
    extraInRegistry.length === 0 &&
    mismatches.length === 0;

  return {
    shadowCount: host.getBuiltinModuleShadowCount(),
    registryCount: actualMap.size,
    disabledModuleIds: [...disabledIds].sort(),
    missingInRegistry,
    unexpectedRegisteredDisabled,
    extraInRegistry,
    mismatches,
    consistent,
  };
}

/**
 * 启动期影子观察入口：默认关（返回 `null`，零登记零副作用）
 */
export function runBuiltinModuleShadowAtStartup(
  host: BuiltinModuleShadowHost,
  options: BuiltinModuleShadowObservationOptions = {}
): BuiltinModuleShadowReport | null {
  if (getBuiltinModuleShadowMode() !== 'observe') return null;

  const startedAt = Date.now();
  const report = observeBuiltinModuleShadow(host, options);
  logger.info('builtin_module_shadow_observed', {
    shadowCount: report.shadowCount,
    registryCount: report.registryCount,
    disabledCount: report.disabledModuleIds.length,
    consistent: report.consistent,
    durationMs: Date.now() - startedAt,
  });
  if (!report.consistent) {
    logger.warn('builtin_module_shadow_mismatch', { ...report });
  }
  return report;
}
