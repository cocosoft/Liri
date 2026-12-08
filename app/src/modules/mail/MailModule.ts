/**
 * mail 模块主类
 * 负责邮件模块生命周期管理、Feature Flag 路由、EmailTool 初始化与 ToolManager 注册
 */

import { getLogger } from '@openliri/kernel/loggerFacade.js';
import { feature } from '@openliri/kernel';
import { globalToolManager } from '@modules/tools';

import { MailModuleStatus as Status } from '@openliri/office/mail/types';
import type { MailModuleStatus } from '@openliri/office/mail/types';
import { createMailSendTool } from '@openliri/office/mail/tools/MailSendTool';

const logger = getLogger('mail:lifecycle');

/** MailModule 单例 */
let mailModuleInstance: MailModule | null = null;

export class MailModule {
  private status: MailModuleStatus = Status.UNINITIALIZED;
  private emailTool: any = null;

  /**
   * 获取模块单例
   */
  static getInstance(): MailModule {
    if (!mailModuleInstance) {
      mailModuleInstance = new MailModule();
    }
    return mailModuleInstance;
  }

  async onLoad(): Promise<void> {
    logger.info('MailModule 加载中...');
  }

  async onReady(): Promise<void> {
    if (!feature('MAIL_MODULE')) {
      logger.info('MAIL_MODULE feature flag 已关闭，跳过 mail 模块');
      return;
    }

    try {
      const { EmailTool } = await import('@openliri/office/email/EmailTool');
      this.emailTool = new EmailTool();
      await this.emailTool.configService.load();

      // 注册邮件工具到全局 ToolManager
      globalToolManager.registerTool(createMailSendTool());

      this.status = Status.READY;
      logger.info('MailModule 就绪 — 邮件工具已注册', {
        accounts: this.emailTool.getAccounts().length,
      });
    } catch (error) {
      logger.warn('邮件模块初始化失败', { error: String(error) });
      this.status = Status.DEGRADED;
    }
  }

  async onDestroy(): Promise<void> {
    logger.info('MailModule 销毁中...');
    // N-6：注销已注册工具，避免模块重启后工具重复注册
    try {
      globalToolManager.unregisterTool('mail:send');
    } catch {
      /* 注销失败不阻塞销毁 */
    }
    this.emailTool = null;
    this.status = Status.SHUTDOWN;
  }

  getStatus(): MailModuleStatus {
    return this.status;
  }

  /**
   * 获取模块能力报告（前端的 /v1/mail/status 数据来源）
   */
  getCapabilities() {
    return {
      status: this.status,
      accountCount: this.emailTool?.getAccounts().length ?? 0,
      imapEnabled: feature('MAIL_IMAP'),
    };
  }
}
