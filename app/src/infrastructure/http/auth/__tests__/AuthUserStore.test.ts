/**
 * AuthUserStore 单测（M0d admin 播种链路，§4.2d 验收②前置）
 *
 * 覆盖：LIRI_ADMIN_PASSWORD 首次播种 admin（无默认口令、fail-safe）、
 * 已有用户时不覆盖播种、角色持久化与密码校验。
 *
 * 注：曾因 @modules/core/paths 的 TDZ（循环 import）并入 AuthAdminCheck.test.ts；
 * 2026-08-05 已根治 TDZ（paths 直连 monitoring/logs/Logger，plugins 构造惰性化），
 * 恢复为独立文件。
 */

import { describe, expect, it, afterAll } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthUserStore } from '../AuthUserStore';

const tmpDirs: string[] = [];

afterAll(() => {
  for (const dir of tmpDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 忽略清理失败
    }
  }
});

describe('AuthUserStore（admin 播种，M0d）', () => {
  it('LIRI_ADMIN_PASSWORD 设置且无用户时首次播种 admin', () => {
    const prev = process.env.LIRI_ADMIN_PASSWORD;
    process.env.LIRI_ADMIN_PASSWORD = 'TestAdmin123!';
    try {
      const tmpDir = mkdtempSync(join(tmpdir(), 'auth-test-'));
      tmpDirs.push(tmpDir);
      const store = new AuthUserStore(join(tmpDir, 'users.json'));
      const admin = store.getUser('admin');
      expect(admin).toBeDefined();
      expect(admin!.role).toBe('admin');
      expect(store.verify('admin', 'TestAdmin123!')).toBe(true);
      expect(store.verify('admin', 'wrong')).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.LIRI_ADMIN_PASSWORD;
      else process.env.LIRI_ADMIN_PASSWORD = prev;
    }
  });

  it('已有用户时不覆盖播种（无默认口令回退）', () => {
    const prev = process.env.LIRI_ADMIN_PASSWORD;
    delete process.env.LIRI_ADMIN_PASSWORD; // 第一阶段不播种
    try {
      const tmpDir = mkdtempSync(join(tmpdir(), 'auth-test-'));
      tmpDirs.push(tmpDir);
      const filePath = join(tmpDir, 'users.json');
      const store = new AuthUserStore(filePath);
      store.addUser('alice', 'pass1'); // 已存在用户（落盘）
      // 模拟重启：设置 env 后重新实例化 → 已有用户 → 不播种
      process.env.LIRI_ADMIN_PASSWORD = 'ShouldNotSeed';
      const reloaded = new AuthUserStore(filePath);
      expect(reloaded.getUser('admin')).toBeUndefined();
      expect(reloaded.getUser('alice')).toBeDefined();
    } finally {
      if (prev === undefined) delete process.env.LIRI_ADMIN_PASSWORD;
      else process.env.LIRI_ADMIN_PASSWORD = prev;
    }
  });

  it('未设置 LIRI_ADMIN_PASSWORD 时不播种（无默认口令，fail-safe）', () => {
    const prev = process.env.LIRI_ADMIN_PASSWORD;
    delete process.env.LIRI_ADMIN_PASSWORD;
    try {
      const tmpDir = mkdtempSync(join(tmpdir(), 'auth-test-'));
      tmpDirs.push(tmpDir);
      const store = new AuthUserStore(join(tmpDir, 'users.json'));
      expect(store.getUser('admin')).toBeUndefined();
      expect(store.size).toBe(0);
    } finally {
      if (prev !== undefined) process.env.LIRI_ADMIN_PASSWORD = prev;
    }
  });

  it('addUser 默认 user 角色，密码哈希落盘不存明文', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'auth-test-'));
    tmpDirs.push(tmpDir);
    const filePath = join(tmpDir, 'users.json');
    const store = new AuthUserStore(filePath);
    store.addUser('carol', 'secret-pass');
    const carol = store.getUser('carol');
    expect(carol).toBeDefined();
    expect(carol!.role).toBe('user');
    expect(carol!.passwordHash).not.toContain('secret-pass');
  });

  it('addUser 使用 scrypt 版本化哈希（issue #113）', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'auth-test-'));
    tmpDirs.push(tmpDir);
    const filePath = join(tmpDir, 'users.json');
    const store = new AuthUserStore(filePath);
    store.addUser('dave', 'secret-pass');

    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Array<{
      username: string;
      passwordHash: string;
      salt: string;
      passwordAlgorithm?: string;
    }>;
    const dave = raw.find((u) => u.username === 'dave');
    expect(dave?.passwordAlgorithm).toBe('scrypt');
    const legacyHash = createHash('sha256')
      .update(`${dave!.salt}:secret-pass`)
      .digest('hex');
    expect(dave?.passwordHash).not.toBe(legacyHash);
    expect(store.verify('dave', 'secret-pass')).toBe(true);
    expect(store.verify('dave', 'wrong-pass')).toBe(false);
  });

  it('legacy sha256 记录仍可登录，并在成功后自动升级为 scrypt（issue #113）', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'auth-test-'));
    tmpDirs.push(tmpDir);
    const filePath = join(tmpDir, 'users.json');
    const salt = '0011223344556677';
    const legacyHash = createHash('sha256')
      .update(`${salt}:old-pass`)
      .digest('hex');
    writeFileSync(
      filePath,
      JSON.stringify([
        {
          username: 'legacy',
          passwordHash: legacyHash,
          salt,
          role: 'user',
          createdAt: 1,
        },
      ])
    );

    const store = new AuthUserStore(filePath);
    expect(store.verify('legacy', 'old-pass')).toBe(true);
    expect(store.verify('legacy', 'wrong-pass')).toBe(false);

    const reloadedRaw = JSON.parse(readFileSync(filePath, 'utf8')) as Array<{
      username: string;
      passwordHash: string;
      passwordAlgorithm?: string;
    }>;
    const upgraded = reloadedRaw.find((u) => u.username === 'legacy');
    expect(upgraded?.passwordAlgorithm).toBe('scrypt');
    expect(upgraded?.passwordHash).not.toBe(legacyHash);
    const reloaded = new AuthUserStore(filePath);
    expect(reloaded.verify('legacy', 'old-pass')).toBe(true);
  });

  it('损坏后修复文件并重新 load 可恢复读写（issue #204）', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'auth-test-'));
    tmpDirs.push(tmpDir);
    const filePath = join(tmpDir, 'users.json');
    writeFileSync(filePath, '{broken-json');
    const store = new AuthUserStore(filePath);
    expect(() => store.addUser('blocked', 'pw')).toThrow();

    const salt = '0011223344556677';
    const legacyHash = createHash('sha256')
      .update(`${salt}:old-pass`)
      .digest('hex');
    writeFileSync(
      filePath,
      JSON.stringify([
        {
          username: 'recovered',
          passwordHash: legacyHash,
          salt,
          role: 'user',
          createdAt: 1,
        },
      ])
    );
    store.load();

    expect(store.getUser('recovered')).toBeDefined();
    expect(store.verify('recovered', 'old-pass')).toBe(true);
    store.addUser('new-after-reload', 'pw');
    expect(store.getUser('new-after-reload')).toBeDefined();
  });

  it('legacy 口令升级写盘失败仍可完成本次登录（issue #188）', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'auth-test-'));
    tmpDirs.push(tmpDir);
    const filePath = join(tmpDir, 'users.json');
    const salt = '0011223344556677';
    const legacyHash = createHash('sha256')
      .update(`${salt}:old-pass`)
      .digest('hex');
    writeFileSync(
      filePath,
      JSON.stringify([
        {
          username: 'legacy-disk-fail',
          passwordHash: legacyHash,
          salt,
          role: 'user',
          createdAt: 1,
        },
      ])
    );
    const store = new AuthUserStore(filePath);
    (store as unknown as { save: () => void }).save = () => {
      throw new Error('disk full');
    };

    expect(store.verify('legacy-disk-fail', 'old-pass')).toBe(true);
    expect(store.getUser('legacy-disk-fail')?.passwordAlgorithm).toBe('scrypt');
    expect(store.verify('legacy-disk-fail', 'wrong-pass')).toBe(false);
  });

  it('损坏 users.json 不被 admin 播种覆盖，后续写入抛错（issue #125）', () => {
    const prev = process.env.LIRI_ADMIN_PASSWORD;
    process.env.LIRI_ADMIN_PASSWORD = 'TestAdmin123!';
    const tmpDir = mkdtempSync(join(tmpdir(), 'auth-test-'));
    tmpDirs.push(tmpDir);
    const filePath = join(tmpDir, 'users.json');
    const broken = '{broken-json';
    writeFileSync(filePath, broken);
    try {
      const store = new AuthUserStore(filePath);
      expect(store.getUser('admin')).toBeUndefined();
      expect(store.verify('admin', 'TestAdmin123!')).toBe(false);
      expect(readFileSync(filePath, 'utf8')).toBe(broken);
      expect(() => store.addUser('other', 'pw')).toThrow();
      expect(readFileSync(filePath, 'utf8')).toBe(broken);
    } finally {
      if (prev === undefined) delete process.env.LIRI_ADMIN_PASSWORD;
      else process.env.LIRI_ADMIN_PASSWORD = prev;
    }
  });

  it('保存原子替换：无临时文件残留、非 Windows 权限 0600（issue #125）', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'auth-test-'));
    tmpDirs.push(tmpDir);
    const filePath = join(tmpDir, 'users.json');
    const store = new AuthUserStore(filePath);
    store.addUser('atomic-user', 'pw');

    expect(existsSync(filePath)).toBe(true);
    expect(readdirSync(tmpDir).filter((name) => name.endsWith('.tmp'))).toEqual(
      []
    );
    if (process.platform !== 'win32') {
      expect(statSync(filePath).mode & 0o777).toBe(0o600);
    }
    expect(
      (
        JSON.parse(readFileSync(filePath, 'utf8')) as Array<{
          username: string;
        }>
      ).length
    ).toBe(1);
  });

  it('保存失败不再静默吞错（issue #125）', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'auth-test-'));
    tmpDirs.push(tmpDir);
    const blocker = join(tmpDir, 'blocker');
    writeFileSync(blocker, 'not-a-dir');
    const store = new AuthUserStore(join(blocker, 'users.json'));
    expect(() => store.addUser('will-fail', 'pw')).toThrow();
  });

  it('listTenantUsers：只回已绑定租户的身份，按租户→用户排序（启动期按身份恢复用）', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'auth-test-'));
    tmpDirs.push(tmpDir);
    const store = new AuthUserStore(join(tmpDir, 'users.json'));
    store.addUser('bob', 'pw', 'user', 'tenant-b');
    store.addUser('alice', 'pw', 'user', 'tenant-a');
    store.addUser('zoe', 'pw', 'user', 'tenant-a');
    store.addUser('localguy', 'pw'); // 未绑定租户 ⇒ 本地身份，不在此列

    expect(store.listTenantUsers()).toEqual([
      { tenantId: 'tenant-a', userId: 'alice' },
      { tenantId: 'tenant-a', userId: 'zoe' },
      { tenantId: 'tenant-b', userId: 'bob' },
    ]);
    // 解绑后即从清单消失（不会去扫已解绑用户的分区）
    store.setUserTenant('alice');
    expect(store.listTenantUsers()).toEqual([
      { tenantId: 'tenant-a', userId: 'zoe' },
      { tenantId: 'tenant-b', userId: 'bob' },
    ]);
  });

  it('不存在用户校验也执行慢哈希，降低时序用户名枚举（issue #236）', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'auth-test-'));
    tmpDirs.push(tmpDir);
    const store = new AuthUserStore(join(tmpDir, 'users.json'));

    const start = performance.now();
    const result = store.verify('no-such-user', 'wrong-password');
    const elapsed = performance.now() - start;

    expect(result).toBe(false);
    expect(elapsed).toBeGreaterThan(2);
  });

  it('写盘失败时回滚内存用户/租户状态（issue #250）', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'auth-test-'));
    tmpDirs.push(tmpDir);
    const store = new AuthUserStore(join(tmpDir, 'users.json'));
    const originalSave = store.save.bind(store);
    const failingSave = () => {
      throw new Error('disk full');
    };
    const setSave = (save: () => void) => {
      (store as unknown as { save: () => void }).save = save;
    };

    setSave(failingSave);
    expect(() => store.addUser('ghost', 'pw')).toThrow();
    expect(store.hasUser('ghost')).toBe(false);
    expect(store.getUser('ghost')).toBeUndefined();

    setSave(originalSave);
    store.addUser('tenant-user', 'pw', 'user', 'tenant-a');

    setSave(failingSave);
    expect(() => store.setUserTenant('tenant-user', 'tenant-b')).toThrow();
    expect(store.getUser('tenant-user')?.tenantId).toBe('tenant-a');
    expect(() => store.unbindAllFromTenant('tenant-a')).toThrow();
    expect(store.getUser('tenant-user')?.tenantId).toBe('tenant-a');
    expect(store.listUsersByTenant('tenant-a')).toEqual(['tenant-user']);

    setSave(originalSave);
    expect(store.setUserTenant('tenant-user', 'tenant-b')).toBe(true);
    expect(store.getUser('tenant-user')?.tenantId).toBe('tenant-b');
  });

  it('addUserAsync 异步建号、重复拒绝、写失败回滚（issue #308）', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'auth-test-'));
    tmpDirs.push(tmpDir);
    const store = new AuthUserStore(join(tmpDir, 'users.json'));

    await store.addUserAsync('async-created', 'pass-1');
    expect(store.getUser('async-created')).toBeDefined();
    expect(await store.verifyAsync('async-created', 'pass-1')).toBe(true);

    await expect(
      store.addUserAsync('async-created', 'pass-2')
    ).rejects.toThrow();
    expect(await store.verifyAsync('async-created', 'pass-1')).toBe(true);
    expect(await store.verifyAsync('async-created', 'pass-2')).toBe(false);

    const originalSave = store.save.bind(store);
    (store as unknown as { save: () => void }).save = () => {
      throw new Error('disk full');
    };
    await expect(store.addUserAsync('ghost-async', 'pw')).rejects.toThrow();
    expect(store.hasUser('ghost-async')).toBe(false);
    (store as unknown as { save: () => void }).save = originalSave;
  });

  it('verifyAsync 异步校验存在/缺失/legacy 用户且不阻塞事件循环（issue #298）', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'auth-test-'));
    tmpDirs.push(tmpDir);
    const store = new AuthUserStore(join(tmpDir, 'users.json'));
    store.addUser('async-user', 'async-pass');

    expect(await store.verifyAsync('async-user', 'async-pass')).toBe(true);
    expect(await store.verifyAsync('async-user', 'wrong-pass')).toBe(false);
    expect(await store.verifyAsync('no-such-async', 'wrong-pass')).toBe(false);

    let timerFired = false;
    const pending = store.verifyAsync('no-such-async-2', 'wrong-pass');
    setTimeout(() => {
      timerFired = true;
    }, 0);
    expect(await pending).toBe(false);
    expect(timerFired).toBe(true);
  });

  it('异步校验 legacy 记录成功后升级 scrypt（issue #298）', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'auth-test-'));
    tmpDirs.push(tmpDir);
    const filePath = join(tmpDir, 'users.json');
    const salt = '0011223344556677';
    const legacyHash = createHash('sha256')
      .update(`${salt}:old-async-pass`)
      .digest('hex');
    writeFileSync(
      filePath,
      JSON.stringify([
        {
          username: 'legacy-async',
          passwordHash: legacyHash,
          salt,
          role: 'user',
          createdAt: 1,
        },
      ])
    );
    const store = new AuthUserStore(filePath);
    expect(await store.verifyAsync('legacy-async', 'old-async-pass')).toBe(
      true
    );
    expect(store.getUser('legacy-async')?.passwordAlgorithm).toBe('scrypt');
    expect(await store.verifyAsync('legacy-async', 'old-async-pass')).toBe(
      true
    );
  });

  it('损坏存储下 unbindAllFromTenant fail-closed 抛 AUTH_USER_STORE_CORRUPT（issue #879）', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'auth-test-'));
    tmpDirs.push(tmpDir);
    const filePath = join(tmpDir, 'users.json');
    writeFileSync(filePath, '{}');
    const store = new AuthUserStore(filePath);
    let caught: unknown;
    try {
      store.unbindAllFromTenant('acme');
    } catch (error) {
      caught = error;
    }
    expect((caught as { code?: string } | undefined)?.code).toBe(
      'AUTH_USER_STORE_CORRUPT'
    );

    const validStore = new AuthUserStore(join(tmpDir, 'valid-users.json'));
    expect(validStore.unbindAllFromTenant('acme')).toEqual([]);
  });

  it('getUser 返回拷贝，修改返回值不污染内部记录（issue #857）', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'auth-test-'));
    tmpDirs.push(tmpDir);
    const store = new AuthUserStore(join(tmpDir, 'users.json'));
    store.addUser('immut-user', 'pw', 'user');

    const user = store.getUser('immut-user')!;
    user.role = 'admin';
    user.tenantId = 'evil';
    user.passwordHash = 'tampered';

    const again = store.getUser('immut-user')!;
    expect(again.role).toBe('user');
    expect(again.tenantId).toBeUndefined();
    expect(again.passwordHash).not.toBe('tampered');
    expect(store.verify('immut-user', 'pw')).toBe(true);
  });

  it('重复用户名记录 fail-closed，不静默覆盖身份（issue #423）', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'auth-test-'));
    tmpDirs.push(tmpDir);
    const filePath = join(tmpDir, 'users.json');
    const salt = '0011223344556677';
    const legacyHash = createHash('sha256')
      .update(`${salt}:dup-pass`)
      .digest('hex');
    const record = (role: 'admin' | 'user') => ({
      username: 'dup-record',
      passwordHash: legacyHash,
      salt,
      role,
      createdAt: 1,
    });
    writeFileSync(filePath, JSON.stringify([record('admin'), record('user')]));
    const store = new AuthUserStore(filePath);
    expect(store.hasUser('dup-record')).toBe(false);
    expect(store.verify('dup-record', 'dup-pass')).toBe(false);
    expect(() => store.addUser('blocked-by-duplicate', 'pw')).toThrow();

    writeFileSync(filePath, JSON.stringify([record('user')]));
    store.load();
    expect(store.getUser('dup-record')).toBeDefined();
    expect(store.verify('dup-record', 'dup-pass')).toBe(true);
  });

  it('数组内非法用户记录 fail-closed，verify 不抛错（issue #299）', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'auth-test-'));
    tmpDirs.push(tmpDir);
    const filePath = join(tmpDir, 'users.json');
    writeFileSync(filePath, JSON.stringify([{ username: 'bad-record' }]));
    const store = new AuthUserStore(filePath);

    expect(store.hasUser('bad-record')).toBe(false);
    expect(store.verify('bad-record', 'any')).toBe(false);
    expect(() => store.addUser('blocked-by-corrupt', 'pw')).toThrow();

    const salt = '0011223344556677';
    const legacyHash = createHash('sha256')
      .update(`${salt}:fixed-pass`)
      .digest('hex');
    writeFileSync(
      filePath,
      JSON.stringify([
        {
          username: 'fixed-user',
          passwordHash: legacyHash,
          salt,
          role: 'user',
          createdAt: 1,
        },
      ])
    );
    store.load();
    expect(store.getUser('fixed-user')).toBeDefined();
    expect(await store.verifyAsync('fixed-user', 'fixed-pass')).toBe(true);
  });

  it('损坏重载后清空陈旧内存用户，修复后再 load 恢复（issue #264）', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'auth-test-'));
    tmpDirs.push(tmpDir);
    const filePath = join(tmpDir, 'users.json');
    const store = new AuthUserStore(filePath);
    store.addUser('stale', 'pw', 'user', 'tenant-a');

    writeFileSync(filePath, '{broken-json');
    store.load();
    expect(store.hasUser('stale')).toBe(false);
    expect(store.getUser('stale')).toBeUndefined();
    expect(store.listUsersByTenant('tenant-a')).toEqual([]);
    expect(store.listTenantUsers()).toEqual([]);
    expect(store.verify('stale', 'pw')).toBe(false);
    expect(() => store.addUser('blocked', 'pw')).toThrow();

    const salt = '0011223344556677';
    const legacyHash = createHash('sha256')
      .update(`${salt}:old-pass`)
      .digest('hex');
    writeFileSync(
      filePath,
      JSON.stringify([
        {
          username: 'stale',
          passwordHash: legacyHash,
          salt,
          role: 'user',
          tenantId: 'tenant-a',
          createdAt: 1,
        },
      ])
    );
    store.load();
    expect(store.getUser('stale')).toBeDefined();
    expect(store.verify('stale', 'old-pass')).toBe(true);
    expect(store.listUsersByTenant('tenant-a')).toEqual(['stale']);
  });
});
