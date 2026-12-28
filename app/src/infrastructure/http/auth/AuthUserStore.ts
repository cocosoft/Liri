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
 * AuthUserStore — auth 用户持久化存储（演进项：真实用户体系基础）
 *
 * 将 auth-handlers 的内存 users Map 落盘到 {data}/auth/users.json，
 * 密码以 sha256(salt:password) 哈希存储（不落明文）。
 * tokens 保持内存（会话令牌重启失效属合理安全语义，需重新登录）。
 */

import {
  createHash,
  randomBytes,
  scrypt,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { resolveDataSubDir } from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';

const logger = getLogger('http:authUserStore');

/** auth 用户角色 */
export type AuthUserRole = 'admin' | 'user';

/** 持久化用户记录（密码为哈希，不存明文） */
export interface StoredAuthUser {
  username: string;
  passwordHash: string;
  salt: string;
  /** 口令哈希算法；缺省（存量 users.json）⇒ 旧 sha256(salt:password) */
  passwordAlgorithm?: 'scrypt' | 'sha256';
  role: AuthUserRole;
  createdAt: number;
  /**
   * 所属租户（多租户 P3：**账号属性**，非请求声明）。
   *
   * 缺省（= 老用户的 users.json 无此字段）⇒ 空，登录后按 `'local'` 解析 —— 桌面端
   * 与改造前逐字等价；请求头/登录 body 都**不能**切换租户。
   */
  tenantId?: string;
}

const SCRYPT_KEY_LENGTH = 64;
const SCRYPT_SALT_BYTES = 16;

/** 旧算法：仅用于验证存量 users.json 记录（成功后升级为 scrypt） */
function hashPasswordLegacy(password: string, salt: string): string {
  return createHash('sha256').update(`${salt}:${password}`).digest('hex');
}

/** 新算法：scrypt 慢哈希（64 字节派生密钥） */
function hashPasswordScrypt(password: string, salt: string): string {
  return scryptSync(password, salt, SCRYPT_KEY_LENGTH, {
    N: 16384,
    r: 8,
    p: 1,
  }).toString('hex');
}

/** 异步 scrypt（登录路径不阻塞事件循环，参数与同步版本一致） */
function hashPasswordScryptAsync(
  password: string,
  salt: string
): Promise<string> {
  return new Promise((resolve, reject) => {
    scrypt(
      password,
      salt,
      SCRYPT_KEY_LENGTH,
      { N: 16384, r: 8, p: 1 },
      (err, derivedKey) => {
        if (err) reject(err);
        else resolve(derivedKey.toString('hex'));
      }
    );
  });
}

/** 缺失用户校验用固定 salt/摘要，确保与存在用户同量级慢哈希（防时序枚举） */
const DUMMY_PASSWORD_SALT = '00000000000000000000000000000000';
let dummyPasswordHash: string | null = null;
let dummyPasswordHashPromise: Promise<string> | null = null;

function getDummyPasswordHash(): string {
  if (dummyPasswordHash === null) {
    dummyPasswordHash = hashPasswordScrypt(
      'liri-dummy-password',
      DUMMY_PASSWORD_SALT
    );
  }
  return dummyPasswordHash;
}

function getDummyPasswordHashAsync(): Promise<string> {
  if (dummyPasswordHashPromise === null) {
    dummyPasswordHashPromise = hashPasswordScryptAsync(
      'liri-dummy-password',
      DUMMY_PASSWORD_SALT
    ).catch((error) => {
      dummyPasswordHashPromise = null;
      throw error;
    });
  }
  return dummyPasswordHashPromise;
}

/** 校验 users.json 中的单条用户记录结构（非空用户名/哈希/salt、合法角色与时间） */
function isValidStoredAuthUser(value: unknown): value is StoredAuthUser {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record['username'] !== 'string' ||
    record['username'].length === 0 ||
    typeof record['passwordHash'] !== 'string' ||
    record['passwordHash'].length === 0 ||
    typeof record['salt'] !== 'string' ||
    record['salt'].length === 0
  ) {
    return false;
  }
  if (record['role'] !== 'admin' && record['role'] !== 'user') return false;
  if (
    typeof record['createdAt'] !== 'number' ||
    !Number.isFinite(record['createdAt'])
  ) {
    return false;
  }
  const algorithm = record['passwordAlgorithm'];
  if (
    algorithm !== undefined &&
    algorithm !== 'scrypt' &&
    algorithm !== 'sha256'
  ) {
    return false;
  }
  if (
    record['tenantId'] !== undefined &&
    typeof record['tenantId'] !== 'string'
  ) {
    return false;
  }
  return true;
}

/** 恒定时间比较两个十六进制摘要（长度不等直接 false，不抛异常） */
function hashesEqual(actualHex: string, expectedHex: string): boolean {
  const actual = Buffer.from(actualHex, 'hex');
  const expected = Buffer.from(expectedHex, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** auth 用户存储：加载/保存 users.json */
export class AuthUserStore {
  private readonly filePath: string;
  private users = new Map<string, StoredAuthUser>();
  /** users.json 读取/解析失败；置位后禁止任何写入覆盖（需人工修复或移除损坏文件） */
  private loadFailed = false;

  constructor(filePath?: string) {
    this.filePath = filePath ?? join(resolveDataSubDir('auth'), 'users.json');
    this.load();
    this.seedAdminFromEnv();
  }

  /** 从磁盘加载用户（文件不存在视为无用户）；每次重载重新评估健康状态并清空旧的用户视图 */
  load(): void {
    this.loadFailed = false;
    this.users = new Map();
    try {
      if (!existsSync(this.filePath)) return;
      const data = JSON.parse(readFileSync(this.filePath, 'utf8')) as
        | StoredAuthUser[]
        | null;
      if (!Array.isArray(data)) {
        this.loadFailed = true;
        void handleError(new Error('users.json 格式非法：期望数组'), {
          module: 'http:auth',
          action: 'load_users',
        });
        return;
      }
      if (!data.every(isValidStoredAuthUser)) {
        this.loadFailed = true;
        void handleError(new Error('users.json 存在非法用户记录'), {
          module: 'http:auth',
          action: 'load_users',
        });
        return;
      }
      const seenUsernames = new Set<string>();
      for (const user of data) {
        if (seenUsernames.has(user.username)) {
          this.loadFailed = true;
          void handleError(new Error('users.json 存在重复用户名记录'), {
            module: 'http:auth',
            action: 'load_users',
          });
          return;
        }
        seenUsernames.add(user.username);
      }
      this.users = new Map(data.map((u) => [u.username, u]));
      logger.info('auth:usersLoaded', { count: this.users.size });
    } catch (error) {
      this.loadFailed = true;
      void handleError(error, {
        module: 'http:auth',
        action: 'load_users',
      });
    }
  }

  /** 写入前检查：损坏文件不可被覆盖 */
  private assertWritable(): void {
    if (!this.loadFailed) return;
    throw new AppError(
      'users.json 已损坏，拒绝覆盖；请备份并修复或移除损坏文件后重启',
      ErrorCategory.EXECUTION,
      ErrorSeverity.HIGH,
      'AUTH_USER_STORE_CORRUPT'
    );
  }

  /**
   * 首次启动播种 admin（仅当 LIRI_ADMIN_PASSWORD 环境变量设置且尚无任何用户时）。
   * 不设置环境变量则不播种——不引入默认口令安全风险；损坏文件时不播种也不覆盖。
   */
  private seedAdminFromEnv(): void {
    const password = process.env['LIRI_ADMIN_PASSWORD'];
    if (this.loadFailed || !password || this.users.size > 0) return;
    this.addUser('admin', password, 'admin');
    logger.info('auth:adminSeeded', { username: 'admin' });
  }

  /** 原子保存用户到磁盘（唯一临时文件 + rename，0600） */
  save(): void {
    this.assertWritable();
    const dir = dirname(this.filePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    const tmpPath = `${this.filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      writeFileSync(
        tmpPath,
        JSON.stringify([...this.users.values()], null, 2),
        {
          mode: 0o600,
        }
      );
      renameSync(tmpPath, this.filePath);
    } catch (error) {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch {
        // @ignore-catch — 清理失败不覆盖原始错误
      }
      void handleError(error, {
        module: 'http:auth',
        action: 'save_users',
      });
      throw error;
    }
  }

  hasUser(username: string): boolean {
    return this.users.has(username);
  }

  /** 异步创建用户（建号接口使用，避免同步 scrypt 阻塞事件循环；重复用户不覆盖） */
  async addUserAsync(
    username: string,
    password: string,
    role: AuthUserRole = 'user',
    tenantId?: string
  ): Promise<void> {
    this.assertWritable();
    const salt = randomBytes(SCRYPT_SALT_BYTES).toString('hex');
    const passwordHash = await hashPasswordScryptAsync(password, salt);
    this.assertWritable();
    if (this.users.has(username)) {
      throw new AppError(
        'Username already exists',
        ErrorCategory.EXECUTION,
        ErrorSeverity.MEDIUM,
        'AUTH_USER_EXISTS'
      );
    }
    this.users.set(username, {
      username,
      passwordHash,
      passwordAlgorithm: 'scrypt',
      salt,
      role,
      createdAt: Date.now(),
      ...(tenantId ? { tenantId } : {}),
    });
    try {
      this.save();
    } catch (error) {
      this.users.delete(username);
      throw error;
    }
  }

  /** 注册用户（密码哈希落盘，默认 user 角色；`tenantId` 缺省 ⇒ 本地租户） */
  addUser(
    username: string,
    password: string,
    role: AuthUserRole = 'user',
    tenantId?: string
  ): void {
    this.assertWritable();
    const salt = randomBytes(SCRYPT_SALT_BYTES).toString('hex');
    const previous = this.users.get(username);
    this.users.set(username, {
      username,
      passwordHash: hashPasswordScrypt(password, salt),
      passwordAlgorithm: 'scrypt',
      salt,
      role,
      createdAt: Date.now(),
      ...(tenantId ? { tenantId } : {}),
    });
    try {
      this.save();
    } catch (error) {
      if (previous === undefined) this.users.delete(username);
      else this.users.set(username, previous);
      throw error;
    }
  }

  /** 获取用户记录拷贝（不存在返回 undefined；修改返回值不影响内部状态） */
  getUser(username: string): StoredAuthUser | undefined {
    const user = this.users.get(username);
    return user ? { ...user } : undefined;
  }

  /**
   * 绑定 / 迁移用户的租户（`tenantId` 省略 ⇒ **解绑**，回到本地租户）
   *
   * @returns 用户不存在 ⇒ `false`（不写盘、不改任何数据）
   */
  setUserTenant(username: string, tenantId?: string): boolean {
    this.assertWritable();
    const user = this.users.get(username);
    if (!user) return false;
    const previousTenant = user.tenantId;
    if (tenantId) {
      user.tenantId = tenantId;
    } else {
      delete user.tenantId;
    }
    try {
      this.save();
    } catch (error) {
      if (previousTenant === undefined) delete user.tenantId;
      else user.tenantId = previousTenant;
      throw error;
    }
    return true;
  }

  /** 该租户下的所有用户名（只读） */
  listUsersByTenant(tenantId: string): string[] {
    const names: string[] = [];
    for (const user of this.users.values()) {
      if (user.tenantId === tenantId) names.push(user.username);
    }
    return names;
  }

  /**
   * 全部**已绑定租户**的身份（只读，按 `tenantId` → `userId` 排序）。
   *
   * 用途：启动期按身份扫描待恢复检查点。存储是 `<data>/tenants/<t>/users/<u>/`（L3
   * DB-per-tenant）分区 ⇒ 只按租户扫**扫不到任何人的库**，必须到"人"这一级。
   * 未绑定租户的用户（本地身份）不在此列 —— 由宿主的本地扫描覆盖。
   */
  listTenantUsers(): Array<{ tenantId: string; userId: string }> {
    const identities: Array<{ tenantId: string; userId: string }> = [];
    for (const user of this.users.values()) {
      if (!user.tenantId) continue;
      identities.push({ tenantId: user.tenantId, userId: user.username });
    }
    return identities.sort(
      (a, b) =>
        a.tenantId.localeCompare(b.tenantId) || a.userId.localeCompare(b.userId)
    );
  }

  /**
   * 把该租户下的**所有账号**解绑回本地租户（只改归属，不删账号、不改密码）
   *
   * 用途：删除租户后清理"指向已删租户"的悬空绑定。写盘**一次**（不逐个 `save`）。
   *
   * @returns 被解绑的用户名（空数组 ⇒ 未写盘）
   */
  unbindAllFromTenant(tenantId: string): string[] {
    this.assertWritable();
    const unbound: string[] = [];
    const previousTenants = new Map<string, string | undefined>();
    for (const user of this.users.values()) {
      if (user.tenantId !== tenantId) continue;
      previousTenants.set(user.username, user.tenantId);
      delete user.tenantId;
      unbound.push(user.username);
    }
    if (unbound.length > 0) {
      try {
        this.save();
      } catch (error) {
        for (const [username, previousTenant] of previousTenants) {
          const user = this.users.get(username);
          if (!user) continue;
          if (previousTenant === undefined) delete user.tenantId;
          else user.tenantId = previousTenant;
        }
        throw error;
      }
    }
    return unbound;
  }

  /** 异步校验用户密码（登录路径使用，避免同步 scrypt 阻塞事件循环） */
  async verifyAsync(username: string, password: string): Promise<boolean> {
    if (this.loadFailed) return false;
    const user = this.users.get(username);
    if (!user) {
      void hashesEqual(
        await hashPasswordScryptAsync(password, DUMMY_PASSWORD_SALT),
        await getDummyPasswordHashAsync()
      );
      return false;
    }

    if (user.passwordAlgorithm === 'scrypt') {
      return hashesEqual(
        await hashPasswordScryptAsync(password, user.salt),
        user.passwordHash
      );
    }

    const legacyOk = hashesEqual(
      hashPasswordLegacy(password, user.salt),
      user.passwordHash
    );
    if (!legacyOk) return false;

    const newSalt = randomBytes(SCRYPT_SALT_BYTES).toString('hex');
    const newHash = await hashPasswordScryptAsync(password, newSalt);
    user.salt = newSalt;
    user.passwordHash = newHash;
    user.passwordAlgorithm = 'scrypt';
    try {
      this.save();
      logger.info('auth:passwordHashUpgraded', { username });
    } catch (error) {
      logger.warn('auth:passwordHashUpgradePersistFailed', {
        username,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return true;
  }

  /** 校验用户密码（不存在/损坏存储返回 false）；存量 sha256 记录验证成功后自动升级为 scrypt */
  verify(username: string, password: string): boolean {
    if (this.loadFailed) return false;
    const user = this.users.get(username);
    if (!user) {
      void hashesEqual(
        hashPasswordScrypt(password, DUMMY_PASSWORD_SALT),
        getDummyPasswordHash()
      );
      return false;
    }

    if (user.passwordAlgorithm === 'scrypt') {
      return hashesEqual(
        hashPasswordScrypt(password, user.salt),
        user.passwordHash
      );
    }

    const legacyOk = hashesEqual(
      hashPasswordLegacy(password, user.salt),
      user.passwordHash
    );
    if (!legacyOk) return false;

    const newSalt = randomBytes(SCRYPT_SALT_BYTES).toString('hex');
    user.salt = newSalt;
    user.passwordHash = hashPasswordScrypt(password, newSalt);
    user.passwordAlgorithm = 'scrypt';
    try {
      this.save();
      logger.info('auth:passwordHashUpgraded', { username });
    } catch (error) {
      // 升级是安全增强，落盘失败不阻断本次正确口令登录；下次成功写盘再持久化
      logger.warn('auth:passwordHashUpgradePersistFailed', {
        username,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return true;
  }

  get size(): number {
    return this.users.size;
  }
}
