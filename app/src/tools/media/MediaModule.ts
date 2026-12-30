// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * MediaModule — Media 模块生命周期管理
 *
 * T4：不再在 onReady 一次性注册 17 个 media 工具；只加载**已 enabled** 的
 * `media-image` / `media-video` / `media-audio` 能力包（实际注册由 CapabilityPackRegistry
 * 完成，工具按子域动态加载，未启用 pack 不加载也不注册）。
 */

import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { capabilityPackRegistry } from '../packs/CapabilityPackRegistry';
import { MEDIA_TOOL_GOVERNANCE } from '../moduleToolGovernance';

const logger = getLogger('media:module');

const MEDIA_PACK_IDS = [
  'media-image',
  'media-video',
  'media-audio',
] as const;

export enum MediaModuleStatus {
  UNINITIALIZED = 'uninitialized',
  READY = 'ready',
  DEGRADED = 'degraded',
  SHUTDOWN = 'shutdown',
}

export class MediaModule {
  private status: MediaModuleStatus = MediaModuleStatus.UNINITIALIZED;
  /** 本模块 onReady 触发加载的 pack（onDestroy 时回收；不误卸用户已加载的包） */
  private loadedPackIds: string[] = [];
  private metaDisposers: Array<() => void> = [];

  async onLoad(): Promise<void> {
    logger.info('MediaModule loading...');
  }

  async onReady(): Promise<void> {
    try {
      const loadedNow: string[] = [];
      for (const packId of MEDIA_PACK_IDS) {
        if (capabilityPackRegistry.getState(packId) !== 'enabled') continue;
        if (await capabilityPackRegistry.load(packId)) {
          loadedNow.push(packId);
        }
      }
      this.loadedPackIds = loadedNow;
      this.status = MediaModuleStatus.READY;
      const count = MEDIA_TOOL_GOVERNANCE.filter((gov) =>
        capabilityPackRegistry.isToolLoaded(gov.name)
      ).length;
      logger.info(
        `MediaModule ready — ${loadedNow.length} media pack(s) loaded, ${count} media tools registered`
      );
    } catch (err) {
      await handleError(err, { module: 'media:module', action: 'onReady' });
      this.status = MediaModuleStatus.DEGRADED;
      logger.warn('MediaModule degraded — tool registration failed', {
        error: String(err),
      });
    }
  }

  async onDestroy(): Promise<void> {
    for (const packId of this.loadedPackIds) {
      await capabilityPackRegistry.unload(packId);
    }
    this.loadedPackIds = [];
    for (const dispose of this.metaDisposers.splice(0)) dispose();
    logger.info('MediaModule shutting down...');
    this.status = MediaModuleStatus.SHUTDOWN;
  }

  getStatus(): MediaModuleStatus {
    return this.status;
  }

  getCapabilities() {
    const toolCount = MEDIA_TOOL_GOVERNANCE.filter((gov) =>
      capabilityPackRegistry.isToolLoaded(gov.name)
    ).length;
    return {
      status: this.status,
      toolCount,
    };
  }
}

/**
 * A6-4-4 batch8：media 模块生命周期单例 helper。
 *
 * 统一承接 `ModuleDefinition.media.onReady/onDestroy` 与 main.ts 显式初始化；
 * 重复/并发调用共享同一 ready Promise，避免重复加载 pack。
 */
let mediaModuleInstance: MediaModule | null = null;
let mediaModuleReadyPromise: Promise<void> | null = null;

export async function ensureMediaModuleReady(): Promise<void> {
  if (mediaModuleReadyPromise) return mediaModuleReadyPromise;

  const instance = new MediaModule();
  mediaModuleInstance = instance;
  const readyPromise = instance.onReady();
  mediaModuleReadyPromise = readyPromise;
  try {
    await readyPromise;
  } catch (error) {
    mediaModuleInstance = null;
    mediaModuleReadyPromise = null;
    throw error;
  }
}

export async function destroyMediaModule(): Promise<void> {
  const instance = mediaModuleInstance;
  mediaModuleInstance = null;
  mediaModuleReadyPromise = null;
  if (instance) await instance.onDestroy();
}
