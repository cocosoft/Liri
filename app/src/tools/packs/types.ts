/**
 * 可选能力包三态模型（T2）。
 *
 * 状态语义：
 * - `unloaded`：未安装/未加载（初始态，或 unload 后）
 * - `installed`：文件/依赖已安装，尚未启用
 * - `enabled`：用户/策略允许，尚未加载到当前进程
 * - `loaded`：本进程已动态加载并注册工具/runtime meta
 *
 * 只有 `loaded` 才注册工具、出现在 `tool_search` 与 `getToolSchemas`。
 */

import type { Tool } from '../types/Tool';
import type { TransitionRules } from '@openliri/infra/state/engine/types';

/** 工具面 profile（包元数据声明维度；与 toolCategoryData 共享，避免目录循环依赖） */
export type ToolPackProfile = 'minimal' | 'standard' | 'full';

export type CapabilityPackState =
  | 'unloaded'
  | 'installed'
  | 'enabled'
  | 'loaded';

/**
 * 能力包生命周期转移规则表（唯一转移事实源，2027-01-02 迁移）。
 *
 * `unloaded → installed → enabled → loaded`，`loaded → unloaded`（unload）；
 * 恢复持久化意图可 `unloaded → installed/enabled`；`installed/enabled` 可回退 `unloaded`。
 * 所有状态非终态（可重新安装/加载）。
 */
export const CAPABILITY_PACK_TRANSITIONS: TransitionRules<CapabilityPackState> =
  {
    unloaded: ['installed', 'enabled'],
    installed: ['enabled', 'unloaded'],
    enabled: ['installed', 'loaded', 'unloaded'],
    loaded: ['unloaded', 'enabled'],
  };

/** 可跨重启持久化的状态子集（loaded/unloaded 仅运行期） */
export const PERSISTED_CAPABILITY_PACK_STATES = [
  'installed',
  'enabled',
] as const;

export type PersistedCapabilityPackState =
  (typeof PERSISTED_CAPABILITY_PACK_STATES)[number];

export interface CapabilityPackManifest {
  id: string;
  tools: readonly string[];
  skills?: readonly string[];
  risk: 'read' | 'write' | 'high';
  requires?: readonly string[];
  npmDependencies?: readonly string[];
  sidecars?: readonly string[];
  mcpServer?: string;
  moduleId?: string;
  fallback?: 'builtin' | 'none';
  /** profile 默认选择（声明性；实际加载仍受 enabled/loaded 控制） */
  defaultIn?: readonly ToolPackProfile[];
}

export interface CapabilityPackLoadContribution {
  tools: readonly Tool[];
  cleanup?: () => void | Promise<void>;
  /** 执行后端：MCP 主路径或内置 fallback（结果 metadata 透传，避免静默降级） */
  backend?: 'mcp' | 'builtin';
  degradedReason?: string;
}

export type CapabilityPackLoader = (
  manifest: CapabilityPackManifest
) => Promise<CapabilityPackLoadContribution>;
