/**
 * 邮件 handlers 参数校验：非法 uid 返回 400 + 可读错误（不再落到 500）
 */
import { describe, expect, it } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  handleMailDelete,
  handleMailInbox,
  handleMailPatchRead,
  handleMailSent,
} from '../../src/modules/doc/api/officeHandlers';

async function callHandler(
  handler: (req: never, res: never) => Promise<void>,
  url: string
): Promise<{ status: number; body: Record<string, unknown> }> {
  let status = 0;
  let payload = '';
  const res = {
    writeHead(code: number) {
      status = code;
    },
    end(chunk?: string) {
      payload = chunk ?? '';
    },
  };
  const req = {
    url,
    headers: { host: '127.0.0.1' },
  };
  await handler(req as never, res as never);
  return {
    status,
    body: payload ? (JSON.parse(payload) as Record<string, unknown>) : {},
  };
}

describe('邮件 handlers 参数校验', () => {
  it('PATCH 标记已读：非法 uid ⇒ 400 + 可读错误', async () => {
    const out = await callHandler(
      handleMailPatchRead,
      '/v1/mail/not-a-uid/read'
    );
    expect(out.status).toBe(400);
    expect(String(out.body.message)).toContain('无效的邮件 uid');
  });

  it('DELETE 删除邮件：uid<=0 ⇒ 400 + 可读错误', async () => {
    const out = await callHandler(handleMailDelete, '/v1/mail/0');
    expect(out.status).toBe(400);
    expect(String(out.body.message)).toContain('无效的邮件 uid');
  });

  it('已发送列表支持 limit 截断，非法 limit 回退默认正常返回', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'office-mail-handler-'));
    const prevHome = process.env.LIRI_HOME;
    process.env.LIRI_HOME = home;
    try {
      const officeDir = path.join(home, 'office');
      fs.mkdirSync(officeDir, { recursive: true });
      fs.writeFileSync(
        path.join(officeDir, 'sent.json'),
        JSON.stringify([
          {
            messageId: 'm1',
            to: 'a@x.com',
            subject: '第一封',
            sentAt: '2026-01-02T00:00:00.000Z',
          },
          {
            messageId: 'm2',
            to: 'b@x.com',
            subject: '第二封',
            sentAt: '2026-01-01T00:00:00.000Z',
          },
        ]),
        'utf8'
      );

      const limited = await callHandler(
        handleMailSent,
        '/v1/mail/sent?limit=1'
      );
      expect(limited.status).toBe(200);
      const limitedMails = (
        limited.body.data as { mails: Array<{ messageId: string }> }
      ).mails;
      expect(limitedMails).toHaveLength(1);
      expect(limitedMails[0]!.messageId).toBe('m1');

      const fallback = await callHandler(
        handleMailSent,
        '/v1/mail/sent?limit=abc'
      );
      expect(fallback.status).toBe(200);
      const fallbackMails = (
        fallback.body.data as { mails: Array<{ messageId: string }> }
      ).mails;
      expect(fallbackMails).toHaveLength(2);
    } finally {
      if (prevHome === undefined) delete process.env.LIRI_HOME;
      else process.env.LIRI_HOME = prevHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('未配置邮箱账户：收件箱返回 200 空列表（按 MailError.code 判定）', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'office-mail-handler-'));
    const prevHome = process.env.LIRI_HOME;
    process.env.LIRI_HOME = home;
    try {
      const out = await callHandler(handleMailInbox, '/v1/mail/inbox');
      expect(out.status).toBe(200);
      expect(out.body.data).toEqual({ mails: [] });
    } finally {
      if (prevHome === undefined) delete process.env.LIRI_HOME;
      else process.env.LIRI_HOME = prevHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
