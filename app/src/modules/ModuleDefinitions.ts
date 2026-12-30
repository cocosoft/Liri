/**
 * 模块定义文件
 * 统一定义所有模块的基本信息、依赖关系和生命周期
 */

import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
} from '@openliri/infra/error/types';
// 错误码表本体在内核（core 层）；这里经 `error` 模块桶转出 —— 单点出口，R03-002 口径
import { ErrorCodes } from '@openliri/infra/error';
import { ModuleCategory, type ModuleDefinition } from './moduleTypes';
import { MODULE_DEFINITIONS_CORE } from './moduleDefinitionsCore';
import { MODULE_DEFINITIONS_EXTENDED } from './moduleDefinitionsExtended';
import {
  DynamicLoadMode,
  ModuleLoadPriority,
} from '@openliri/kernel/LazyModuleStrategy';

import { getLogger } from '@openliri/kernel/loggerFacade.js';
const logger = getLogger('modules:ModuleDefinitions');

/**
 * 所有模块的定义
 */
export const MODULE_DEFINITIONS: Record<string, ModuleDefinition> = {
  ...MODULE_DEFINITIONS_CORE,
  ...MODULE_DEFINITIONS_EXTENDED,
};

/**
 * 模块初始化顺序（拓扑排序；A4-4 起为唯一顺序 manifest）
 *
 * 调度声明（priority/loadMode/trigger）位于各模块定义的 `schedule` 字段（定义层单一事实源），
 * 本清单只表达全局顺序：
 *   - Phase 1-4: CRITICAL 优先级模块，启动时 T1 阶段急切加载
 *   - Phase 5-8: DEFERRED 优先级模块，启动完成后延迟加载
 *   - Phase 4 中的 monitoring/plugins/channels/tools/commands 在 init.ts
 *     的 T1 并行加载阶段被急切初始化（含 try/catch 容错），其定义 schedule 均为 CRITICAL。
 *
 * 定义 schedule 与本顺序清单必须保持以下对齐规则：
 *   1. CRITICAL 模块必须集中在 Phase 1-4
 *   2. DEFERRED 模块必须在 Phase 5-8（含 ON_DEMAND 子模式）
 *   3. featureflags/memory 等 ON_DEMAND 模块放在 Phase 8
 *   4. 新增模块时在定义 `schedule` 中声明优先级（`lint:arch` R10-004 校验）
 *   5. 若在 init.ts 中急切加载某模块，须将其定义为 CRITICAL
 */
export const MODULE_INITIALIZATION_ORDER: string[] = [
  // ==================== CRITICAL 阶段 ====================
  // 第一阶段：核心基础设施
  'plugin-sdk',
  'core',
  'infrastructure',

  // 第二阶段：基础功能模块
  'logger',
  'ai',
  'bootstrap',
  'config',
  'context',
  'error',
  'performance',
  'hooks',
  'ecosystem',
  'sdk',

  // 第三阶段：数据存储模块（CRITICAL 部分）
  'modules',
  'cache',

  // 第四阶段（补充）：init.ts 急切加载的模块，实际在 T1 阶段初始化
  'monitoring',
  'gateway',
  'plugins',
  'channels',
  'tools',
  'commands',
  'mcp', // MCP 模块：doc 依赖 mcp（L825），须在 doc 之前 CRITICAL 初始化，兑现"启动即用"
  'doc', // 办公模块：需在 CRITICAL 阶段初始化以注册 MCP 工具

  // ==================== DEFERRED 阶段 ====================
  // 第五阶段：功能模块
  'session',
  'skills',
  'runtime',
  'acp',
  'tasks',
  'governance',
  'memory',
  'agent',
  'bridge',
  'chat',
  'chronos',
  'cost',
  'lsp',
  'query',
  'knowledge',

  // 第六阶段：界面模块
  'terminal',
  'ink',
  'ui',
  'cli',

  // 第七阶段：系统模块
  'security',
  'oauth',
  'permission',
  'sandbox',
  'daemon',
  'credentials',

  // 第八阶段：其他模块 + ON_DEMAND 模块
  'enterprise',
  'workflow',
  'media',
  'vim',
  'featureflags',
  'analytics',
  'buddy',
  'docs',
  'remote',
  'services',
  'streaming',
  'utils',
  'keybindings',
  'voice',
  'delivery',
  'auto-reply',
  'diagnostics',
  'extensions',
  'insights',
  // 办公模块（mail/calendar）—— 归 **DEFERRED** 阶段：启动后由 `scheduleDeferredModules` 后台批次加载
  // （2026-10-05 订正：原注释写「已在 eager 阶段加载」与本处 DEFERRED 段自相矛盾；
  //  与 `LazyModuleStrategy` 的 `ModulePriority.DEFERRED` 声明对齐。⚠️ 同族的 `doc` 属 **CRITICAL**（见 :941），勿混）
  'mail',
  'calendar',
];

/**
 * 获取模块定义
 */
export function getModuleDefinition(id: string): ModuleDefinition {
  const definition = MODULE_DEFINITIONS[id];
  if (!definition) {
    throw new AppError(
      ErrorCodes.ENTITY_NOT_FOUND.message,
      ErrorCategory.VALIDATION,
      ErrorSeverity.MEDIUM,
      'MODULE_NOT_DEFINED',
      { moduleId: id }
    );
  }
  return definition;
}

/**
 * 获取所有模块定义
 */
export function getAllModuleDefinitions(): ModuleDefinition[] {
  return Object.values(MODULE_DEFINITIONS);
}

/**
 * 按分类获取模块定义
 */
export function getModuleDefinitionsByCategory(
  category: ModuleCategory
): ModuleDefinition[] {
  return getAllModuleDefinitions().filter(
    (module) => module.category === category
  );
}

/**
 * T7：核心锁定模块（控制面/宿主边界，第三方扩展不得替换）。
 * 与 client 侧 `CORE_LOCKED_NAV_IDS` 同源语义：models/mcp/plugins/permissions/credentials/
 * sandbox/security/terminal/agent 执行/文件边界等。
 */
export const CORE_LOCKED_MODULE_IDS: readonly string[] = [
  'core',
  'modules',
  'tools',
  'mcp',
  'plugins',
  'permission',
  'sandbox',
  'security',
  'oauth',
  'credentials',
  'terminal',
  'agent',
  'doc',
  'mail',
  'calendar',
];

export function isCoreLockedModule(id: string): boolean {
  return CORE_LOCKED_MODULE_IDS.includes(id);
}

export function isOptionalExtensionModule(id: string): boolean {
  return !isCoreLockedModule(id) && Boolean(MODULE_DEFINITIONS[id]);
}

/**
 * 验证模块依赖关系
 */
export function validateModuleDependencies(): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];

  for (const [id, definition] of Object.entries(MODULE_DEFINITIONS)) {
    // 检查依赖是否存在
    for (const depId of definition.dependencies) {
      if (!MODULE_DEFINITIONS[depId]) {
        errors.push(`模块 ${id} 依赖的模块 ${depId} 不存在`);
      }
    }

    // 检查可选依赖是否存在
    for (const depId of definition.optionalDependencies) {
      if (!MODULE_DEFINITIONS[depId]) {
        errors.push(`模块 ${id} 的可选依赖模块 ${depId} 不存在`);
      }
    }

    // 检查循环依赖（简化检查）
    const visited = new Set<string>();
    const checkCycle = (currentId: string, path: string[]) => {
      if (visited.has(currentId)) return;
      visited.add(currentId);

      const currentPath = [...path, currentId];
      const currentModule = MODULE_DEFINITIONS[currentId];

      for (const depId of currentModule.dependencies) {
        if (path.includes(depId)) {
          errors.push(`检测到循环依赖: ${[...path, depId].join(' -> ')}`);
        } else {
          checkCycle(depId, currentPath);
        }
      }
    };

    checkCycle(id, []);
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}
