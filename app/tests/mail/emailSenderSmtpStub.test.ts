/**
 * B3：OfficeMail（EmailSender）走 channels/email 单一 SMTP 实现回归
 *
 * 覆盖：cc/html/附件同时发送、附件白名单与交付面统一（面内放行、面外拒绝）。
 */
import { describe, expect, it, afterEach } from 'bun:test';
import { createServer, type Server, type Socket } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EmailSender } from '@openliri/office/email/EmailSender';
import type { EmailConfigService } from '@openliri/office/email/EmailConfigService';
import type { EmailAccount } from '@openliri/office/mail/types';
import {
  getUserDataDirOverride,
  resolveAttachmentsDir,
  resolveOutputDir,
  setUserDataDirOverride,
} from '@openliri/infra/environment';

interface SmtpStub {
  server: Server;
  port: number;
  commands: string[];
  data: string[];
}

function startSmtpStub(): Promise<SmtpStub> {
  const commands: string[] = [];
  const data: string[] = [];
  const server = createServer((socket: Socket) => {
    socket.setEncoding('utf8');
    socket.write('220 stub ESMTP\r\n');
    let buffer = '';
    let inData = false;
    let stage: 'idle' | 'awaitUser' | 'awaitPass' = 'idle';
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let idx: number;
      while ((idx = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            socket.write('250 OK id=<msg-1@stub>\r\n');
          } else {
            data.push(line);
          }
          continue;
        }
        commands.push(line);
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
        } else if (line.startsWith('MAIL FROM')) socket.write('250 OK\r\n');
        else if (line.startsWith('RCPT TO')) socket.write('250 OK\r\n');
        else if (line === 'DATA') {
          inData = true;
          socket.write('354 End data\r\n');
        } else if (line === 'QUIT') socket.write('221 Bye\r\n');
        else socket.write('250 OK\r\n');
      }
    });
    socket.on(`error`, () => {
      /* 测试桩忽略连接错误 */
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ server, port, commands, data });
    });
  });
}

let stub: SmtpStub | null = null;
let home: string | null = null;
let prevHome: string | null = null;

afterEach(async () => {
  if (stub) {
    await new Promise<void>((resolve) => stub!.server.close(() => resolve()));
    stub = null;
  }
  if (home) {
    setUserDataDirOverride(prevHome);
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      // @ignore-catch — Windows 句柄可能延迟释放
    }
    home = null;
  }
});

function setupHome(): void {
  prevHome = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'liri-mail-sender-'));
  setUserDataDirOverride(home);
}

function makeSender(
  port: number,
  account?: Partial<EmailAccount>
): EmailSender {
  const accounts: EmailAccount[] = [
    {
      id: 'acc-1',
      provider: 'custom',
      authMethod: 'password',
      smtpHost: '127.0.0.1',
      smtpPort: port,
      user: 'from@example.com',
      pass: 'secret',
      ...account,
    },
  ];
  const configService = {
    getAccounts: () => accounts,
  } as unknown as EmailConfigService;
  return new EmailSender(configService);
}

describe('B3 EmailSender → channels/email SMTP 单一发送路径', () => {
  it('to/cc/html/附件同时透传（RCPT 含 cc、MIME 含 Cc 与 multipart）', async () => {
    setupHome();
    stub = await startSmtpStub();
    const attachDir = resolveAttachmentsDir();
    mkdirSync(attachDir, { recursive: true });
    const attachment = join(attachDir, 'report.txt');
    writeFileSync(attachment, 'report-body', 'utf8');

    const sender = makeSender(stub.port);
    const result = await sender.send({
      to: ['to@example.com'],
      cc: ['cc@example.com'],
      subject: 'B3 合并测试',
      body: 'plain-body',
      htmlBody: '<p>html-body</p>',
      attachments: [{ path: attachment }],
    });

    expect(result.messageId).toBe('msg-1@stub');
    expect(result.accepted).toEqual(['to@example.com', 'cc@example.com']);
    expect(stub.commands).toContain('RCPT TO:<to@example.com>');
    expect(stub.commands).toContain('RCPT TO:<cc@example.com>');
    const mail = stub.data.join('\r\n');
    expect(mail).toContain('Cc: cc@example.com');
    expect(mail).toContain('text/html');
    expect(mail).toContain(
      'Content-Disposition: attachment; filename="report.txt"'
    );
    expect(mail).toContain(Buffer.from('report-body').toString('base64'));
  });

  it('密钥指纹不匹配：发送前失败并提示重新配置，不连接 SMTP', async () => {
    setupHome();
    stub = await startSmtpStub();
    const sender = makeSender(stub.port, { storedFingerprint: 'deadbeef' });
    await expect(
      sender.send({
        to: 'to@example.com',
        subject: '指纹不匹配',
        body: 'body',
      })
    ).rejects.toThrow(/MAIL_KEY_FINGERPRINT_MISMATCH/);
    expect(stub.commands).toEqual([]);
  });

  it('附件白名单与交付面统一：output 目录放行、面外拒绝', async () => {
    setupHome();
    stub = await startSmtpStub();
    const outputDir = resolveOutputDir();
    mkdirSync(outputDir, { recursive: true });
    const generated = join(outputDir, 'generated.txt');
    writeFileSync(generated, 'generated', 'utf8');

    const sender = makeSender(stub.port);
    const ok = await sender.send({
      to: 'to@example.com',
      subject: 'output 附件',
      body: 'body',
      attachments: [{ path: generated }],
    });
    expect(ok.messageId).toBe('msg-1@stub');

    const outside = join(home!, 'outside.txt');
    writeFileSync(outside, 'secret', 'utf8');
    await expect(
      sender.send({
        to: 'to@example.com',
        subject: '越界附件',
        body: 'body',
        attachments: [{ path: outside }],
      })
    ).rejects.toThrow('不在允许的交付目录内');
  });
});
