/**
 * CapabilityPackRegistry — 可选能力包三态（installed / enabled / loaded / unloaded）
 * 与动态工具注册（T2）。
 *
 * 设计要点：
 * - 只有 `loaded` 才注册工具与 RuntimeToolMeta；
 * - 所有操作幂等：重复 install/enable/load 不重复注册，重复 unload 不报错；
 * - `unload` 注销本 pack 注册的工具与 runtime meta，并执行 loader 的 cleanup；
 * - 兼容旧 `TOOL_PACK_*` kill-switch：开关关闭时 enable/load 返回 false，不注册工具；
 * - 独立实例状态隔离（测试/回滚），全局单例供 app 运行时使用。
 */

import { feature as buildFeature } from 'bun:bundle';
import type { FeatureFlag } from '@openliri/kernel';
import { resolveFeatureGate } from '@modules/query/featureGate';
import { resolveToolEffect } from '@openliri/tool-base';

import { getToolRegistry } from '../ToolRegistry';
import { getToolCategory } from '../toolCategories';
import { moduleToolGovernanceOf } from '../moduleToolGovernance';
import { registerRuntimeToolMeta } from '../runtimeToolMeta';
import { deriveToolRiskClass } from '../toolRiskClass';
import { TOOL_RISK_CLASSES } from '../toolRiskClass.generated';
import { getProfileDefaultPackIds } from '../toolSurfaceProfile';
import type { ToolPackProfile } from '../utils/toolCategoryData';
import { MEDIA_PACK_LOADERS, MEDIA_PACK_MANIFESTS } from './mediaPacks';
import { OFFICE_PACK_LOADERS, OFFICE_PACK_MANIFESTS } from './officePacks';
import {
  createFileCapabilityPackStateStore,
  type CapabilityPackStateStore,
  type PersistedCapabilityPackState,
} from './CapabilityPackPersistence';
import {
  CAPABILITY_PACK_TRANSITIONS,
  type CapabilityPackLoader,
  type CapabilityPackLoadContribution,
  type CapabilityPackManifest,
  type CapabilityPackState,
} from './types';
import { StateMachine } from '@openliri/infra/state/engine/StateMachine';
import { StateMachineRegistry } from '@openliri/infra/state/engine/StateMachineRegistry';

/** 每个 registry 实例使用独立前缀，避免测试/多实例创建同名 pack 时 Registry id 冲突 */
let capabilityPackRegistryInstanceSeq = 0;

type FlagRule = { flags: readonly FeatureFlag[]; mode: 'all' | 'any' };

/** 新 pack id → 旧 kill-switch（兼容既有 FEATURE_TOOL_PACK_* 与模块开关） */
const PACK_FLAG_RULES: Readonly<Record<string, FlagRule>> = {
  'office-doc': { flags: ['TOOL_PACK_DOC_EXTRA'], mode: 'all' },
  'office-mail-calendar': {
    flags: ['MAIL_MODULE', 'CALENDAR_MODULE'],
    mode: 'any',
  },
  'media-image': { flags: ['TOOL_PACK_MEDIA_IMAGE'], mode: 'all' },
  'media-video': { flags: ['TOOL_PACK_MEDIA_VIDEO'], mode: 'all' },
  'media-audio': { flags: ['TOOL_PACK_MEDIA_AUDIO'], mode: 'all' },
};

const DEFAULT_MANIFESTS: readonly CapabilityPackManifest[] = [
  ...OFFICE_PACK_MANIFESTS,
  ...MEDIA_PACK_MANIFESTS,
];

const DEFAULT_LOADERS: Readonly<Record<string, CapabilityPackLoader>> = {
  ...OFFICE_PACK_LOADERS,
  ...MEDIA_PACK_LOADERS,
};

interface LoadedEntry {
  packId: string;
  toolNames: string[];
  disposers: Array<() => void>;
  cleanup?: () => void | Promise<void>;
  backend?: 'mcp' | 'builtin';
  degradedReason?: string;
  activeCalls: number;
  unloading: boolean;
  unloadPromise?: Promise<void>;
  drainWaiters: Array<() => void>;
}

/** 包装 pack 工具执行：登记在飞调用，卸载期间拒绝新调用并支持 drain */
function wrapToolForPack(
  entry: LoadedEntry,
  tool: CapabilityPackLoadContribution['tools'][number]
): typeof tool {
  const originalExecute = tool.execute.bind(tool);
  return new Proxy(tool, {
    get(target, prop, receiver) {
      if (prop === 'execute') {
        return async (...args: Parameters<typeof originalExecute>) => {
          if (entry.unloading) {
            throw Object.assign(
              new Error(`Capability pack is unloading: ${entry.packId}`),
              { code: 'PACK_UNLOADING' }
            );
          }
          entry.activeCalls += 1;
          try {
            const result = await originalExecute(...args);
            if (
              !entry.backend ||
              !result ||
              typeof result !== 'object' ||
              Array.isArray(result)
            ) {
              return result;
            }
            const record = result as { metadata?: unknown };
            const existing =
              record.metadata &&
              typeof record.metadata === 'object' &&
              !Array.isArray(record.metadata)
                ? (record.metadata as Record<string, unknown>)
                : {};
            return {
              ...record,
              metadata: {
                ...existing,
                backend: entry.backend,
                ...(entry.degradedReason
                  ? { degradedReason: entry.degradedReason }
                  : {}),
              },
            };
          } finally {
            entry.activeCalls = Math.max(0, entry.activeCalls - 1);
            if (entry.activeCalls === 0 && entry.drainWaiters.length > 0) {
              for (const waiter of entry.drainWaiters.splice(0)) waiter();
            }
          }
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export interface CapabilityPackRegistryOptions {
  manifests?: readonly CapabilityPackManifest[];
  loaders?: Readonly<Record<string, CapabilityPackLoader>>;
  flagRules?: Readonly<Record<string, FlagRule>>;
  /** 卸载等待在飞调用 drain 的最长时间（毫秒），超时后继续清理（默认 5000） */
  unloadDrainTimeoutMs?: number;
  /** 可选 installed/enabled 状态持久化（全局单例注入文件存储） */
  stateStore?: CapabilityPackStateStore;
}

export class CapabilityPackRegistry {
  private readonly manifests = new Map<string, CapabilityPackManifest>();
  private readonly toolOwners = new Map<string, string>();
  /** #2705：skill → pack 反向索引（消费 manifest.skills） */
  private readonly skillOwners = new Map<string, string>();
  private readonly loaders = new Map<string, CapabilityPackLoader>();
  private readonly flagRules = new Map<string, FlagRule>();
  private readonly machines = new Map<
    string,
    StateMachine<CapabilityPackState>
  >();
  private readonly registryInstancePrefix: string;
  private readonly desiredStates = new Map<
    string,
    PersistedCapabilityPackState
  >();
  private readonly loaded = new Map<string, LoadedEntry>();
  private readonly stateStore?: CapabilityPackStateStore;
  private readonly unloadDrainTimeoutMs: number;

  constructor(options: CapabilityPackRegistryOptions = {}) {
    this.unloadDrainTimeoutMs = options.unloadDrainTimeoutMs ?? 5000;
    this.stateStore = options.stateStore;
    this.registryInstancePrefix = `capabilityPack:${++capabilityPackRegistryInstanceSeq}`;
    const manifests = options.manifests ?? DEFAULT_MANIFESTS;
    for (const manifest of manifests) {
      this.manifests.set(manifest.id, manifest);
      const machine = new StateMachine<CapabilityPackState>({
        initialState: 'unloaded',
        rules: CAPABILITY_PACK_TRANSITIONS,
        contextId: `${this.registryInstancePrefix}:${manifest.id}`,
      });
      this.machines.set(manifest.id, machine);
      StateMachineRegistry.getInstance().register(
        `${this.registryInstancePrefix}:${manifest.id}`,
        machine as unknown as StateMachine<string>
      );
      for (const toolName of manifest.tools) {
        if (!this.toolOwners.has(toolName)) {
          this.toolOwners.set(toolName, manifest.id);
        }
      }
      for (const skillName of manifest.skills ?? []) {
        if (!this.skillOwners.has(skillName)) {
          this.skillOwners.set(skillName, manifest.id);
        }
      }
    }
    for (const [id, loader] of Object.entries(
      options.loaders ?? DEFAULT_LOADERS
    )) {
      if (this.manifests.has(id)) this.loaders.set(id, loader);
    }
    for (const [id, rule] of Object.entries(
      options.flagRules ?? PACK_FLAG_RULES
    )) {
      if (this.manifests.has(id)) this.flagRules.set(id, rule);
    }
    this.restorePersistedStates();
  }

  private restorePersistedStates(): void {
    if (!this.stateStore) return;
    const persisted = this.stateStore.load();
    for (const [id, persistedState] of Object.entries(persisted)) {
      if (!this.manifests.has(id)) continue;
      if (persistedState === 'enabled' && this.isFlagAllowed(id)) {
        this.transitionState(id, 'enabled', 'restorePersistedStates');
        this.desiredStates.set(id, 'enabled');
      } else if (persistedState === 'installed') {
        this.transitionState(id, 'installed', 'restorePersistedStates');
        this.desiredStates.set(id, 'installed');
      }
    }
  }

  /** 获取指定 pack 的状态机实例（R09-002：已注册到 StateMachineRegistry） */
  getStateMachine(id: string): StateMachine<CapabilityPackState> {
    this.requireManifest(id);
    const machine = this.machines.get(id);
    if (!machine) {
      throw new Error(`Capability pack state machine not found: ${id}`);
    }
    const registry = StateMachineRegistry.getInstance();
    const registryId = `${this.registryInstancePrefix}:${id}`;
    if (
      registry.find(registryId) !== (machine as unknown as StateMachine<string>)
    ) {
      registry.register(registryId, machine as unknown as StateMachine<string>);
    }
    return machine;
  }

  private transitionState(
    id: string,
    to: CapabilityPackState,
    reason: string
  ): void {
    this.getStateMachine(id).transition(to, reason);
  }

  private persistDesiredState(
    id: string,
    state: PersistedCapabilityPackState
  ): void {
    if (this.desiredStates.get(id) === state) return;
    this.desiredStates.set(id, state);
    if (!this.stateStore) return;
    this.stateStore.save(Object.fromEntries(this.desiredStates));
  }

  private requireManifest(id: string): CapabilityPackManifest {
    const manifest = this.manifests.get(id);
    if (!manifest) {
      throw new Error(`Capability pack not found: ${id}`);
    }
    return manifest;
  }

  has(id: string): boolean {
    return this.manifests.has(id);
  }

  getManifest(id: string): CapabilityPackManifest {
    return this.requireManifest(id);
  }

  listManifests(): CapabilityPackManifest[] {
    return [...this.manifests.values()];
  }

  getState(id: string): CapabilityPackState {
    this.requireManifest(id);
    return this.getStateMachine(id).getState();
  }

  listLoaded(): string[] {
    return [...this.manifests.keys()]
      .filter((id) => this.getState(id) === 'loaded')
      .sort();
  }

  /** 该工具是否属于某个能力包（域内工具） */
  ownsTool(toolName: string): boolean {
    return this.toolOwners.has(toolName);
  }

  /** 该工具所属能力包是否已 loaded（非 pack 工具恒 true） */
  isToolLoaded(toolName: string): boolean {
    const owner = this.toolOwners.get(toolName);
    if (!owner) return true;
    return this.getState(owner) === 'loaded';
  }

  /** #2705：该技能是否属于某个能力包（域内技能） */
  ownsSkill(skillName: string): boolean {
    return this.skillOwners.has(skillName);
  }

  /** #2705：该技能所属能力包（非 pack 技能返回 undefined） */
  getSkillOwner(skillName: string): string | undefined {
    return this.skillOwners.get(skillName);
  }

  /** #2705：该技能所属能力包是否已 loaded（非 pack 技能恒 true） */
  isSkillLoaded(skillName: string): boolean {
    const owner = this.skillOwners.get(skillName);
    if (!owner) return true;
    return this.getState(owner) === 'loaded';
  }

  /** flag 是否允许该 pack 启用（兼容旧 kill-switch；含编译期裁剪） */
  isFlagAllowed(id: string): boolean {
    this.requireManifest(id);
    // T6：编译期裁剪的变体不提供 office/media 领域实现
    // ⚠️ bun:bundle feature() 必须直接出现在 if/三元条件中
    if (id.startsWith('office')) {
      if (buildFeature('DROP_OFFICE')) return false;
    } else if (id.startsWith('media')) {
      if (buildFeature('DROP_MEDIA')) return false;
    }
    const rule = this.flagRules.get(id);
    if (!rule) return true;
    const values = rule.flags.map((flag) => resolveFeatureGate(flag));
    return rule.mode === 'any' ? values.some(Boolean) : values.every(Boolean);
  }

  /** profile 默认选择（声明性；不触发加载） */
  listProfileDefaultPacks(profile: ToolPackProfile): string[] {
    return getProfileDefaultPackIds(profile, [
      ...this.manifests.values(),
    ]).filter((id) => this.isFlagAllowed(id));
  }

  install(id: string): void {
    this.requireManifest(id);
    const state = this.getState(id);
    if (state === 'unloaded') {
      for (const dep of this.requireManifest(id).requires ?? []) {
        this.install(dep);
      }
      this.transitionState(id, 'installed', 'install');
      this.persistDesiredState(id, 'installed');
    }
  }

  enable(id: string): boolean {
    this.requireManifest(id);
    if (!this.isFlagAllowed(id)) return false;
    const state = this.getState(id);
    if (state === 'loaded' || state === 'enabled') {
      this.persistDesiredState(id, 'enabled');
      return true;
    }
    if (state === 'unloaded') this.install(id);
    this.transitionState(id, 'enabled', 'enable');
    this.persistDesiredState(id, 'enabled');
    return true;
  }

  async load(id: string): Promise<boolean> {
    const manifest = this.requireManifest(id);
    if (this.getState(id) === 'loaded') return true;
    if (!this.isFlagAllowed(id)) return false;
    const state = this.getState(id);
    if (state === 'unloaded') this.install(id);
    if (this.getState(id) !== 'enabled') {
      if (!this.enable(id)) return false;
    }

    for (const dep of manifest.requires ?? []) {
      this.install(dep);
      if (!this.enable(dep)) return false;
      if (!(await this.load(dep))) return false;
    }

    const loader = this.loaders.get(id);
    let contribution: CapabilityPackLoadContribution = { tools: [] };
    try {
      if (loader) contribution = await loader(manifest);
    } catch (error) {
      this.transitionState(id, 'enabled', 'loadFailed');
      this.persistDesiredState(id, 'enabled');
      throw error;
    }

    const registry = getToolRegistry();
    const entry: LoadedEntry = {
      packId: id,
      toolNames: [],
      disposers: [],
      cleanup: contribution.cleanup,
      backend: contribution.backend,
      degradedReason: contribution.degradedReason,
      activeCalls: 0,
      unloading: false,
      drainWaiters: [],
    };
    for (const tool of contribution.tools) {
      registry.registerTool(wrapToolForPack(entry, tool));
      entry.toolNames.push(tool.name);
      const governance = moduleToolGovernanceOf(tool.name);
      const effect = resolveToolEffect(tool.name);
      const riskClass =
        governance?.riskClass ??
        TOOL_RISK_CLASSES[tool.name] ??
        deriveToolRiskClass(tool);
      const category = governance?.category ?? getToolCategory(tool.name);
      entry.disposers.push(
        registerRuntimeToolMeta(tool.name, {
          category,
          pack: id,
          riskClass: riskClass as never,
          riskPerAction: governance?.riskPerAction,
          readOnly: governance?.readOnly ?? tool.isReadOnly(),
          destructive: governance?.destructive ?? tool.isDestructive?.(),
          idempotent: governance?.effect.idempotent ?? effect?.idempotent,
        })
      );
    }

    this.loaded.set(id, entry);
    this.transitionState(id, 'loaded', 'load');
    return true;
  }

  private waitForDrain(entry: LoadedEntry): Promise<void> {
    if (entry.activeCalls === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, this.unloadDrainTimeoutMs);
      timer.unref?.();
      entry.drainWaiters.push(finish);
    });
  }

  async unload(id: string): Promise<void> {
    this.requireManifest(id);
    const entry = this.loaded.get(id);
    if (!entry) {
      if (this.getState(id) === 'loaded') {
        this.transitionState(id, 'unloaded', 'unload');
      }
      return;
    }
    if (entry.unloadPromise) return entry.unloadPromise;

    const promise = (async () => {
      entry.unloading = true;
      try {
        await this.waitForDrain(entry);
      } finally {
        const registry = getToolRegistry();
        for (const toolName of entry.toolNames) {
          registry.unregisterTool(toolName);
        }
        for (const dispose of entry.disposers) {
          try {
            dispose();
          } catch {
            // @ignore-catch — 清理失败不阻断其余资源回收
          }
        }
        this.loaded.delete(id);
        try {
          await entry.cleanup?.();
        } finally {
          this.transitionState(id, 'unloaded', 'unload');
        }
      }
    })();
    entry.unloadPromise = promise;
    return promise;
  }
}

/** 全局单例（app 运行时 / ToolManagerUtils / ToolSearch 共用） */
export const capabilityPackRegistry = new CapabilityPackRegistry({
  stateStore: createFileCapabilityPackStateStore(),
});

/** 获取全局实例（与直接 import 单例等价） */
export function getCapabilityPackRegistry(): CapabilityPackRegistry {
  return capabilityPackRegistry;
}

// #2705：把 pack loaded 状态接入技能注入可见性过滤（office 未 loaded / DROP_OFFICE 时
// 不再注入对应 office 技能；load 后按 isSkillLoaded 动态恢复，无需重启）
import { setSkillVisibilityFilter } from '@modules/skills';
setSkillVisibilityFilter((skill) =>
  capabilityPackRegistry.isSkillLoaded(skill.name)
);
