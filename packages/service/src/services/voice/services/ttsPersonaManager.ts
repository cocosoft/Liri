/**
 * TTSPersonaManager
 * TTS 人设管理系统
 *
 * 人设（Persona）是语音合成的一套完整配置组合，包含：
 *   - 使用的 TTS 提供者
 *   - 语音 ID
 *   - 语速
 *   - 语言
 *
 * 人设支持 CRUD 操作，并可绑定到 Agent，通过 TTSConfigOverlay 生效。
 *
 * 方案 20：支持多工作区 TTS 上下文隔离。
 * 每个工作区绑定独立的 TTS 上下文（currentPersonaId、volume、rate），
 * 工作区切换时自动加载对应上下文，工作区销毁时自动清理。
 */

import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getDefaultConfigOverlay } from './ttsConfigOverlay';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { resolvePyappHome } from '@openliri/infra/environment';

const logger = getLogger('voice:ttsPersona');

/** TTS 上下文（方案 20：多工作区隔离） */
export interface TTSContext {
  currentPersonaId: string | null;
  volume: number;
  rate: number;
}

/** TTS 人设 */
export interface TTSPersona {
  /** 人设唯一标识 */
  id: string;
  /** 人设名称 */
  name: string;
  /** 人设描述 */
  description?: string;
  /** 使用的 TTS 提供者名称 */
  provider: string;
  /** 语音 ID */
  voice: string;
  /** 语速（1.0 为正常） */
  speed: number;
  /** 语言代码 */
  language: string;
  /** 音频格式（如 'mp3', 'wav'），可选 */
  format?: string;
}

/**
 * 创建人设的选项（不含 id，由系统自动生成）
 */
export type CreatePersonaOptions = Omit<TTSPersona, 'id'>;

/** Agent 与人设的绑定关系 */
interface PersonaBinding {
  agentId: string;
  personaId: string;
}

/**
 * TTS 人设管理器
 */
export class TTSPersonaManager {
  /** 人设存储 */
  private static personas: Map<string, TTSPersona> = new Map();

  /** Agent → 人设绑定关系 */
  private static bindings: Map<string, string> = new Map();

  /** 默认人设 ID */
  private static defaultPersonaId: string | null = null;

  /** ID 计数器 */
  private static nextId: number = 1;

  /** 持久化懒加载状态 */
  private static loaded = false;
  private static loadedHome: string | null = null;

  private static getConfigPath(): string {
    return join(resolvePyappHome(), 'settings', 'tts-personas.json');
  }

  /** 首次访问时从磁盘加载；LIRI_HOME 变化时重新加载 */
  private static ensureLoaded(): void {
    const home = resolvePyappHome();
    if (this.loaded && this.loadedHome === home) return;
    this.loaded = true;
    this.loadedHome = home;
    this.personas.clear();
    this.bindings.clear();
    this.defaultPersonaId = null;
    this.nextId = 1;

    const configPath = this.getConfigPath();
    if (!existsSync(configPath)) return;
    try {
      const parsed = JSON.parse(readFileSync(configPath, 'utf-8')) as {
        nextId?: number;
        defaultPersonaId?: string | null;
        personas?: TTSPersona[];
        bindings?: Array<{ agentId: string; personaId: string }>;
      };
      for (const persona of parsed.personas ?? []) {
        if (persona && typeof persona.id === 'string') {
          this.personas.set(persona.id, persona);
        }
      }
      for (const binding of parsed.bindings ?? []) {
        if (binding && typeof binding.agentId === 'string') {
          this.bindings.set(binding.agentId, binding.personaId);
        }
      }
      this.defaultPersonaId =
        typeof parsed.defaultPersonaId === 'string'
          ? parsed.defaultPersonaId
          : null;
      let maxExistingSuffix = 0;
      for (const persona of this.personas.values()) {
        const match = /^persona_(\d+)$/.exec(persona.id);
        if (match) {
          maxExistingSuffix = Math.max(
            maxExistingSuffix,
            Number.parseInt(match[1] ?? '0', 10)
          );
        }
      }
      const parsedNextId =
        typeof parsed.nextId === 'number' &&
        Number.isInteger(parsed.nextId) &&
        parsed.nextId > 0
          ? parsed.nextId
          : 1;
      // #1964：旧配置缺 nextId 或 nextId 落后时不得覆盖已有人设
      this.nextId = Math.max(parsedNextId, maxExistingSuffix + 1);
    } catch (error) {
      logger.warn('TTSPersonaManager · 配置加载失败，使用空状态', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.personas.clear();
      this.bindings.clear();
      this.defaultPersonaId = null;
      this.nextId = 1;
    }
  }

  private static persist(): void {
    try {
      const configPath = this.getConfigPath();
      mkdirSync(join(configPath, '..'), { recursive: true });
      writeFileSync(
        configPath,
        JSON.stringify(
          {
            nextId: this.nextId,
            defaultPersonaId: this.defaultPersonaId,
            personas: Array.from(this.personas.values()),
            bindings: Array.from(this.bindings.entries()).map(
              ([agentId, personaId]) => ({ agentId, personaId })
            ),
          },
          null,
          2
        ),
        'utf-8'
      );
    } catch (error) {
      void handleError(error, {
        module: 'services:voice:ttsPersonaManager',
        action: 'persist',
      });
      // #1961：落盘失败必须向调用方传播，不能静默返回成功
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  /**
   * 列出所有人设
   */
  static list(): TTSPersona[] {
    this.ensureLoaded();
    return Array.from(TTSPersonaManager.personas.values()).map((persona) => ({
      ...persona,
    }));
  }

  /**
   * 列出人设详情列表（含绑定 Agent 和默认状态）
   */
  static listDetail(): Array<
    TTSPersona & { isActive: boolean; boundAgentIds: string[] }
  > {
    this.ensureLoaded();
    return Array.from(TTSPersonaManager.personas.values()).map((persona) => ({
      ...persona,
      isActive: persona.id === TTSPersonaManager.defaultPersonaId,
      boundAgentIds: TTSPersonaManager.getAgentBindings(persona.id),
    }));
  }

  /**
   * 获取单个人设
   */
  static get(id: string): TTSPersona | undefined {
    this.ensureLoaded();
    const persona = TTSPersonaManager.personas.get(id);
    return persona ? { ...persona } : undefined;
  }

  /**
   * 创建新的人设
   *
   * @returns 创建完成的人设（含自动生成的 id）
   */
  static create(options: CreatePersonaOptions): TTSPersona {
    this.ensureLoaded();
    const id = `persona_${TTSPersonaManager.nextId++}`;

    const persona: TTSPersona = {
      id,
      name: options.name,
      description: options.description,
      provider: options.provider,
      voice: options.voice,
      speed: options.speed,
      language: options.language,
      format: options.format,
    };

    TTSPersonaManager.personas.set(id, persona);
    this.persist();

    logger.info('TTSPersonaManager · 创建人设', {
      id,
      name: options.name,
      provider: options.provider,
    });

    return { ...persona };
  }

  /**
   * 更新现有的人设
   *
   * @param id 人设 ID
   * @param partial 要更新的字段
   * @returns 是否更新成功（false 表示人设不存在）
   */
  static update(id: string, partial: Partial<CreatePersonaOptions>): boolean {
    this.ensureLoaded();
    const existing = TTSPersonaManager.personas.get(id);
    if (!existing) {
      logger.warn('TTSPersonaManager · 更新人设失败：不存在', { id });
      return false;
    }

    const updated: TTSPersona = {
      ...existing,
      ...partial,
      id, // 防止 id 被覆盖
    };

    TTSPersonaManager.personas.set(id, updated);
    this.persist();

    logger.info('TTSPersonaManager · 更新人设', { id, name: updated.name });

    return true;
  }

  /**
   * 删除人设
   *
   * 同时会清理该人设的所有 Agent 绑定关系。
   *
   * @returns 是否删除成功（false 表示人设不存在）
   */
  static delete(id: string): boolean {
    this.ensureLoaded();
    const existed = TTSPersonaManager.personas.has(id);
    if (!existed) {
      logger.warn('TTSPersonaManager · 删除人设失败：不存在', { id });
      return false;
    }

    TTSPersonaManager.personas.delete(id);

    // 清理与该人设相关的所有绑定
    for (const [agentId, personaId] of TTSPersonaManager.bindings) {
      if (personaId === id) {
        TTSPersonaManager.bindings.delete(agentId);
      }
    }
    if (TTSPersonaManager.defaultPersonaId === id) {
      TTSPersonaManager.defaultPersonaId = null;
    }
    // 清理引用已删除人设的工作区上下文，保留 volume/rate 等其它设置
    for (const [workspaceId, context] of TTSPersonaManager.personaContexts) {
      if (context.currentPersonaId === id) {
        TTSPersonaManager.personaContexts.set(workspaceId, {
          ...context,
          currentPersonaId: null,
        });
      }
    }
    this.persist();

    logger.info('TTSPersonaManager · 删除人设', { id });

    return true;
  }

  /**
   * 将人设绑定到 Agent
   *
   * 绑定后可通过 TTSConfigOverlay 应用该人设的配置。
   * 同一 Agent 只能绑定一个人设，新绑定会覆盖旧绑定。
   */
  static bindToAgent(agentId: string, personaId: string): boolean {
    this.ensureLoaded();
    const persona = TTSPersonaManager.personas.get(personaId);
    if (!persona) {
      logger.warn('TTSPersonaManager · 绑定 Agent 失败：人设不存在', {
        agentId,
        personaId,
      });
      return false;
    }

    TTSPersonaManager.bindings.set(agentId, personaId);
    this.persist();

    logger.info('TTSPersonaManager · 绑定 Agent', {
      agentId,
      personaId,
      personaName: persona.name,
    });

    return true;
  }

  /**
   * 解除 Agent 的人设绑定
   */
  static unbindFromAgent(agentId: string): void {
    this.ensureLoaded();
    TTSPersonaManager.bindings.delete(agentId);
    this.persist();
    logger.info('TTSPersonaManager · 解除 Agent 绑定', { agentId });
  }

  /**
   * 获取 Agent 绑定的人设
   */
  static getPersonaForAgent(agentId: string): TTSPersona | undefined {
    this.ensureLoaded();
    const personaId = TTSPersonaManager.bindings.get(agentId);
    if (!personaId) {
      return undefined;
    }

    const persona = TTSPersonaManager.personas.get(personaId);
    return persona ? { ...persona } : undefined;
  }

  /**
   * 获取 Agent 绑定的人设 ID
   */
  static getPersonaIdForAgent(agentId: string): string | undefined {
    this.ensureLoaded();
    return TTSPersonaManager.bindings.get(agentId);
  }

  /**
   * 获取所有人设绑定关系
   */
  static listBindings(): Array<{ agentId: string; personaId: string }> {
    this.ensureLoaded();
    return Array.from(TTSPersonaManager.bindings.entries()).map(
      ([agentId, personaId]) => ({ agentId, personaId })
    );
  }

  /**
   * 获取人设的绑定 Agent 列表
   */
  static getAgentBindings(personaId: string): string[] {
    this.ensureLoaded();
    const agents: string[] = [];
    for (const [agentId, pid] of TTSPersonaManager.bindings) {
      if (pid === personaId) {
        agents.push(agentId);
      }
    }
    return agents;
  }

  /**
   * 设为默认人设
   */
  static setDefault(personaId: string | null): boolean {
    this.ensureLoaded();
    if (personaId === null) {
      TTSPersonaManager.defaultPersonaId = null;
      this.persist();
      return true;
    }
    const persona = TTSPersonaManager.personas.get(personaId);
    if (!persona) {
      logger.warn('TTSPersonaManager · 设置默认人设失败：不存在', {
        personaId,
      });
      return false;
    }
    TTSPersonaManager.defaultPersonaId = personaId;
    this.persist();
    return true;
  }

  /**
   * 获取默认人设 ID
   */
  static getDefaultId(): string | null {
    this.ensureLoaded();
    return TTSPersonaManager.defaultPersonaId;
  }

  /**
   * 获取默认人设
   */
  static getDefault(): TTSPersona | undefined {
    this.ensureLoaded();
    if (!TTSPersonaManager.defaultPersonaId) return undefined;
    const persona = TTSPersonaManager.personas.get(
      TTSPersonaManager.defaultPersonaId
    );
    return persona ? { ...persona } : undefined;
  }

  /**
   * 应用人设配置到 TTSConfigOverlay
   *
   * 将 Agent 所绑定的人设配置写入全局 TTSConfigOverlay 的提供者默认配置中，
   * 使其在后续 TTS 调用中自动生效。
   *
   * @param agentId Agent ID
   * @returns 是否成功应用（false 表示 Agent 未绑定人设）
   */
  static applyPersonaToOverlay(agentId: string): boolean {
    this.ensureLoaded();
    const persona = TTSPersonaManager.getPersonaForAgent(agentId);
    if (!persona) {
      logger.warn('TTSPersonaManager · 应用人设失败：Agent 未绑定', {
        agentId,
      });
      return false;
    }

    try {
      const overlay = getDefaultConfigOverlay();

      overlay.setProviderDefaults(persona.provider, {
        voice: persona.voice,
        speed: persona.speed,
        language: persona.language,
        ...(persona.format ? { format: persona.format } : {}),
      });

      logger.info('TTSPersonaManager · 应用人设到配置覆盖', {
        agentId,
        personaId: persona.id,
        provider: persona.provider,
      });

      return true;
    } catch (error) {
      void handleError(error, {
        module: 'services:voice:ttsPersonaManager',
        action: 'applyPersonaToOverlay',
        context: { agentId, personaId: persona.id },
      });
      return false;
    }
  }

  /**
   * 清空所有人设和绑定关系（主要用于测试）
   */
  static reset(): void {
    const count = TTSPersonaManager.personas.size;
    const bindCount = TTSPersonaManager.bindings.size;
    TTSPersonaManager.personas.clear();
    TTSPersonaManager.bindings.clear();
    TTSPersonaManager.personaContexts.clear();
    TTSPersonaManager.defaultPersonaId = null;
    TTSPersonaManager.nextId = 1;
    TTSPersonaManager.loaded = false;
    TTSPersonaManager.loadedHome = null;
    logger.info('TTSPersonaManager · 重置', {
      personaCount: count,
      bindingCount: bindCount,
    });
  }

  // ===========================================================
  // 多工作区 TTS 上下文隔离（方案 20）
  // ===========================================================

  /** 工作区 → TTS 上下文映射 */
  private static personaContexts = new Map<string, TTSContext>();

  /**
   * getContext — 获取指定工作区的 TTS 上下文（方案 20）
   *
   * 如果该工作区尚无上下文，自动创建默认上下文。
   *
   * @param workspaceId 工作区 ID
   * @returns 该工作区的 TTS 上下文
   */
  static getContext(workspaceId: string): TTSContext {
    let context = TTSPersonaManager.personaContexts.get(workspaceId);
    if (!context) {
      context = {
        currentPersonaId: null,
        volume: 1.0,
        rate: 1.0,
      };
      TTSPersonaManager.personaContexts.set(workspaceId, context);
    }
    return { ...context };
  }

  /**
   * removeContext — 销毁工作区时清理 TTS 上下文（方案 20）
   *
   * @param workspaceId 工作区 ID
   */
  static removeContext(workspaceId: string): void {
    TTSPersonaManager.personaContexts.delete(workspaceId);
    logger.debug('TTSPersonaManager · 移除 TTS 上下文', { workspaceId });
  }

  /**
   * setContext — 设置指定工作区的 TTS 上下文（方案 20）
   *
   * @param workspaceId 工作区 ID
   * @param context TTS 上下文
   */
  static setContext(workspaceId: string, context: TTSContext): void {
    TTSPersonaManager.personaContexts.set(workspaceId, { ...context });
  }
}
