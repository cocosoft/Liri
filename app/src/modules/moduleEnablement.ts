/**
 * 模块启停解析器（A1）
 *
 * 把 `startup.yaml` 的 `modules.enabled/disabled` 转成运行期启用集合：
 *   - 规则：`disabled` 优先、`enabled` 作白名单（空数组视为未配置）、默认启用；
 *   - 校验（fail-fast）：未知 id、两侧冲突、不可禁用集、硬依赖被禁、配置类型非法。
 *
 * 确定性：不写状态字面量（禁用集合独立暴露），不修改 `ModuleDefinition` 静态定义。
 */
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
} from '@openliri/infra/error/types';
import { MODULE_DEFINITIONS } from './ModuleDefinitions';

/** 部署侧模块启停配置（与 `StartupConfig.modules` 结构一致，app 层不反向 import entry） */
export interface ModuleEnablementConfig {
  enabled?: string[];
  disabled?: string[];
}

/** 不可禁用安全/基座清单（v1 最小集） */
export const UNDISABLEABLE_MODULE_IDS: readonly string[] = [
  'core',
  'infrastructure',
  'modules',
  'security',
  'permission',
  'sandbox',
];

function enablementError(
  code: string,
  message: string,
  context?: Record<string, unknown>
): AppError {
  return new AppError(
    message,
    ErrorCategory.VALIDATION,
    ErrorSeverity.HIGH,
    code,
    context
  );
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === 'string')
  );
}

export class ModuleEnablement {
  private constructor(
    private readonly enabledIds: ReadonlySet<string>,
    private readonly disabledIds: readonly string[]
  ) {}

  /**
   * 解析并校验启停配置；任何非法配置直接抛错（fail-fast）
   */
  static resolve(
    config: ModuleEnablementConfig | undefined,
    knownIds: readonly string[] = Object.keys(MODULE_DEFINITIONS)
  ): ModuleEnablement {
    if (
      config !== undefined &&
      (config === null || typeof config !== 'object' || Array.isArray(config))
    ) {
      throw enablementError(
        'MODULE_ENABLEMENT_INVALID_CONFIG',
        'modules 配置必须为对象'
      );
    }
    const rawEnabled = config?.enabled;
    const rawDisabled = config?.disabled;
    if (rawEnabled !== undefined && !isStringArray(rawEnabled)) {
      throw enablementError(
        'MODULE_ENABLEMENT_INVALID_CONFIG',
        'modules.enabled 必须为字符串数组'
      );
    }
    if (rawDisabled !== undefined && !isStringArray(rawDisabled)) {
      throw enablementError(
        'MODULE_ENABLEMENT_INVALID_CONFIG',
        'modules.disabled 必须为字符串数组'
      );
    }

    const enabledInput = rawEnabled ?? [];
    const disabledInput = rawDisabled ?? [];
    const knownSet = new Set(knownIds);
    const unknownIds = [
      ...new Set(
        [...enabledInput, ...disabledInput].filter((id) => !knownSet.has(id))
      ),
    ];
    if (unknownIds.length > 0) {
      throw enablementError(
        'MODULE_ENABLEMENT_UNKNOWN_ID',
        `未知模块 id: ${unknownIds.join(', ')}`,
        { unknownIds }
      );
    }

    const conflictIds = [
      ...new Set(enabledInput.filter((id) => disabledInput.includes(id))),
    ];
    if (conflictIds.length > 0) {
      throw enablementError(
        'MODULE_ENABLEMENT_CONFLICT',
        `模块同时出现在 enabled 与 disabled: ${conflictIds.join(', ')}`,
        { conflictIds }
      );
    }

    const whitelistMode = enabledInput.length > 0;
    const enabledInputSet = new Set(enabledInput);
    const disabledSet = new Set<string>();
    for (const id of knownIds) {
      if (disabledInput.includes(id)) {
        disabledSet.add(id);
      } else if (whitelistMode && !enabledInputSet.has(id)) {
        disabledSet.add(id);
      }
    }

    const forbidden = UNDISABLEABLE_MODULE_IDS.filter((id) =>
      disabledSet.has(id)
    );
    if (forbidden.length > 0) {
      throw enablementError(
        'MODULE_ENABLEMENT_FORBIDDEN_DISABLE',
        `不可禁用模块被禁用: ${forbidden.join(', ')}`,
        { moduleIds: forbidden }
      );
    }

    for (const id of knownIds) {
      if (disabledSet.has(id)) continue;
      const definition = MODULE_DEFINITIONS[id];
      if (!definition) continue;
      const brokenDeps = definition.dependencies.filter((depId) =>
        disabledSet.has(depId)
      );
      if (brokenDeps.length > 0) {
        throw enablementError(
          'MODULE_ENABLEMENT_DEPENDENCY_CONFLICT',
          `模块 ${id} 的硬依赖被禁用: ${brokenDeps.join(', ')}`,
          { moduleId: id, dependencies: brokenDeps }
        );
      }
    }

    const enabledIds = new Set(knownIds.filter((id) => !disabledSet.has(id)));
    const disabledIds = knownIds.filter((id) => disabledSet.has(id));
    return new ModuleEnablement(enabledIds, disabledIds);
  }

  isEnabled(moduleId: string): boolean {
    return this.enabledIds.has(moduleId);
  }

  getDisabledModuleIds(): string[] {
    return [...this.disabledIds];
  }

  getEnabledModuleIds(): string[] {
    return [...this.enabledIds];
  }
}
