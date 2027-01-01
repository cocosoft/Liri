// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * orchestrationCapabilities.ts — 编排能力/门控注册表（O1-1 / EC-5 A6）
 *
 * 位于 infra/config：只依赖 kernel（feature flags）与 infra configManager，可同时被
 * service 层的监控端点与 app/entry 层消费（避免 runtime→app 分层倒挂）。
 *
 * 目标：消除「死开关 / 假能力」——
 * - 每个编排 capability/feature flag 在此登记：默认值、env、设置键、真实读取方（源码路径）、
 *   进入的入口、当前可用状态；
 * - 诊断/能力面（`GET /v1/monitor/orchestration`）直接读本表，不另写一套静态文案；
 * - 测试校验登记项对应的源码文件真实存在、feature flag 在 `FEATURE_FLAGS` 内、预留能力
 *   明确标为 `reserved`（不宣称可用）。
 */

import { FEATURE_FLAGS, feature, type FeatureFlag } from '@openliri/kernel';
import { configManager } from './ConfigManager.js';
import {
  getUserFeatureConfigKey,
  readUserFeatureConfigValue,
} from './featureGateKeys.js';

/** 长任务自动接管 PDCA 的会话/设置级 opt-out（默认开） */
export const LONG_TASK_AUTO_ESCALATION_SETTINGS_KEY =
  'settings.longTaskAutoEscalation';

export type OrchestrationCapabilityKind =
  | 'feature-flag'
  | 'setting'
  | 'reserved';

export type OrchestrationCapabilityAvailability =
  | 'available'
  | 'unavailable'
  | 'reserved';

export interface OrchestrationCapabilitySnapshot {
  id: string;
  kind: OrchestrationCapabilityKind;
  /** 当前生效值；预留/无值能力为 null */
  enabled: boolean | null;
  /** 静态默认值（设置类为默认 true/false；预留为 null） */
  defaultValue: boolean | null;
  /** 环境变量名（如有） */
  env: string | null;
  /** 设置键路径（如有；如 `features.selfVerifyPattern` / `settings.longTaskAutoEscalation`） */
  settingsKey: string | null;
  /** 真实读取方（相对仓库根的真实源码路径；测试校验存在） */
  consumers: readonly string[];
  /** 进入的编排入口（与 `orchestrationDecision.ts` 的 entry 对齐） */
  entries: readonly string[];
  availability: OrchestrationCapabilityAvailability;
  note?: string;
}

interface Descriptor {
  id: string;
  kind: OrchestrationCapabilityKind;
  flag?: FeatureFlag;
  defaultValue: boolean | null;
  env?: string;
  settingsKey?: string;
  consumers: readonly string[];
  entries: readonly string[];
  note?: string;
  reserved?: boolean;
}

function featureConfigPath(flag: FeatureFlag): string | undefined {
  const key = getUserFeatureConfigKey(flag);
  return key ? `features.${key}` : undefined;
}

function featureEnv(flag: FeatureFlag): string {
  return `FEATURE_${flag}`;
}

function flagDescriptor(
  flag: FeatureFlag,
  consumers: readonly string[],
  entries: readonly string[],
  note?: string
): Descriptor {
  const settingsKey = featureConfigPath(flag);
  return {
    id: flag,
    kind: 'feature-flag',
    flag,
    defaultValue: FEATURE_FLAGS[flag],
    env: featureEnv(flag),
    ...(settingsKey ? { settingsKey } : {}),
    consumers,
    entries,
    ...(note ? { note } : {}),
  };
}

const ORCHESTRATION_CAPABILITIES: readonly Descriptor[] = [
  flagDescriptor(
    'PRO_SWARM',
    ['packages/tool-agent/src/tool-agent/AgentTool/AgentTool.ts'],
    ['agent_tasks'],
    '并行蜂群（AgentSwarm）门控；关闭时明确不可用并提示回退单代理。'
  ),
  flagDescriptor(
    'COMPETITIVE_STRATEGY',
    [
      'packages/query/src/query/patterns/PatternSelector.ts',
      'app/src/chat/manager/pdcaLaunch.ts',
    ],
    ['research_intent'],
    '研究型候选生成 + 对抗评审（competitive_strategy）门控；默认关。'
  ),
  flagDescriptor(
    'SELF_VERIFY_PATTERN',
    [
      'packages/query/src/query/patterns/PatternSelector.ts',
      'packages/query/src/query/patternAssembler.ts',
      'app/src/chat/manager/verifyRecipeTurn.ts',
    ],
    ['verify_refine'],
    '自校验/精修验证线路门控；默认开（可 env/设置页回退）。'
  ),
  flagDescriptor(
    'SWARM_VERIFY_RETRY',
    ['packages/tool-agent/src/tool-agent/AgentTool/swarmPath.ts'],
    ['agent_tasks'],
    '蜂群 verifier 不通过后的回灌重试门控；默认开。'
  ),
  {
    id: 'LONG_TASK_AUTO_ESCALATION',
    kind: 'setting',
    defaultValue: true,
    settingsKey: LONG_TASK_AUTO_ESCALATION_SETTINGS_KEY,
    consumers: [
      'app/src/chat/longTaskEscalation.ts',
      'app/src/chat/manager/pdcaLaunch.ts',
    ],
    entries: ['long_task_signal'],
    note: '长任务自动接管 PDCA 的会话/设置级 opt-out（默认开）。',
  },
  {
    id: 'COLLABORATION',
    kind: 'reserved',
    reserved: true,
    defaultValue: null,
    consumers: [],
    entries: [],
    note: '协作编排薄端口（ICollaborationPort）为预留能力：D3 裁定不生产注册、无消费者；真实入口出现后再按 port spec 接线。',
  },
];

/** 与 `packages/query/query/featureGate.ts` 同源的开关解析（env > 用户设置 > feature()） */
function resolveFlagEnabled(flag: FeatureFlag): boolean {
  if (process.env[featureEnv(flag)] !== undefined) return feature(flag);
  const userValue = readUserFeatureConfigValue(flag);
  if (userValue !== undefined) return userValue;
  return feature(flag);
}

function resolveEnabled(descriptor: Descriptor): boolean | null {
  if (descriptor.reserved) return null;
  if (descriptor.kind === 'feature-flag' && descriptor.flag) {
    return resolveFlagEnabled(descriptor.flag);
  }
  if (descriptor.settingsKey) {
    const raw = configManager.getConfigValue(descriptor.settingsKey);
    if (typeof raw === 'boolean') return raw;
    return descriptor.defaultValue ?? false;
  }
  return descriptor.defaultValue ?? false;
}

/** 列出全部编排能力/门控的当前快照（只读；供诊断/能力面板） */
export function listOrchestrationCapabilities(): OrchestrationCapabilitySnapshot[] {
  return ORCHESTRATION_CAPABILITIES.map((descriptor) => {
    const enabled = resolveEnabled(descriptor);
    const availability: OrchestrationCapabilityAvailability =
      enabled === null
        ? 'reserved'
        : enabled
          ? 'available'
          : 'unavailable';
    return {
      id: descriptor.id,
      kind: descriptor.kind,
      enabled,
      defaultValue: descriptor.defaultValue,
      env: descriptor.env ?? null,
      settingsKey: descriptor.settingsKey ?? null,
      consumers: [...descriptor.consumers],
      entries: [...descriptor.entries],
      availability,
      ...(descriptor.note ? { note: descriptor.note } : {}),
    };
  });
}

/** 取单个能力的当前快照（不存在 ⇒ undefined） */
export function getOrchestrationCapability(
  id: string
): OrchestrationCapabilitySnapshot | undefined {
  return listOrchestrationCapabilities().find((c) => c.id === id);
}
