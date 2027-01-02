// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
/**
 * OAuth Provider 配置持久化存储（M3，方向① 运维入口）
 *
 * provider 配置（clientId/clientSecret/redirectUri/scopes/enabled）持久化到
 * ~/.pyapp/oauth/providers.json；clientSecret 使用 AES-256-GCM + PBKDF2(100k)
 * 加密（与 OAuthStorage token 加密同一方案），文件 0o600。
 * env provider（OAUTH_GITHUB_CLIENT_ID 等）为只读来源，与本地配置合并展示。
 */

import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  pbkdf2Sync,
} from 'crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { join, dirname } from 'path';
import { resolvePyappHome } from '@openliri/infra/environment';
import { getRuntimeConfig, configManager } from '@openliri/infra/config';
import { getLogger } from '@openliri/infra/monitoring';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
// AES-256-GCM 参数统一到真源 `utils/OAuthCrypto.ts`（硬编码治理「同名常量」B2b）——
// 以**别名导入**保留原有局部名 ⇒ 加解密实现**逐字不动**（用法零改动，降低安全代码 review 风险）。
import {
  OAUTH_CIPHER_ALGORITHM as ALGORITHM,
  OAUTH_CIPHER_IV_LENGTH as IV_LENGTH,
  OAUTH_CIPHER_AUTH_TAG_LENGTH as AUTH_TAG_LENGTH,
  OAUTH_CIPHER_KEY_LENGTH as KEY_LENGTH,
  OAUTH_PBKDF2_ITERATIONS as ITERATIONS,
} from './utils/OAuthCrypto.js';

const logger = getLogger('oauth:providerStore');

/**
 * PBKDF2 盐（**本 store 专用**）。
 * 硬编码治理「同名常量」B2b：与 `services/OAuthStorage.ts` 的盐**值不同**（不同事实）
 * ⇒ 原同名 `PBKDF2_SALT` 具误导性，改名消歧（**值不变** ⇒ 存量密文照常解密）。
 */
const PROVIDER_PBKDF2_SALT = Buffer.from('pyapp-oauth-provider-salt-v1');

/** Provider 配置（对外展示形态，clientSecret 为明文仅内部解密后使用） */
export interface OAuthProviderInfo {
  id: string;
  name: string;
  clientId: string;
  hasClientSecret: boolean;
  redirectUri?: string;
  scopes?: string[];
  enabled: boolean;
  /** 来源：env = 环境变量（只读），configured = 本地持久化（可写） */
  source: 'env' | 'configured';
  updatedAt?: number;
}

/** 运行时解析结果（仅服务端内部使用，含解密后的 clientSecret，勿直接返回 HTTP） */
export interface OAuthProviderRuntimeInfo {
  id: string;
  name: string;
  clientId: string;
  clientSecret?: string;
  redirectUri?: string;
  scopes?: string[];
  enabled: boolean;
  source: 'env' | 'configured';
}

/** 落盘形态（clientSecret 加密为 iv+authTag+ciphertext 的 base64） */
interface StoredProvider {
  id: string;
  name: string;
  clientId: string;
  clientSecretEnc: string;
  redirectUri?: string;
  scopes?: string[];
  enabled: boolean;
  updatedAt: number;
}

/** env provider 定义（与 cli/authHandler.ts 一致） */
const ENV_PROVIDERS: Array<{
  id: string;
  name: string;
  envId: string;
  envSecret: string;
  envRedirect: string;
  scopes: string[];
}> = [
  {
    id: 'github',
    name: 'GitHub',
    envId: 'OAUTH_GITHUB_CLIENT_ID',
    envSecret: 'OAUTH_GITHUB_CLIENT_SECRET',
    envRedirect: 'OAUTH_GITHUB_REDIRECT_URI',
    scopes: ['user:email', 'repo'],
  },
  {
    id: 'google',
    name: 'Google',
    envId: 'OAUTH_GOOGLE_CLIENT_ID',
    envSecret: 'OAUTH_GOOGLE_CLIENT_SECRET',
    envRedirect: 'OAUTH_GOOGLE_REDIRECT_URI',
    scopes: ['openid', 'email', 'profile'],
  },
];

function isValidStoredProvider(value: unknown): value is StoredProvider {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  const id = record['id'];
  const name = record['name'];
  const clientId = record['clientId'];
  const clientSecretEnc = record['clientSecretEnc'];
  const enabled = record['enabled'];
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    typeof name !== 'string' ||
    typeof clientId !== 'string' ||
    clientId.length === 0 ||
    typeof clientSecretEnc !== 'string' ||
    typeof enabled !== 'boolean'
  ) {
    return false;
  }
  if (
    record['redirectUri'] !== undefined &&
    typeof record['redirectUri'] !== 'string'
  ) {
    return false;
  }
  if (record['scopes'] !== undefined) {
    const scopes = record['scopes'];
    if (
      !Array.isArray(scopes) ||
      !scopes.every((scope) => typeof scope === 'string')
    ) {
      return false;
    }
  }
  if (
    record['updatedAt'] !== undefined &&
    (typeof record['updatedAt'] !== 'number' ||
      !Number.isFinite(record['updatedAt']))
  ) {
    return false;
  }
  return true;
}

/**
 * OAuth Provider 配置存储
 */
export class OAuthProviderStore {
  private readonly filePath: string;

  constructor(filePath?: string) {
    this.filePath =
      filePath ?? join(resolvePyappHome(), 'oauth', 'providers.json');
  }

  // ─── 加密层（与 OAuthStorage token 加密同一方案）──────────────

  private getEncryptionKey(): Buffer {
    const envKey = getRuntimeConfig<string>('oauth.encryptionKey');
    if (!envKey) {
      throw new AppError(
        'OAUTH_ENCRYPTION_KEY 环境变量未配置，OAuth Provider clientSecret 加密存储无法初始化',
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
    return pbkdf2Sync(
      envKey,
      PROVIDER_PBKDF2_SALT,
      ITERATIONS,
      KEY_LENGTH,
      'sha256'
    );
  }

  private encryptSecret(plaintext: string): string {
    const key = this.getEncryptionKey();
    const iv = randomBytes(IV_LENGTH);
    const cipher = createCipheriv(ALGORITHM, key, iv);
    const encrypted = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();
    return Buffer.concat([iv, authTag, encrypted]).toString('base64');
  }

  private decryptSecret(encoded: string): string {
    const key = this.getEncryptionKey();
    const data = Buffer.from(encoded, 'base64');
    const iv = data.subarray(0, IV_LENGTH);
    const authTag = data.subarray(IV_LENGTH, IV_LENGTH + AUTH_TAG_LENGTH);
    const ciphertext = data.subarray(IV_LENGTH + AUTH_TAG_LENGTH);
    const decipher = createDecipheriv(ALGORITHM, key, iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString('utf8');
  }

  // ─── 读写 ───────────────────────────────────────────────────

  private readStored(): StoredProvider[] {
    if (!existsSync(this.filePath)) return [];
    const raw = readFileSync(this.filePath, 'utf8');
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch (error) {
      // CS03：损坏配置不得静默当作空数组（否则下次写入会覆盖丢失全部 provider）
      throw new AppError(
        `OAuth provider 配置文件损坏: ${error instanceof Error ? error.message : String(error)}`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'OAUTH_PROVIDER_STORE_CORRUPT'
      );
    }
    if (!Array.isArray(data)) {
      throw new AppError(
        'OAuth provider 配置文件格式非法：期望数组',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'OAUTH_PROVIDER_STORE_CORRUPT'
      );
    }
    if (!data.every(isValidStoredProvider)) {
      throw new AppError(
        'OAuth provider 配置文件存在非法记录',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'OAUTH_PROVIDER_STORE_CORRUPT'
      );
    }
    // #2160：拒绝重复 provider id，所有读取入口统一 fail-closed
    const seenIds = new Set<string>();
    const duplicateIds = new Set<string>();
    for (const p of data) {
      if (seenIds.has(p.id)) duplicateIds.add(p.id);
      seenIds.add(p.id);
    }
    if (duplicateIds.size > 0) {
      throw new AppError(
        `OAuth provider 配置文件存在重复 provider id: ${[...duplicateIds].join(', ')}`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'OAUTH_PROVIDER_STORE_CORRUPT'
      );
    }
    return data;
  }

  private writeStored(providers: StoredProvider[]): void {
    const dir = dirname(this.filePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      writeFileSync(tmpPath, JSON.stringify(providers, null, 2), {
        mode: 0o600,
      });
      renameSync(tmpPath, this.filePath);
    } catch (error) {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch {
        // @ignore-catch — 清理失败不覆盖原始错误
      }
      throw error;
    }
  }

  /** 该 provider id 是否由环境变量托管（任一相关 env 配置即只读） */
  private isEnvManagedProvider(id: string): boolean {
    const def = ENV_PROVIDERS.find((provider) => provider.id === id);
    if (!def) return false;
    return Boolean(
      configManager.env(def.envId) ||
      configManager.env(def.envSecret) ||
      configManager.env(def.envRedirect)
    );
  }

  /**
   * 合并 env + 持久化 provider 列表（clientSecret 不返回明文）
   */
  listProviders(): OAuthProviderInfo[] {
    const stored = new Map(this.readStored().map((p) => [p.id, p]));
    const result: OAuthProviderInfo[] = [];

    // env provider（只读，优先展示）
    for (const def of ENV_PROVIDERS) {
      const clientId = configManager.env(def.envId);
      if (clientId) {
        result.push({
          id: def.id,
          name: def.name,
          clientId,
          hasClientSecret: !!configManager.env(def.envSecret),
          redirectUri: configManager.env(def.envRedirect) || undefined,
          scopes: [...def.scopes],
          enabled: true,
          source: 'env',
        });
        stored.delete(def.id);
      }
    }

    // 持久化 provider（可写）
    for (const p of stored.values()) {
      result.push({
        id: p.id,
        name: p.name,
        clientId: p.clientId,
        hasClientSecret: !!p.clientSecretEnc,
        redirectUri: p.redirectUri,
        scopes: p.scopes ? [...p.scopes] : undefined,
        enabled: p.enabled,
        source: 'configured',
        updatedAt: p.updatedAt,
      });
    }

    return result;
  }

  /**
   * 解析运行时 provider 配置（env 优先；否则读取 enabled 的 configured 记录并解密 secret）。
   * env 命中时立即返回，不读取/触碰 providers.json。
   */
  resolveProvider(id: string): OAuthProviderRuntimeInfo | null {
    const def = ENV_PROVIDERS.find((provider) => provider.id === id);
    if (def) {
      const clientId = configManager.env(def.envId);
      if (clientId) {
        const clientSecret = configManager.env(def.envSecret) || undefined;
        const redirectUri = configManager.env(def.envRedirect) || undefined;
        return {
          id,
          name: def.name,
          clientId,
          ...(clientSecret ? { clientSecret } : {}),
          ...(redirectUri ? { redirectUri } : {}),
          scopes: [...def.scopes],
          enabled: true,
          source: 'env',
        };
      }
    }

    const stored = this.readStored().find((p) => p.id === id);
    if (!stored || !stored.enabled || !stored.clientId) return null;
    const clientSecret = stored.clientSecretEnc
      ? this.decryptSecret(stored.clientSecretEnc)
      : undefined;
    return {
      id: stored.id,
      name: stored.name,
      clientId: stored.clientId,
      ...(clientSecret !== undefined ? { clientSecret } : {}),
      ...(stored.redirectUri ? { redirectUri: stored.redirectUri } : {}),
      ...(stored.scopes ? { scopes: [...stored.scopes] } : {}),
      enabled: stored.enabled,
      source: 'configured',
    };
  }

  /**
   * 更新持久化 provider（clientSecret 加密落盘，0o600）
   * @param id provider id
   * @param patch { clientId?, clientSecret?, redirectUri?, scopes?, enabled? }
   */
  updateProvider(
    id: string,
    patch: {
      clientId?: string;
      clientSecret?: string;
      redirectUri?: string;
      scopes?: string[];
      enabled?: boolean;
    }
  ): OAuthProviderInfo {
    if (
      typeof id !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)
    ) {
      throw new AppError(
        'provider id 非法：需为 1-64 位 [A-Za-z0-9._-]，首字符为字母或数字',
        ErrorCategory.VALIDATION,
        ErrorSeverity.HIGH,
        'OAUTH_PROVIDER_UPDATE_INVALID'
      );
    }
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new AppError(
        'provider 更新内容必填',
        ErrorCategory.VALIDATION,
        ErrorSeverity.HIGH,
        'OAUTH_PROVIDER_UPDATE_INVALID'
      );
    }
    if (this.isEnvManagedProvider(id)) {
      throw new AppError(
        `provider ${id} 由环境变量管理，配置为只读`,
        ErrorCategory.PERMISSION,
        ErrorSeverity.HIGH,
        'OAUTH_PROVIDER_ENV_READONLY'
      );
    }
    if (
      patch.clientId !== undefined &&
      (typeof patch.clientId !== 'string' || patch.clientId.trim() === '')
    ) {
      throw new AppError(
        'clientId 必须是非空字符串',
        ErrorCategory.VALIDATION,
        ErrorSeverity.HIGH,
        'OAUTH_PROVIDER_UPDATE_INVALID'
      );
    }
    if (
      patch.clientSecret !== undefined &&
      typeof patch.clientSecret !== 'string'
    ) {
      throw new AppError(
        'clientSecret 必须是字符串',
        ErrorCategory.VALIDATION,
        ErrorSeverity.HIGH,
        'OAUTH_PROVIDER_UPDATE_INVALID'
      );
    }
    if (
      patch.redirectUri !== undefined &&
      typeof patch.redirectUri !== 'string'
    ) {
      throw new AppError(
        'redirectUri 必须是字符串',
        ErrorCategory.VALIDATION,
        ErrorSeverity.HIGH,
        'OAUTH_PROVIDER_UPDATE_INVALID'
      );
    }
    if (
      patch.scopes !== undefined &&
      (!Array.isArray(patch.scopes) ||
        patch.scopes.some((scope) => typeof scope !== 'string'))
    ) {
      throw new AppError(
        'scopes 必须是字符串数组',
        ErrorCategory.VALIDATION,
        ErrorSeverity.HIGH,
        'OAUTH_PROVIDER_UPDATE_INVALID'
      );
    }
    if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') {
      throw new AppError(
        'enabled 必须是布尔值',
        ErrorCategory.VALIDATION,
        ErrorSeverity.HIGH,
        'OAUTH_PROVIDER_UPDATE_INVALID'
      );
    }

    const stored = this.readStored();
    const existing = stored.find((p) => p.id === id);
    const clientId =
      patch.clientId !== undefined
        ? patch.clientId.trim()
        : (existing?.clientId ?? '');
    if (!clientId) {
      throw new AppError(
        '新建或更新 provider 需要非空 clientId',
        ErrorCategory.VALIDATION,
        ErrorSeverity.HIGH,
        'OAUTH_PROVIDER_UPDATE_INVALID'
      );
    }
    const next: StoredProvider = {
      id,
      name: existing?.name ?? id,
      clientId,
      clientSecretEnc:
        patch.clientSecret !== undefined
          ? patch.clientSecret === ''
            ? ''
            : this.encryptSecret(patch.clientSecret)
          : (existing?.clientSecretEnc ?? ''),
      redirectUri: patch.redirectUri ?? existing?.redirectUri,
      scopes: patch.scopes ?? existing?.scopes,
      enabled: patch.enabled ?? existing?.enabled ?? true,
      updatedAt: Date.now(),
    };

    const idx = stored.findIndex((p) => p.id === id);
    if (idx !== -1) stored[idx] = next;
    else stored.push(next);
    this.writeStored(stored);
    logger.info('oauth:providerUpdated', { id });

    return {
      id,
      name: next.name,
      clientId: next.clientId,
      hasClientSecret: !!next.clientSecretEnc,
      redirectUri: next.redirectUri,
      scopes: next.scopes ? [...next.scopes] : undefined,
      enabled: next.enabled,
      source: 'configured',
      updatedAt: next.updatedAt,
    };
  }
}

/**
 * 创建 OAuth Provider 配置存储实例（唯一工厂）
 */
export function createOAuthProviderStore(
  filePath?: string
): OAuthProviderStore {
  return new OAuthProviderStore(filePath);
}
