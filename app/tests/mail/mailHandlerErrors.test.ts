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
