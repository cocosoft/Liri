/**
 * B2-2：EmailChannel IMAP 入站轮询适配器测试（本机 TCP 桩，不触网）
 *
 * 覆盖：protocol=polling、首次立即拉取、跨轮询按 Message-ID 幂等去重、
 * MessageContext 构造（sender/content/threadReferences）、stop 停止监听、非法配置 fail-fast。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { createServer, type Server, type Socket } from 'node:net';
import { createEmailChannel } from '@modules/channels/email/EmailChannel';

interface Stub {
  server: Server;
  port: number;
}

interface SmtpStub {
  server: Server;
  port: number;
}

const RAW_ONE =
  'From: alice@example.com\r\nTo: me@example.com\r\nSubject: Inbound one\r\nMessage-ID: <imap-1@example.com>\r\nDate: Mon, 14 Dec 2026 10:00:00 GMT\r\n\r\nhello inbound';
const RAW_TWO =
  'From: bob@example.com\r\nTo: me@example.com\r\nSubject: Inbound reply\r\nMessage-ID: <imap-2@example.com>\r\nIn-Reply-To: <imap-1@example.com>\r\nReferences: <imap-1@example.com>\r\n\r\nreply body';

function fetchResponse(
  entries: Array<{ uid: number; raw: string }> = [
    { uid: 1, raw: RAW_ONE },
    { uid: 2, raw: RAW_TWO },
  ]
): string {
  return entries
    .map(
      ({ uid, raw }) =>
        `* ${uid} FETCH (UID ${uid} BODY[] {${Buffer.byteLength(raw, 'utf8')}}\r\n${raw})\r\n`
    )
    .join('');
}

async function startImapStub(
  rawPairs?: Array<{ uid: number; raw: string }>
): Promise<Stub> {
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
          socket.write('a1 OK LOGIN completed\r\n');
        } else if (line.startsWith('a2 SELECT')) {
          socket.write('a2 OK [READ-WRITE] SELECT completed\r\n');
        } else if (line.startsWith('a3 FETCH')) {
          socket.write(fetchResponse(rawPairs));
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
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { server, port };
}

async function startSmtpStub(): Promise<SmtpStub> {
  const server = createServer((socket: Socket) => {
    socket.setEncoding('utf8');
    socket.write('220 stub ESMTP\r\n');
    let buffer = '';
    let stage: 'idle' | 'awaitUser' | 'awaitPass' = 'idle';
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let idx: number;
      while ((idx = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (line.startsWith('EHLO')) socket.write('250 OK\r\n');
        else if (line === 'STARTTLS') socket.write('500 not supported\r\n');
        else if (line === 'AUTH LOGIN') {
          stage = 'awaitUser';
          socket.write('334 VXNlcm5hbWU6\r\n');
        } else if (stage === 'awaitUser') {
          stage = 'awaitPass';
          socket.write('334 UGFzc3dvcmQ6\r\n');
        } else if (stage === 'awaitPass') {
          stage = 'idle';
          socket.write('235 Authentication succeeded\r\n');
        } else if (line === 'QUIT') socket.write('221 Bye\r\n');
        else socket.write('250 OK\r\n');
      }
    });
    socket.on('error', () => {
      /* 测试桩忽略连接错误 */
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { server, port };
}

let stub: Stub | null = null;
let stub2: Stub | null = null;
let smtpStub: SmtpStub | null = null;

afterEach(async () => {
  for (const s of [stub, stub2, smtpStub]) {
    if (s) {
      await new Promise<void>((resolve) => s!.server.close(() => resolve()));
    }
  }
  stub = null;
  stub2 = null;
  smtpStub = null;
});

async function waitFor(
  condition: () => boolean,
  timeoutMs = 2000
): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('B2-2 EmailChannel IMAP 入站轮询', () => {
  it('首次立即拉取、跨轮询按 Message-ID 去重并构造 MessageContext', async () => {
    stub = await startImapStub();
    const ch = createEmailChannel();
    expect(ch.inbound?.protocol).toBe('polling');

    const received: Array<{
      messageId: string;
      senderId: string;
      content: string;
      refs: string[];
    }> = [];
    ch.inbound!.setMessageHandler(async (msg) => {
      received.push({
        messageId: msg.messageId,
        senderId: msg.senderId,
        content: msg.content,
        refs: Array.isArray(
          (msg.rawPayload as Record<string, unknown>)['threadReferences']
        )
          ? ((msg.rawPayload as Record<string, unknown>)[
              'threadReferences'
            ] as string[])
          : [],
      });
    });

    await ch.inbound!.start({
      imapHost: '127.0.0.1',
      imapPort: stub.port,
      imapSecure: false,
      imapUser: 'u@example.com',
      imapPass: 'secret',
      imapMailbox: 'INBOX',
      imapPollIntervalMs: 20,
      imapLimit: 5,
    });

    await waitFor(() => received.length >= 2);
    // 多轮轮询后仍只有两封（Message-ID 幂等去重）
    await new Promise((resolve) => setTimeout(resolve, 70));
    expect(received).toHaveLength(2);
    expect(received[0]).toMatchObject({
      messageId: '<imap-1@example.com>',
      senderId: 'alice@example.com',
      content: 'hello inbound',
    });
    expect(received[1]).toMatchObject({
      messageId: '<imap-2@example.com>',
      senderId: 'bob@example.com',
      content: 'reply body',
    });
    expect(received[1]!.refs).toEqual([
      '<imap-1@example.com>',
      '<imap-2@example.com>',
    ]);

    await ch.inbound!.stop();
    expect(ch.inbound!.isListening).toBe(false);
  });

  it('缺少 imapHost/user ⇒ start fail-fast（IMAP_CONFIG_INVALID）', async () => {
    const ch = createEmailChannel();
    let caught: unknown;
    try {
      await ch.inbound!.start({ imapUser: '' });
    } catch (error) {
      caught = error;
    }
    expect((caught as { code?: string }).code).toBe('IMAP_CONFIG_INVALID');
  });

  it('B4-5 多账户配置：每个启用账户并行轮询，按 accountId 隔离', async () => {
    stub = await startImapStub([{ uid: 1, raw: RAW_ONE }]);
    stub2 = await startImapStub([
      {
        uid: 9,
        raw: 'From: carol@example.com\r\nTo: two@example.com\r\nSubject: Second account\r\nMessage-ID: <imap-a2@example.com>\r\n\r\nsecond account body',
      },
    ]);
    const ch = createEmailChannel();
    const received: Array<{ messageId: string; accountId: string }> = [];
    ch.inbound!.setMessageHandler(async (msg) => {
      const payload = msg.rawPayload as Record<string, unknown>;
      received.push({
        messageId: msg.messageId,
        accountId: String(payload['accountId'] ?? ''),
      });
    });

    await ch.inbound!.start({
      accounts: [
        {
          id: 'a1',
          host: 'smtp.one',
          user: 'one@example.com',
          pass: 'p1',
          fromAddress: 'one@example.com',
          imapHost: '127.0.0.1',
          imapPort: stub.port,
          imapSecure: false,
          imapUser: 'one@example.com',
          imapPass: 'secret',
        },
        {
          id: 'a2',
          host: 'smtp.two',
          user: 'two@example.com',
          pass: 'p2',
          fromAddress: 'two@example.com',
          imapHost: '127.0.0.1',
          imapPort: stub2.port,
          imapSecure: false,
          imapUser: 'two@example.com',
          imapPass: 'secret',
        },
        {
          id: 'a3',
          enabled: false,
          host: 'smtp.three',
          user: 'three@example.com',
          pass: 'p3',
          fromAddress: 'three@example.com',
          imapHost: '127.0.0.1',
          imapPort: 1,
          imapSecure: false,
          imapUser: 'three@example.com',
          imapPass: 'secret',
        },
      ],
      imapPollIntervalMs: 20,
    });

    await waitFor(() => received.length >= 2);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(received.map((r) => r.accountId).sort()).toEqual(['a1', 'a2']);
    expect(received.map((r) => r.messageId).sort()).toEqual([
      '<imap-1@example.com>',
      '<imap-a2@example.com>',
    ]);
    expect(ch.inbound!.isListening).toBe(true);

    await ch.inbound!.stop();
    expect(ch.inbound!.isListening).toBe(false);
  });

  it('B4-5 / B2-2 生命周期：connect 启动显式 IMAP 入站，disconnect 停止；SMTP-only 不空转', async () => {
    stub = await startImapStub([{ uid: 1, raw: RAW_ONE }]);
    smtpStub = await startSmtpStub();

    const ch = createEmailChannel();
    const received: string[] = [];
    ch.inbound!.setMessageHandler(async (msg) => {
      received.push(msg.messageId);
    });
    await ch.lifecycle.connect({
      host: '127.0.0.1',
      port: smtpStub.port,
      secure: false,
      user: 'u@example.com',
      pass: 'secret',
      fromAddress: 'u@example.com',
      imapHost: '127.0.0.1',
      imapPort: stub.port,
      imapSecure: false,
      imapUser: 'u@example.com',
      imapPass: 'secret',
      imapPollIntervalMs: 20,
    });
    expect(ch.inbound!.isListening).toBe(true);
    await waitFor(() => received.length >= 1);
    expect(received[0]).toBe('<imap-1@example.com>');
    await ch.lifecycle.disconnect();
    expect(ch.inbound!.isListening).toBe(false);

    // SMTP-only 配置不启动 IMAP 轮询（避免连接无效 IMAP 端口空转）
    const smtpOnly = createEmailChannel();
    await smtpOnly.lifecycle.connect({
      host: '127.0.0.1',
      port: smtpStub.port,
      secure: false,
      user: 'u@example.com',
      pass: 'secret',
      fromAddress: 'u@example.com',
    });
    expect(smtpOnly.inbound!.isListening).toBe(false);
    await smtpOnly.lifecycle.disconnect();
  });
});
