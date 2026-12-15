/**
 * B2-1：IMAP 入站最小客户端（本地 TCP 桩，不触网）
 *
 * 覆盖：LOGIN/SELECT/FETCH 协议桩、Message-ID 去重、In-Reply-To/References 线程关联、
 * 登录失败 fail-fast。
 */
import { describe, expect, it, afterEach } from 'bun:test';
import {
  createServer,
  connect as tcpConnect,
  type Server,
  type Socket,
} from 'node:net';
import type { TLSSocket } from 'node:tls';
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
  rejectStartTls?: boolean;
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
  rejectStartTls?: boolean;
}): Promise<StubState> {
  const state: StubState = { server: null as unknown as Server, port: 0 };
  let connectionCount = 0;
  const server = createServer((socket: Socket) => {
    const connectionIndex = ++connectionCount;
    socket.setEncoding('utf8');
    // 第一次连接发送明文欢迎语；STARTTLS 升级后的第二条连接（模拟 TLS 通道）不再发送
    if (connectionIndex === 1) {
      socket.write('* OK stub IMAP4rev1 ready\r\n');
    }
    let buffer = '';
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let idx: number;
      while ((idx = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const sep = line.indexOf(' ');
        const tag = sep > 0 ? line.slice(0, sep) : '';
        const rest = sep > 0 ? line.slice(sep + 1) : line;
        if (rest.startsWith('STARTTLS')) {
          socket.write(
            opts.rejectStartTls
              ? `${tag} NO STARTTLS not supported\r\n`
              : `${tag} OK begin TLS negotiation\r\n`
          );
        } else if (rest.startsWith('LOGIN')) {
          socket.write(
            opts.rejectLogin
              ? `${tag} NO invalid credentials\r\n`
              : `${tag} OK LOGIN completed\r\n`
          );
        } else if (rest.startsWith('SELECT')) {
          socket.write(`${tag} OK [READ-WRITE] SELECT completed\r\n`);
        } else if (rest.startsWith('FETCH')) {
          socket.write(buildFetchResponse(opts.entries));
          socket.write(`${tag} OK FETCH completed\r\n`);
        } else if (rest.startsWith('LOGOUT')) {
          socket.write(`${tag} OK LOGOUT completed\r\n`);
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

  it('STARTTLS 升级：先 STARTTLS 再在升级后的连接执行 LOGIN/SELECT/FETCH', async () => {
    stub = await startImapStub({ entries: [{ uid: 1, raw: RAW1 }] });
    const messages = await fetchImapInbox(
      {
        host: '127.0.0.1',
        port: stub.port,
        secure: false,
        starttls: true,
        rejectUnauthorized: false,
        user: 'u',
        pass: 'p',
        timeoutMs: 5000,
      },
      {
        // 本地桩：用第二条明文连接模拟 TLS 升级后的通道（只验证协议顺序与换 socket）
        upgradeToTls: async (socket) => {
          socket.destroy();
          return tcpConnect({
            host: '127.0.0.1',
            port: stub!.port,
          }) as unknown as TLSSocket;
        },
      }
    );
    expect(messages).toHaveLength(1);
    expect(messages[0]!.messageId).toBe('<m1@example.com>');
  });

  it('STARTTLS 被服务端拒绝 ⇒ fail-fast（IMAP_STARTTLS_FAILED）', async () => {
    stub = await startImapStub({ entries: [], rejectStartTls: true });
    let caught: unknown;
    try {
      await fetchImapInbox({
        host: '127.0.0.1',
        port: stub.port,
        secure: false,
        starttls: true,
        user: 'u',
        pass: 'p',
        timeoutMs: 5000,
      });
    } catch (error) {
      caught = error;
    }
    expect((caught as { code?: string }).code).toBe('IMAP_STARTTLS_FAILED');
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
