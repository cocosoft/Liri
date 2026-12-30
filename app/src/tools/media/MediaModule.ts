// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * MediaModule — Media 模块生命周期管理
 *
 * 在应用启动时注册 17 个 media 工具到 ToolManager（2026-12-18 新增 document_render）。
 */

import { getLogger } from '@openliri/infra/monitoring';
import { globalToolManager } from '../core/ToolManager';
import { handleError } from '@openliri/infra/error';
import { registerRuntimeToolMeta } from '../runtimeToolMeta';
import { getCapabilityPackOf, getToolCategory } from '../toolCategories';
import { MEDIA_TOOL_GOVERNANCE } from '../moduleToolGovernance';

const logger = getLogger('media:module');

export enum MediaModuleStatus {
  UNINITIALIZED = 'uninitialized',
  READY = 'ready',
  DEGRADED = 'degraded',
  SHUTDOWN = 'shutdown',
}

export class MediaModule {
  private status: MediaModuleStatus = MediaModuleStatus.UNINITIALIZED;
  /**
   * 2026-11-28（11-26 盘点 §7.5）：运行期元数据登记的撤销函数。
   *
   * 与工具注册同生命周期：`onDestroy` 一并撤销（卸载即撤销，不留下"报表里有、注册表里没有"的悬挂项）。
   */
  private metaDisposers: Array<() => void> = [];

  async onLoad(): Promise<void> {
    logger.info('MediaModule loading...');
  }

  async onReady(): Promise<void> {
    try {
      // T1：领域包改为按需动态加载，core 静态图不再拖入 @openliri/tool-media。
      const { createMediaModuleTools } = await import('@openliri/tool-media');
      // A6-1-1：工具构造清单已归位到 @openliri/tool-media（包内不触碰全局单例）；
      // 本处只做注册与运行期元数据广播的薄适配。
      for (const tool of createMediaModuleTools()) {
        globalToolManager.registerTool(tool);
      }

      // 2026-11-28（11-26 盘点 §7.5）：**声明与报表同源** —— 逐个广播运行期元数据
      // （风险 / 只读 / 类别 / 包），否则可见性报表里 media_* 的风险恒为 `unknown`。
      for (const gov of MEDIA_TOOL_GOVERNANCE) {
        this.metaDisposers.push(
          registerRuntimeToolMeta(gov.name, {
            category: getToolCategory(gov.name),
            pack: getCapabilityPackOf(gov.name) ?? 'media',
            riskClass: gov.riskClass,
            readOnly: gov.readOnly,
            // 2026-12-13：删除类（destructive）⇒ 权限层始终询问，不随「无规则即放行」
            destructive: gov.destructive,
            // 2026-12-18：幂等声明（模块工具不在 TOOL_EFFECTS）⇒ 只读重试不再升级审批
            idempotent: gov.effect.idempotent,
          })
        );
      }

      this.status = MediaModuleStatus.READY;
      logger.info('MediaModule ready — 17 media tools registered');
    } catch (err) {
      await handleError(err, { module: 'media:module', action: 'onReady' });
      this.status = MediaModuleStatus.DEGRADED;
      logger.warn('MediaModule degraded — tool registration failed', {
        error: String(err),
      });
    }
  }

  async onDestroy(): Promise<void> {
    for (const dispose of this.metaDisposers) dispose();
    this.metaDisposers = [];
    logger.info('MediaModule shutting down...');
    this.status = MediaModuleStatus.SHUTDOWN;
  }

  getStatus(): MediaModuleStatus {
    return this.status;
  }

  getCapabilities() {
    return {
      status: this.status,
      toolCount: 17,
    };
  }
}

/**
 * A6-4-4 batch8：media 模块生命周期单例 helper。
 *
 * 统一承接 `ModuleDefinition.media.onReady/onDestroy` 与 main.ts 显式初始化；
 * 重复/并发调用共享同一 ready Promise，避免 17 个工具与运行期元数据重复注册。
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
