/**
 * mail 模块主类
 * 负责邮件模块生命周期管理、Feature Flag 路由、EmailTool 初始化与 ToolManager 注册
 */

import { getLogger } from '@openliri/kernel/loggerFacade.js';
import { feature } from '@openliri/kernel';
import {
  globalToolManager,
  MAIL_TOOL_GOVERNANCE,
  registerRuntimeToolMeta,
} from '@modules/tools';

import { MailModuleStatus as Status } from '@openliri/office-mail/mail/types';
import type { MailModuleStatus } from '@openliri/office-mail/mail/types';

const logger = getLogger('mail:lifecycle');

/** MailModule 单例 */
let mailModuleInstance: MailModule | null = null;

export class MailModule {
  private status: MailModuleStatus = Status.UNINITIALIZED;
  private emailTool: any = null;
  /** 运行期元数据登记的撤销函数（与工具注册同生命周期） */
  private metaDisposers: Array<() => void> = [];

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
    // A4-0：幂等守卫（框架驱动 + 手动/兜底调用不重复注册工具）
    if (this.status !== Status.UNINITIALIZED) {
      return;
    }
    if (!feature('MAIL_MODULE')) {
      logger.info('MAIL_MODULE feature flag 已关闭，跳过 mail 模块');
      return;
    }

    try {
      const [{ EmailTool }, { createMailSendTool }] = await Promise.all([
        import('@openliri/office-mail/email/EmailTool'),
        import('@openliri/office-mail/mail/tools/MailSendTool'),
      ]);
      this.emailTool = new EmailTool();
      await this.emailTool.configService.load();

      // 注册邮件工具到全局 ToolManager
      globalToolManager.registerTool(createMailSendTool());

      // 2026-12-13：SMTP 外发 ⇒ `external`（仍进 Inbox），经运行期声明供权限层解析。
      for (const gov of MAIL_TOOL_GOVERNANCE) {
        this.metaDisposers.push(
          registerRuntimeToolMeta(gov.name, {
            category: gov.category ?? 'mail',
            pack: gov.pack ?? 'mail',
            riskClass: gov.riskClass,
            readOnly: gov.readOnly,
            destructive: gov.destructive,
          })
        );
      }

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
    for (const dispose of this.metaDisposers) dispose();
    this.metaDisposers = [];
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

  /**
   * 刷新邮箱账户配置后返回最新能力报告：
   * 配置保存/删除发生在运行期，不能复用启动时加载的缓存账户数。
   */
  async refreshCapabilities() {
    if (this.emailTool) {
      try {
        await this.emailTool.configService.load();
      } catch (error) {
        logger.warn('刷新邮箱配置失败，保留现有状态', { error: String(error) });
      }
    }
    return this.getCapabilities();
  }
}
