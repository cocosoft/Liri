/**
 * 邮箱凭据密钥指纹：save 写入指纹、load 兼容旧配置/密钥变更仅告警、assert 检测不匹配
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EmailConfigService } from '@openliri/office/email/EmailConfigService';
import {
  assertKeyFingerprint,
  decryptPassword,
  encryptPassword,
  getEncryptionKeyFingerprint,
} from '@openliri/office/email/crypto';

let home: string;
let prevHome: string | undefined;
let prevSecret: string | undefined;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'office-mail-fp-'));
  prevHome = process.env.LIRI_HOME;
  prevSecret = process.env.LIRI_SECRET_KEY;
  process.env.LIRI_HOME = home;
  delete process.env.LIRI_SECRET_KEY;
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.LIRI_HOME;
  else process.env.LIRI_HOME = prevHome;
  if (prevSecret === undefined) delete process.env.LIRI_SECRET_KEY;
  else process.env.LIRI_SECRET_KEY = prevSecret;
  fs.rmSync(home, { recursive: true, force: true });
});

function configPath(): string {
  return path.join(home, 'office', 'config', 'email.json');
}

describe('邮箱凭据密钥指纹', () => {
  it('save：为密文密码账户写入当前指纹，load 可重新加载', async () => {
    const svc = new EmailConfigService();
    const pass = encryptPassword('secret');
    const legacyPlain = { id: 'plain', provider: 'custom' as const };
    await svc.save({
      accounts: [
        {
          id: 'a1',
          provider: 'gmail',
          authMethod: 'password',
          user: 'a@x.com',
          pass,
        },
        {
          ...legacyPlain,
          authMethod: 'password',
          user: 'p@x.com',
          pass: 'plain-text-password',
        },
      ],
    });

    const saved = JSON.parse(fs.readFileSync(configPath(), 'utf-8')) as {
      accounts: Array<{ id: string; storedFingerprint?: string }>;
    };
    const expected = getEncryptionKeyFingerprint();
    expect(saved.accounts[0]!.storedFingerprint).toBe(expected);
    expect(saved.accounts[1]!.storedFingerprint).toBeUndefined();

    const reloaded = await new EmailConfigService().load();
    expect(reloaded.accounts[0]!.storedFingerprint).toBe(expected);
    expect(reloaded.accounts[0]!.pass).toBe(pass);
  });

  it('存量无指纹配置可加载；重新保存后补齐指纹', async () => {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(
      configPath(),
      JSON.stringify({
        accounts: [
          {
            id: 'legacy',
            provider: 'custom',
            authMethod: 'password',
            user: 'legacy@x.com',
            pass: encryptPassword('legacy'),
          },
        ],
      })
    );

    const svc = new EmailConfigService();
    const loaded = await svc.load();
    expect(loaded.accounts[0]!.storedFingerprint).toBeUndefined();

    await svc.save(loaded);
    const saved = JSON.parse(fs.readFileSync(configPath(), 'utf-8')) as {
      accounts: Array<{ storedFingerprint?: string }>;
    };
    expect(saved.accounts[0]!.storedFingerprint).toBe(
      getEncryptionKeyFingerprint()
    );
  });

  it('密钥变更：load 仅告警不抛错，assertKeyFingerprint 报可读错误', async () => {
    const svc = new EmailConfigService();
    const pass = encryptPassword('secret');
    const oldFingerprint = getEncryptionKeyFingerprint();
    await svc.save({
      accounts: [
        {
          id: 'a1',
          provider: 'gmail',
          authMethod: 'password',
          user: 'a@x.com',
          pass,
        },
      ],
    });

    process.env.LIRI_SECRET_KEY = 'rotated-secret-key';
    const reloaded = await new EmailConfigService().load();
    expect(reloaded.accounts).toHaveLength(1);
    expect(reloaded.accounts[0]!.storedFingerprint).toBe(oldFingerprint);
    expect(getEncryptionKeyFingerprint()).not.toBe(oldFingerprint);
    expect(() => assertKeyFingerprint(reloaded.accounts[0]!)).toThrow(
      /MAIL_KEY_FINGERPRINT_MISMATCH/
    );
    // 旧密文在新密钥下确实无法解密（证明指纹提前拦截的价值）
    expect(() => decryptPassword(pass)).toThrow();
  });

  it('账号 upsert 保存时不被错误重标指纹', async () => {
    const svc = new EmailConfigService();
    const oldPass = encryptPassword('old');
    await svc.save({
      accounts: [
        {
          id: 'keep',
          provider: 'gmail',
          authMethod: 'password',
          user: 'keep@x.com',
          pass: oldPass,
          storedFingerprint: 'oldfp123',
        },
      ],
    });
    const saved = JSON.parse(fs.readFileSync(configPath(), 'utf-8')) as {
      accounts: Array<{ storedFingerprint?: string }>;
    };
    expect(saved.accounts[0]!.storedFingerprint).toBe('oldfp123');
  });
});
