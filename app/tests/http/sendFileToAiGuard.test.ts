import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type http from 'node:http';
import { handleSendFileToAI } from '../../src/infrastructure/http/handlers/file-upload-handlers';
import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function harness(
  filePath: string,
  permission: { allowed: boolean; reason?: string } = { allowed: true }
) {
  let status = 0;
  let payload = '';
  const ctx = {
    readRequestBody: async () => JSON.stringify({ filePath }),
    checkFilePathPermission: async () => permission,
    sendError: () => {
      status = 500;
    },
  } as unknown as HandlerCtx;
  const req = {} as http.IncomingMessage;
  const res = {
    writeHead: (code: number) => {
      status = code;
    },
    end: (body?: string) => {
      payload = body ?? '';
    },
  } as unknown as http.ServerResponse;
  return {
    run: () => handleSendFileToAI(ctx, req, res),
    getStatus: () => status,
    getPayload: () => payload,
  };
}

describe('Phase 40：send-to-ai 接入层保护', () => {
  it('超过 5MB 的文件返回 413，不拼入 AI 消息', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'send-to-ai-big-'));
    dirs.push(dir);
    const file = join(dir, 'big.txt');
    writeFileSync(file, 'a'.repeat(5 * 1024 * 1024 + 1));
    const h = harness(file);
    await h.run();
    expect(h.getStatus()).toBe(413);
    expect(h.getPayload()).toContain('文件过大');
  });

  it('二进制扩展名返回 415', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'send-to-ai-bin-ext-'));
    dirs.push(dir);
    const file = join(dir, 'photo.png');
    writeFileSync(file, 'not-real-png');
    const h = harness(file);
    await h.run();
    expect(h.getStatus()).toBe(415);
    expect(h.getPayload()).toContain('二进制');
  });

  it('伪装成文本扩展名的二进制内容返回 415', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'send-to-ai-bin-content-'));
    dirs.push(dir);
    const file = join(dir, 'fake.txt');
    writeFileSync(file, Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]));
    const h = harness(file);
    await h.run();
    expect(h.getStatus()).toBe(415);
    expect(h.getPayload()).toContain('二进制');
  });

  it('统一内核拒绝原因透传到 403 文案（不误报白名单越界）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'send-to-ai-perm-'));
    dirs.push(dir);
    const file = join(dir, 'deny.txt');
    writeFileSync(file, 'hello');
    const h = harness(file, {
      allowed: false,
      reason: 'permission denied: rule-file-deny',
    });
    await h.run();
    expect(h.getStatus()).toBe(403);
    expect(h.getPayload()).toContain('rule-file-deny');
    expect(h.getPayload()).not.toContain('not in whitelist');
  });
});
