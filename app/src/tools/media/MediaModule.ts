// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * MediaModule — Media 模块生命周期管理
 *
 * 在应用启动时注册 16 个 media 工具到 ToolManager。
 */

import { getLogger } from '@openliri/infra/monitoring';
import { globalToolManager } from '../core/ToolManager';
import { handleError } from '@openliri/infra/error';
import { registerRuntimeToolMeta } from '../runtimeToolMeta';
import { getCapabilityPackOf, getToolCategory } from '../toolCategories';
import { MEDIA_TOOL_GOVERNANCE } from '../moduleToolGovernance';
import {
  createImageConvertTool,
  createImageResizeTool,
  createImageCropTool,
  createImageRotateTool,
  createImageWatermarkTool,
  createImageAdjustTool,
  createMediaInfoTool,
  createMediaDeleteTool,
  createMediaDeleteBatchTool,
  createVideoCompressTool,
  createVideoExtractAudioTool,
  createVideoExtractThumbnailTool,
  createQRGenerateTool,
  createQRDecodeTool,
  createPdfExtractTool,
  createDocInspectTool,
} from '@openliri/tool-media';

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
      // 图像工具（6）
      globalToolManager.registerTool(createImageConvertTool());
      globalToolManager.registerTool(createImageResizeTool());
      globalToolManager.registerTool(createImageCropTool());
      globalToolManager.registerTool(createImageRotateTool());
      globalToolManager.registerTool(createImageWatermarkTool());
      globalToolManager.registerTool(createImageAdjustTool());

      // 信息工具（1）
      globalToolManager.registerTool(createMediaInfoTool());

      // 删除工具（2，含 Inbox 审批）
      globalToolManager.registerTool(createMediaDeleteTool());
      globalToolManager.registerTool(createMediaDeleteBatchTool());

      // 视频工具（3）
      globalToolManager.registerTool(createVideoCompressTool());
      globalToolManager.registerTool(createVideoExtractAudioTool());
      globalToolManager.registerTool(createVideoExtractThumbnailTool());

      // QR 工具（2）
      globalToolManager.registerTool(createQRGenerateTool());
      globalToolManager.registerTool(createQRDecodeTool());

      // PDF 工具（1）
      globalToolManager.registerTool(createPdfExtractTool());

      // 文档概览工具（1，2026-12-13 方案 §8 第 6 步）：任意格式的第一跳
      globalToolManager.registerTool(createDocInspectTool());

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
          })
        );
      }

      this.status = MediaModuleStatus.READY;
      logger.info('MediaModule ready — 16 media tools registered');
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
      toolCount: 16,
    };
  }
}
