/**
 * 邮件配置服务
 * 负责邮箱凭据的 AES-GCM 加密存储、密钥指纹校验和配置加载
 */

import * as fs from 'fs';
import * as path from 'path';
import { resolvePyappHome } from '@openliri/infra/environment';
import { Logger, LogLevel } from '@openliri/infra/monitoring';

import type { EmailConfig, EmailAccount } from '../mail/types';
import {
  decryptPassword,
  getEncryptionKeyFingerprint,
  isEncryptedPassword,
} from './crypto';

const logger = new Logger({
  module: 'mail:config',
  level: LogLevel.INFO,
});

/** 配置文件路径 */
function getConfigPath(): string {
  return path.join(resolvePyappHome(), 'office', 'config', 'email.json');
}

/**
 * 邮件配置服务
 * 采用 AES-256-GCM 加密存储、密钥指纹校验
 */
export class EmailConfigService {
  private config: EmailConfig | null = null;

  /**
   * 加载邮箱配置
   * D-6 修复：配置损坏时不再静默返回空配置（防止 addAccount 在空配置上追加导致旧配置永久丢失），
   * 而是将损坏文件备份后返回空配置并记录错误
   */
  async load(): Promise<EmailConfig> {
    try {
      const configPath = getConfigPath();
      if (!fs.existsSync(configPath)) {
        // 清空内存缓存：否则长生命周期实例 getAccounts() 仍返回已删除文件的旧账户
        this.config = null;
        logger.info('邮箱配置文件不存在，返回空配置');
        return { accounts: [] };
      }

      const raw = fs.readFileSync(configPath, 'utf-8');
      const parsed = JSON.parse(raw) as EmailConfig;
      this.config = parsed;

      // 密钥指纹校验：不匹配仅告警（不抛错，避免被误判为配置文件损坏而丢失配置，
      // 使用期由 EmailSender/EmailReader 的 assertKeyFingerprint 快速失败并提示重新配置）
      for (const account of parsed.accounts) {
        this.validateKeyFingerprint(account);
      }

      logger.info('邮箱配置已加载', {
        accountCount: parsed.accounts.length,
      });
      return this.config;
    } catch (error) {
      // 配置不可用（损坏/读取失败）时清空内存缓存，避免 getAccounts() 继续返回旧账户
      this.config = null;
      // D-6 修复：JSON 损坏时备份原文件，避免下次 save 直接覆盖丢失
      try {
        const configPath = getConfigPath();
        if (fs.existsSync(configPath)) {
          const backupPath = `${configPath}.corrupt-${Date.now()}.bak`;
          fs.copyFileSync(configPath, backupPath);
          logger.warn('邮箱配置损坏，已备份原文件', {
            backupPath,
            error: String(error),
          });
        }
      } catch (backupErr) {
        logger.warn('邮箱配置损坏备份失败', { error: String(backupErr) });
      }
      return { accounts: [] };
    }
  }

  /**
   * 保存邮箱配置（加密存储）
   * D-6 修复：pass 字段已在写入前由调用方加密；配置文件整体结构明文保存（依赖 pass 字段单独加密）
   */
  async save(config: EmailConfig): Promise<void> {
    const configDir = path.dirname(getConfigPath());
    if (!fs.existsSync(configDir)) {
      fs.mkdirSync(configDir, { recursive: true });
    }

    // 补写密钥指纹：仅针对无指纹且能用当前密钥解密成功的密文凭据
    // （已有指纹保留原值，避免账号 upsert 时把旧密钥密文误标为新指纹）
    const currentFingerprint = getEncryptionKeyFingerprint();
    for (const account of config.accounts) {
      if (account.storedFingerprint) continue;
      if (!account.pass || !isEncryptedPassword(account.pass)) continue;
      try {
        decryptPassword(account.pass);
        account.storedFingerprint = currentFingerprint;
      } catch (err) {
        logger.warn('邮箱凭据无法用当前密钥解密，跳过指纹补写', {
          provider: account.provider,
          error: String(err),
        });
      }
    }

    fs.writeFileSync(getConfigPath(), JSON.stringify(config, null, 2), 'utf-8');
    this.config = config;
    logger.info('邮箱配置已保存');
  }

  /**
   * 获取已配置账户列表
   */
  getAccounts(): EmailAccount[] {
    return this.config?.accounts || [];
  }

  /**
   * 添加邮箱账户
   */
  async addAccount(account: EmailAccount): Promise<void> {
    const config = await this.load();
    config.accounts.push(account);
    await this.save(config);
  }

  /**
   * 密钥指纹校验
   * 加载配置时对比指纹，不匹配记录告警并提示重新配置
   */
  private validateKeyFingerprint(account: EmailAccount): void {
    if (!account.storedFingerprint) return;
    const currentFingerprint = getEncryptionKeyFingerprint();
    if (currentFingerprint !== account.storedFingerprint) {
      logger.warn('邮箱凭据密钥指纹不匹配，请重新配置邮箱账户', {
        provider: account.provider,
      });
    }
  }
}
