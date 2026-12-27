/**
 * 邮件 handlers 参数校验：非法 uid 返回 400 + 可读错误（不再落到 500）
 */
import { describe, expect, it } from 'bun:test';
import {
  handleMailDelete,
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
});
