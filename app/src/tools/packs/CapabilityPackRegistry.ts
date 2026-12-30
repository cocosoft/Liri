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
import type {
  CapabilityPackLoader,
  CapabilityPackLoadContribution,
  CapabilityPackManifest,
  CapabilityPackState,
} from './types';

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
  toolNames: string[];
  disposers: Array<() => void>;
  cleanup?: () => void | Promise<void>;
}

export interface CapabilityPackRegistryOptions {
  manifests?: readonly CapabilityPackManifest[];
  loaders?: Readonly<Record<string, CapabilityPackLoader>>;
  flagRules?: Readonly<Record<string, FlagRule>>;
}

export class CapabilityPackRegistry {
  private readonly manifests = new Map<string, CapabilityPackManifest>();
  private readonly toolOwners = new Map<string, string>();
  private readonly loaders = new Map<string, CapabilityPackLoader>();
  private readonly flagRules = new Map<string, FlagRule>();
  private readonly states = new Map<string, CapabilityPackState>();
  private readonly loaded = new Map<string, LoadedEntry>();

  constructor(options: CapabilityPackRegistryOptions = {}) {
    const manifests = options.manifests ?? DEFAULT_MANIFESTS;
    for (const manifest of manifests) {
      this.manifests.set(manifest.id, manifest);
      this.states.set(manifest.id, 'unloaded');
      for (const toolName of manifest.tools) {
        if (!this.toolOwners.has(toolName)) {
          this.toolOwners.set(toolName, manifest.id);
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
    return this.states.get(id) ?? 'unloaded';
  }

  listLoaded(): string[] {
    return [...this.states.entries()]
      .filter(([, state]) => state === 'loaded')
      .map(([id]) => id)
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
    return this.states.get(owner) === 'loaded';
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
    const state = this.states.get(id) ?? 'unloaded';
    if (state === 'unloaded') {
      for (const dep of this.requireManifest(id).requires ?? []) {
        this.install(dep);
      }
      this.states.set(id, 'installed');
    }
  }

  enable(id: string): boolean {
    this.requireManifest(id);
    if (!this.isFlagAllowed(id)) return false;
    const state = this.states.get(id) ?? 'unloaded';
    if (state === 'loaded' || state === 'enabled') return true;
    if (state === 'unloaded') this.install(id);
    this.states.set(id, 'enabled');
    return true;
  }

  async load(id: string): Promise<boolean> {
    const manifest = this.requireManifest(id);
    if (this.states.get(id) === 'loaded') return true;
    if (!this.isFlagAllowed(id)) return false;
    const state = this.states.get(id) ?? 'unloaded';
    if (state === 'unloaded') this.install(id);
    if (this.states.get(id) !== 'enabled') {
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
      this.states.set(id, 'enabled');
      throw error;
    }

    const registry = getToolRegistry();
    const disposers: Array<() => void> = [];
    const toolNames: string[] = [];
    for (const tool of contribution.tools) {
      registry.registerTool(tool);
      toolNames.push(tool.name);
      const governance = moduleToolGovernanceOf(tool.name);
      const effect = resolveToolEffect(tool.name);
      const riskClass =
        governance?.riskClass ??
        TOOL_RISK_CLASSES[tool.name] ??
        deriveToolRiskClass(tool);
      const category = governance?.category ?? getToolCategory(tool.name);
      disposers.push(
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

    this.loaded.set(id, {
      toolNames,
      disposers,
      cleanup: contribution.cleanup,
    });
    this.states.set(id, 'loaded');
    return true;
  }

  async unload(id: string): Promise<void> {
    this.requireManifest(id);
    const entry = this.loaded.get(id);
    if (!entry) {
      if (this.states.get(id) === 'loaded') this.states.set(id, 'unloaded');
      return;
    }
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
      this.states.set(id, 'unloaded');
    }
  }
}

/** 全局单例（app 运行时 / ToolManagerUtils / ToolSearch 共用） */
export const capabilityPackRegistry = new CapabilityPackRegistry();

/** 获取全局实例（与直接 import 单例等价） */
export function getCapabilityPackRegistry(): CapabilityPackRegistry {
  return capabilityPackRegistry;
}
