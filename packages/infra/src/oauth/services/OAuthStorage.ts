// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * OAuth Token 安全存储服务（唯一实现）
 *
 * 使用 AES-256-GCM + PBKDF2(100k iterations) 加密存储每个 Token 到独立文件。
 * 文件权限 0o600，每个 Token 独立加密。
 *
 * TokenManager 是唯一的 Token 管理入口，本存储是唯一的持久化实现。
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'crypto';
import {
  access,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  unlink,
  writeFile,
} from 'fs/promises';
import { join } from 'path';
import { getLogger } from '@openliri/infra/monitoring';
import { resolvePyappHome } from '@openliri/infra/environment';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { getRuntimeConfig } from '@openliri/infra/config';
// AES-256-GCM 参数统一到真源 `../utils/OAuthCrypto.ts`（硬编码治理「同名常量」B2b）——
// 以**别名导入**保留原有局部名 ⇒ 加解密实现**逐字不动**（用法零改动，降低安全代码 review 风险）。
import {
  OAUTH_CIPHER_ALGORITHM as ALGORITHM,
  OAUTH_CIPHER_IV_LENGTH as IV_LENGTH,
  OAUTH_CIPHER_AUTH_TAG_LENGTH as AUTH_TAG_LENGTH,
  OAUTH_CIPHER_KEY_LENGTH as KEY_LENGTH,
  OAUTH_PBKDF2_ITERATIONS as ITERATIONS,
} from '../utils/OAuthCrypto.js';

const logger = getLogger('OAuthStorage');

/** issue #2610：加密密钥配置缺失的告警只输出一次 */
let oauthKeyMissingWarned = false;

function isEncryptionKeyConfigError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message.includes('OAUTH_ENCRYPTION_KEY 环境变量未配置') ||
      error.message.includes('OAUTH_ENCRYPTION_KEY 长度不足'))
  );
}

function warnOAuthKeyMissingOnce(): void {
  if (oauthKeyMissingWarned) return;
  oauthKeyMissingWarned = true;
  logger.warn(
    'OAUTH_ENCRYPTION_KEY 未配置或无效，OAuth Token 加密存储不可用；已跳过令牌加载（配置后需重启生效）'
  );
}

/**
 * PBKDF2 盐（**本存储专用**；密钥强度依赖 `OAUTH_ENCRYPTION_KEY`）。
 * 硬编码治理「同名常量」B2b：与 `OAuthProviderStore.ts` 的盐**值不同**（不同事实）
 * ⇒ 原同名 `PBKDF2_SALT` 具误导性，改名消歧（**值不变** ⇒ 存量密文照常解密）。
 */
const TOKEN_PBKDF2_SALT = Buffer.from('pyapp-oauth-salt-v2');

/**
 * OAuth Token 数据结构（唯一版本）
 */
export interface OAuthTokenData {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  tokenType?: string;
  scopes?: string[];
  subscriptionType?: string | null;
  rateLimitTier?: string | null;
}

/**
 * OAuth 存储服务接口
 */
export interface OAuthStorage {
  saveToken(serverKey: string, token: OAuthTokenData): Promise<void>;
  loadToken(serverKey: string): Promise<OAuthTokenData | null>;
  deleteToken(serverKey: string): Promise<void>;
  deleteAllTokens(): Promise<void>;
  /** 列出所有已存储的 serverKey */
  listKeys(): Promise<string[]>;
}

/**
 * OAuth 存储服务实现（AES-256-GCM 加密，每 Token 独立文件）
 */
class OAuthStorageImpl implements OAuthStorage {
  private storageDir: string;

  constructor(storagePath?: string) {
    this.storageDir =
      storagePath || join(resolvePyappHome(), 'oauth', 'tokens');
  }

  /** 确保存储目录存在 */
  private async ensureDir(): Promise<void> {
    await mkdir(this.storageDir, { recursive: true });
  }

  /**
   * 获取 Token 文件路径：`v2_<sha256(serverKey) 前 32 位>`，不同 serverKey 永不碰撞。
   * 原始 serverKey 加密保存在载荷内（供 listKeys 还原）。
   */
  private filePath(serverKey: string): string {
    const digest = createHash('sha256')
      .update(serverKey, 'utf8')
      .digest('hex')
      .slice(0, 32);
    return join(this.storageDir, `v2_${digest}.token.enc`);
  }

  /** 旧版清洗命名（仅用于兼容既有令牌文件） */
  private legacyFilePath(serverKey: string): string {
    const safe = serverKey.replace(/[^a-zA-Z0-9_-]/g, '_');
    return join(this.storageDir, `${safe}.token.enc`);
  }

  /** 解密并解析令牌文件；剥离内部 serverKey 字段后返回 OAuthTokenData */
  private async readTokenFile(
    filePath: string,
    key: Buffer
  ): Promise<{ token: OAuthTokenData; serverKey?: string }> {
    const encrypted = await readFile(filePath);
    const raw: unknown = JSON.parse(this.decrypt(encrypted, key));
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new AppError(
        'OAuth 令牌文件载荷不是 JSON 对象',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'OAUTH_TOKEN_STORE_CORRUPT'
      );
    }
    const record = raw as Record<string, unknown>;
    const accessToken = record['accessToken'];
    if (typeof accessToken !== 'string' || accessToken.trim().length === 0) {
      throw new AppError(
        'OAuth 令牌文件缺少有效 accessToken',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'OAUTH_TOKEN_STORE_CORRUPT'
      );
    }
    const expiresAt = record['expiresAt'];
    if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) {
      throw new AppError(
        'OAuth 令牌文件缺少有效 expiresAt',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'OAUTH_TOKEN_STORE_CORRUPT'
      );
    }
    const serverKey =
      typeof record['serverKey'] === 'string' ? record['serverKey'] : undefined;
    delete record['serverKey'];
    const refreshToken =
      typeof record['refreshToken'] === 'string' ? record['refreshToken'] : '';
    return {
      token: {
        ...record,
        accessToken,
        refreshToken,
        expiresAt,
      } as unknown as OAuthTokenData,
      ...(serverKey !== undefined ? { serverKey } : {}),
    };
  }

  async saveToken(serverKey: string, token: OAuthTokenData): Promise<void> {
    // issue #2441：写入前校验字段形状，与 readTokenFile 口径对称，畸形令牌 fail-closed
    if (!token || typeof token !== 'object' || Array.isArray(token)) {
      throw new AppError(
        'OAuth 令牌数据必须是对象',
        ErrorCategory.VALIDATION,
        ErrorSeverity.HIGH,
        'OAUTH_TOKEN_INVALID'
      );
    }
    const raw = token as unknown as Record<string, unknown>;
    if (
      typeof raw['accessToken'] !== 'string' ||
      raw['accessToken'].trim().length === 0
    ) {
      throw new AppError(
        'OAuth 令牌缺少有效 accessToken',
        ErrorCategory.VALIDATION,
        ErrorSeverity.HIGH,
        'OAUTH_TOKEN_INVALID'
      );
    }
    if (
      typeof raw['expiresAt'] !== 'number' ||
      !Number.isFinite(raw['expiresAt'])
    ) {
      throw new AppError(
        'OAuth 令牌缺少有效 expiresAt',
        ErrorCategory.VALIDATION,
        ErrorSeverity.HIGH,
        'OAUTH_TOKEN_INVALID'
      );
    }
    if (
      raw['refreshToken'] !== undefined &&
      typeof raw['refreshToken'] !== 'string'
    ) {
      throw new AppError(
        'OAuth 令牌 refreshToken 必须是字符串',
        ErrorCategory.VALIDATION,
        ErrorSeverity.HIGH,
        'OAUTH_TOKEN_INVALID'
      );
    }
    if (
      raw['scopes'] !== undefined &&
      (!Array.isArray(raw['scopes']) ||
        raw['scopes'].some((scope) => typeof scope !== 'string'))
    ) {
      throw new AppError(
        'OAuth 令牌 scopes 必须是字符串数组',
        ErrorCategory.VALIDATION,
        ErrorSeverity.HIGH,
        'OAUTH_TOKEN_INVALID'
      );
    }
    for (const key of [
      'tokenType',
      'subscriptionType',
      'rateLimitTier',
    ] as const) {
      if (raw[key] !== undefined && typeof raw[key] !== 'string') {
        throw new AppError(
          `OAuth 令牌 ${key} 必须是字符串`,
          ErrorCategory.VALIDATION,
          ErrorSeverity.HIGH,
          'OAUTH_TOKEN_INVALID'
        );
      }
    }
    const normalizedToken: OAuthTokenData = {
      ...token,
      refreshToken:
        typeof raw['refreshToken'] === 'string' ? raw['refreshToken'] : '',
    };
    await this.ensureDir();
    const key = await this.getEncryptionKey();
    const encrypted = this.encrypt(
      JSON.stringify({ ...normalizedToken, serverKey }),
      key
    );
    const targetPath = this.filePath(serverKey);
    const tmpPath = `${targetPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await writeFile(tmpPath, encrypted, { mode: 0o600 });
      await rename(tmpPath, targetPath);
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => {
        // @ignore-catch — 清理失败不覆盖原始错误
      });
      throw error;
    }
    logger.debug(`Token saved for ${serverKey}`);
  }

  async loadToken(serverKey: string): Promise<OAuthTokenData | null> {
    try {
      let filePath = this.filePath(serverKey);
      try {
        await access(filePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        const legacyPath = this.legacyFilePath(serverKey);
        try {
          await access(legacyPath);
          filePath = legacyPath;
        } catch (legacyError) {
          if ((legacyError as NodeJS.ErrnoException).code === 'ENOENT') {
            return null;
          }
          throw legacyError;
        }
      }
      const key = await this.getEncryptionKey();
      const { token } = await this.readTokenFile(filePath, key);
      return token;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      if (isEncryptionKeyConfigError(error)) {
        warnOAuthKeyMissingOnce();
        return null;
      }
      logger.error(`Failed to load token for ${serverKey}:`, error);
      throw error;
    }
  }

  async deleteToken(serverKey: string): Promise<void> {
    const paths = new Set([
      this.filePath(serverKey),
      this.legacyFilePath(serverKey),
    ]);
    for (const filePath of paths) {
      try {
        await unlink(filePath);
        logger.debug(`Token deleted for ${serverKey}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }

  async listKeys(): Promise<string[]> {
    let files: string[];
    try {
      files = await readdir(this.storageDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      logger.error('Failed to list OAuth token storage:', error);
      throw error;
    }

    try {
      const keys = new Set<string>();
      let key: Buffer | null = null;
      for (const file of files) {
        if (!file.endsWith('.token.enc')) continue;
        const base = file.slice(0, -'.token.enc'.length);
        if (!base.startsWith('v2_')) {
          // 旧版文件无法反推原始 serverKey，保持历史行为返回清洗后的文件名
          keys.add(base);
          continue;
        }
        if (key === null) {
          // 密钥缺失/派生失败属系统级错误，必须在单文件容错范围外抛出
          try {
            key = await this.getEncryptionKey();
          } catch (error) {
            if (isEncryptionKeyConfigError(error)) {
              warnOAuthKeyMissingOnce();
              return [];
            }
            throw error;
          }
        }
        try {
          const { serverKey } = await this.readTokenFile(
            join(this.storageDir, file),
            key
          );
          if (!serverKey) {
            logger.error(`跳过缺少 serverKey 元数据的 OAuth 令牌文件: ${file}`);
            continue;
          }
          keys.add(serverKey);
        } catch (error) {
          logger.error(`跳过无法读取的 OAuth 令牌文件 ${file}:`, error);
          continue;
        }
      }
      return Array.from(keys);
    } catch (error) {
      logger.error('Failed to list OAuth token storage:', error);
      throw error;
    }
  }

  async deleteAllTokens(): Promise<void> {
    let files: string[];
    try {
      files = await readdir(this.storageDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    let deleted = 0;
    for (const file of files) {
      if (!file.endsWith('.token.enc')) continue;
      try {
        await unlink(join(this.storageDir, file));
        deleted += 1;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    logger.info(`All tokens deleted (${deleted} files)`);
  }

  // ─── 加密层 ──────────────────────────────────────────

  /** PBKDF2 密钥派生（100,000 迭代） */
  private async getEncryptionKey(): Promise<Buffer> {
    const envKey = getRuntimeConfig<string>('oauth.encryptionKey');
    if (envKey && envKey.length >= 32) {
      oauthKeyMissingWarned = false;
    }
    if (!envKey) {
      throw new AppError(
        'OAUTH_ENCRYPTION_KEY 环境变量未配置，OAuth Token 加密存储无法安全初始化',
        ErrorCategory.EXECUTION,
        ErrorSeverity.CRITICAL,
        'OAUTH_ENCRYPTION_KEY_MISSING'
      );
    }
    if (envKey.length < 32) {
      throw new AppError(
        'OAUTH_ENCRYPTION_KEY 长度不足 32 字符',
        ErrorCategory.EXECUTION,
        ErrorSeverity.CRITICAL,
        'OAUTH_ENCRYPTION_KEY_TOO_SHORT'
      );
    }

    const { pbkdf2 } = await import('crypto');
    return new Promise((resolve, reject) => {
      pbkdf2(
        envKey,
        TOKEN_PBKDF2_SALT,
        ITERATIONS,
        KEY_LENGTH,
        'sha256',
        (err, key) => {
          if (err) reject(err);
          else resolve(key);
        }
      );
    });
  }

  /** AES-256-GCM 加密 */
  private encrypt(plaintext: string, key: Buffer): Buffer {
    const iv = randomBytes(IV_LENGTH);
    const cipher = createCipheriv(ALGORITHM, key, iv);
    const encrypted = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();
    return Buffer.concat([iv, authTag, encrypted]);
  }

  /** AES-256-GCM 解密 */
  private decrypt(data: Buffer, key: Buffer): string {
    const iv = data.subarray(0, IV_LENGTH);
    const authTag = data.subarray(IV_LENGTH, IV_LENGTH + AUTH_TAG_LENGTH);
    const ciphertext = data.subarray(IV_LENGTH + AUTH_TAG_LENGTH);
    const decipher = createDecipheriv(ALGORITHM, key, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);
    return decrypted.toString('utf8');
  }
}

/**
 * 创建 OAuth 存储服务实例（唯一工厂）
 */
export function createOAuthStorage(storagePath?: string): OAuthStorage {
  return new OAuthStorageImpl(storagePath);
}
