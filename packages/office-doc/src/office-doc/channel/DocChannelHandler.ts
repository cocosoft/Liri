/**
 * doc 模块渠道感知处理器
 * 注入 ChannelManager，支持渠道内创建文档和发送文件
 */

import { getLogger } from '@openliri/kernel/loggerFacade.js';
import { AppError } from '@openliri/infra/error/types';
const logger = getLogger('doc:channel');

/** 2026-12-26：未接线告警同进程只提示一次，避免每条注册路径重复刷屏 */
let unregisteredToolsWarned = false;

/** 测试隔离：重置未接线告警去重状态 */
export function resetDocChannelWarnState(): void {
  unregisteredToolsWarned = false;
}

/**
 * doc 模块渠道处理器
 * 通过 DI 注入 ChannelManager 实例
 */
export class DocChannelHandler {
  // TODO: 注入 ChannelManager 实例
  // private channelManager: ChannelManager;

  constructor(/* channelManager: ChannelManager */) {
    // this.channelManager = channelManager;
  }

  /**
   * 渠道内创建文档并发送文件预览
   * G-12：显式未实现——原静默 log 返回成功属"假成功"，改为抛出明确错误
   */
  async createAndSend(
    channelId: string,
    args: { filename: string; content: string }
  ): Promise<void> {
    throw new AppError(
      '渠道内创建文档功能未实现',
      'UNIMPLEMENTED' as any,
      'MEDIUM' as any,
      'DOC_CHANNEL_UNIMPLEMENTED',
      { channelId, filename: args.filename }
    );
  }

  /**
   * 注册渠道感知工具到 ToolManager
   * G-12：未实现——不再输出"已注册"误导日志
   */
  registerTools(): void {
    if (unregisteredToolsWarned) {
      logger.debug(
        '渠道感知工具未注册（已提示过，跳过重复告警）：DocChannelHandler 尚未接入 ToolManager（G-12）'
      );
      return;
    }
    unregisteredToolsWarned = true;
    // #2692：G-12 尚未接入 ToolManager 属已知未完成状态，降级为 debug 避免每进程启动 warn 刷屏；
    // 真正调用 createAndSend 时仍 fail-loud 抛 DOC_CHANNEL_UNIMPLEMENTED。
    logger.debug(
      '渠道感知工具未注册：DocChannelHandler 尚未接入 ToolManager（G-12 未完成，降级 debug）'
    );
  }
}
