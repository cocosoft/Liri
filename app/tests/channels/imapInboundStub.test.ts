/**
 * B2-1：IMAP 入站最小客户端（本地 TCP 桩，不触网）
 *
 * 覆盖：LOGIN/SELECT/FETCH 协议桩、Message-ID 去重、In-Reply-To/References 线程关联、
 * 登录失败 fail-fast。
 */
import { describe, expect, it, afterEach } from 'bun:test';
import { createServer, type Server, type Socket } from 'node:net';
import {
  collectThreadReferences,
  dedupeImapMessages,
  fetchImapInbox,
  parseRawImapMessage,
} from '@modules/channels/email/imapClient';

interface StubState {
  server: Server;
  port: number;
  rejectLogin?: boolean;
}

function buildFetchResponse(
  entries: Array<{ uid: number; raw: string }>
): string {
  return entries
    .map(({ uid, raw }) => {
      const bytes = Buffer.byteLength(raw, 'utf8');
      return `* ${uid} FETCH (UID ${uid} BODY[] {${bytes}}\r\n${raw})\r\n`;
    })
    .join('');
}

async function startImapStub(opts: {
  entries: Array<{ uid: number; raw: string }>;
  rejectLogin?: boolean;
}): Promise<StubState> {
  const state: StubState = { server: null as unknown as Server, port: 0 };
  const server = createServer((socket: Socket) => {
    socket.setEncoding('utf8');
    socket.write('* OK stub IMAP4rev1 ready\r\n');
    let buffer = '';
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let idx: number;
      while ((idx = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (line.startsWith('a1 LOGIN')) {
          socket.write(
            opts.rejectLogin
              ? 'a1 NO invalid credentials\r\n'
              : 'a1 OK LOGIN completed\r\n'
          );
        } else if (line.startsWith('a2 SELECT')) {
          socket.write('a2 OK [READ-WRITE] SELECT completed\r\n');
        } else if (line.startsWith('a3 FETCH')) {
          socket.write(buildFetchResponse(opts.entries));
          socket.write('a3 OK FETCH completed\r\n');
        } else if (line.startsWith('a4 LOGOUT')) {
          socket.write('a4 OK LOGOUT completed\r\n');
        }
      }
    });
    socket.on('error', () => {
      /* 测试桩忽略连接错误 */
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  state.server = server;
  state.port = typeof address === 'object' && address ? address.port : 0;
  return state;
}

let stub: StubState | null = null;

afterEach(async () => {
  if (stub) {
    await new Promise<void>((resolve) => stub!.server.close(() => resolve()));
    stub = null;
  }
});

const RAW1 =
  'From: alice@example.com\r\nTo: me@example.com\r\nSubject: First\r\nMessage-ID: <m1@example.com>\r\nDate: Mon, 14 Dec 2026 10:00:00 +0000\r\n\r\nhello one';
const RAW2 =
  'From: bob@example.com\r\nTo: me@example.com\r\nSubject: Reply\r\nMessage-ID: <m2@example.com>\r\nIn-Reply-To: <m1@example.com>\r\nReferences: <root@example.com> <m1@example.com>\r\n\r\nhello two';
const RAW_DUP = RAW1;

describe('B2-1 邮件入站 IMAP 客户端', () => {
  it('拉取 INBOX 并按 Message-ID 去重；保留线程字段', async () => {
    stub = await startImapStub({
      entries: [
        { uid: 10, raw: RAW1 },
        { uid: 11, raw: RAW_DUP },
        { uid: 12, raw: RAW2 },
      ],
    });

    const messages = await fetchImapInbox({
      host: '127.0.0.1',
      port: stub.port,
      secure: false,
      user: 'u@example.com',
      pass: 'secret',
      timeoutMs: 5000,
    });

    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      uid: '10',
      messageId: '<m1@example.com>',
      from: 'alice@example.com',
      subject: 'First',
      body: 'hello one',
    });
    expect(messages[1]).toMatchObject({
      uid: '12',
      messageId: '<m2@example.com>',
      inReplyTo: '<m1@example.com>',
      references: ['<root@example.com>', '<m1@example.com>'],
      body: 'hello two',
    });
    expect(collectThreadReferences(messages[1]!)).toEqual([
      '<root@example.com>',
      '<m1@example.com>',
      '<m2@example.com>',
    ]);
  });

  it('limit 取最后 N 封（去重后）', async () => {
    stub = await startImapStub({
      entries: [
        { uid: 1, raw: RAW1 },
        { uid: 2, raw: RAW2 },
      ],
    });
    const messages = await fetchImapInbox({
      host: '127.0.0.1',
      port: stub.port,
      secure: false,
      user: 'u',
      pass: 'p',
      limit: 1,
      timeoutMs: 5000,
    });
    expect(messages).toHaveLength(1);
    expect(messages[0]!.messageId).toBe('<m2@example.com>');
  });

  it('解析原始邮件与去重工具：缺失 Message-ID 按 uid 兜底', () => {
    const noId = parseRawImapMessage('From: x\r\nSubject: s\r\n\r\nbody', '77');
    expect(noId.messageId).toBe('');
    expect(noId.uid).toBe('77');
    const deduped = dedupeImapMessages([
      noId,
      parseRawImapMessage('From: y\r\n\r\nbody2', '78'),
      noId,
    ]);
    expect(deduped).toHaveLength(2);
  });

  it('登录失败 ⇒ fail-fast（IMAP_LOGIN_FAILED）', async () => {
    stub = await startImapStub({ entries: [], rejectLogin: true });
    let caught: unknown;
    try {
      await fetchImapInbox({
        host: '127.0.0.1',
        port: stub.port,
        secure: false,
        user: 'u',
        pass: 'wrong',
        timeoutMs: 5000,
      });
    } catch (error) {
      caught = error;
    }
    expect((caught as { code?: string }).code).toBe('IMAP_LOGIN_FAILED');
  });
});
