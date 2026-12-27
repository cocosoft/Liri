/**
 * 邮箱状态缓存一致性：
 * - EmailConfigService.load() 在配置文件删除/损坏后清空旧账户缓存；
 * - /v1/mail/status 的 accountCount 反映运行期保存/删除配置后的最新磁盘状态。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EmailConfigService } from '@openliri/office/email/EmailConfigService';
import { EmailTool } from '@openliri/office/email/EmailTool';
import { handleMailStatus } from '../../src/modules/doc/api/officeHandlers';
import { MailModule } from '../../src/modules/mail/MailModule';

let home: string;
let prevHome: string | undefined;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'office-mail-fresh-'));
  prevHome = process.env.LIRI_HOME;
  process.env.LIRI_HOME = home;
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.LIRI_HOME;
  else process.env.LIRI_HOME = prevHome;
  fs.rmSync(home, { recursive: true, force: true });
});

function configPath(): string {
  return path.join(home, 'office', 'config', 'email.json');
}

function sampleAccount() {
  return {
    id: 'a1',
    provider: 'gmail' as const,
    authMethod: 'password' as const,
    user: 'a@x.com',
    pass: 'plain-password',
  };
}

interface CapturedResponse {
  statusCode: number;
  body: string;
}

function createRes(): { res: unknown; captured: CapturedResponse } {
  const captured: CapturedResponse = { statusCode: 0, body: '' };
  const res = {
    writeHead(code: number) {
      captured.statusCode = code;
    },
    end(chunk?: string) {
      captured.body = chunk ?? '';
    },
  };
  return { res, captured };
}

async function fetchMailStatusAccountCount(): Promise<number> {
  const { res, captured } = createRes();
  await handleMailStatus(
    { url: '/v1/mail/status', headers: {} } as never,
    res as never
  );
  expect(captured.statusCode).toBe(200);
  const parsed = JSON.parse(captured.body) as {
    data: { status: string; accountCount: number };
  };
  return parsed.data.accountCount;
}

describe('邮箱配置缓存一致性', () => {
  it('EmailConfigService.load：文件删除后清空内存账户缓存', async () => {
    const svc = new EmailConfigService();
    await svc.save({ accounts: [sampleAccount()] });
    await svc.load();
    expect(svc.getAccounts()).toHaveLength(1);

    fs.unlinkSync(configPath());
    const loaded = await svc.load();
    expect(loaded.accounts).toEqual([]);
    expect(svc.getAccounts()).toEqual([]);
  });

  it('EmailConfigService.load：配置损坏备份后清空内存账户缓存', async () => {
    const svc = new EmailConfigService();
    await svc.save({ accounts: [sampleAccount()] });
    await svc.load();
    expect(svc.getAccounts()).toHaveLength(1);

    fs.writeFileSync(configPath(), '{broken-json', 'utf-8');
    const loaded = await svc.load();
    expect(loaded.accounts).toEqual([]);
    expect(svc.getAccounts()).toEqual([]);
  });

  it('GET /v1/mail/status：运行期保存/删除配置后 accountCount 实时变化', async () => {
    const module = MailModule.getInstance();
    const internals = module as unknown as { emailTool: unknown };
    const prevEmailTool = internals.emailTool;
    internals.emailTool = new EmailTool();
    try {
      expect(await fetchMailStatusAccountCount()).toBe(0);

      // 运行期保存配置（写盘）→ status 应立即反映 1 个账户
      await new EmailConfigService().save({
        accounts: [sampleAccount()],
      });
      expect(await fetchMailStatusAccountCount()).toBe(1);

      // 运行期删除配置 → status 应回落到 0
      fs.unlinkSync(configPath());
      expect(await fetchMailStatusAccountCount()).toBe(0);
    } finally {
      internals.emailTool = prevEmailTool;
    }
  });
});
