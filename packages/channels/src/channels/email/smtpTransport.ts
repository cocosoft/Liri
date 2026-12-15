// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * B3：SMTP 发送传输实现（channels/email 单一事实源）
 *
 * 由 EmailChannel 与 OfficeMail（EmailSender）共用，避免两套发送路径漂移。
 * 支持：明文/STARTTLS/TLS、AUTH LOGIN / AUTH XOAUTH2、MIME（附件 + HTML + Cc）。
 */
import { Socket } from 'net';
import { connect as tlsConnect, TLSSocket } from 'tls';
import { randomUUID } from 'crypto';
import { handleError } from '@openliri/infra/error';
/** SMTP 认证方式（login = AUTH LOGIN；oauth2 = AUTH XOAUTH2） */
export type SmtpAuthMethod = 'login' | 'oauth2';

/** SMTP 连接配置（EmailChannel 与 OfficeMail 共用） */
export interface SmtpTransportConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  /** LOGIN 密码（oauth2 时可留空） */
  pass?: string;
  authMethod?: SmtpAuthMethod;
  accessToken?: string;
  fromAddress: string;
  fromName: string;
  timeout: number;
}

/** SMTP 附件描述 */
export interface SmtpAttachment {
  filename: string;
  content: Buffer;
  contentType: string;
}

/** 生成 MIME boundary */
function makeBoundary(): string {
  return `--pyapp.boundary.${randomUUID().replace(/-/g, '')}`;
}

/** Base64 编码并按 RFC 2045 要求每 76 字符换行 */
function base64Chunked(data: Buffer): string {
  const base64 = data.toString('base64');
  const lines: string[] = [];
  for (let i = 0; i < base64.length; i += 76) {
    lines.push(base64.slice(i, i + 76));
  }
  return lines.join('\r\n');
}

/**
 * SmtpClient — 基于 node:net/node:tls 的简易 SMTP 客户端
 *
 * 支持：
 * - 明文连接 + STARTTLS 升级
 * - 直接 TLS 连接（secure: true）
 * - AUTH LOGIN / AUTH XOAUTH2 认证
 * - MIME 多部分消息（附件 base64 编码、HTML 正文、Cc）
 */
export class SmtpClient {
  private socket: Socket | TLSSocket | null = null;
  private buffer = '';
  private _timeout: number;
  private _host = '';
  private _port = 0;
  private _secure = false;
  private _user = '';
  private _pass = '';
  private _authMethod: SmtpAuthMethod = 'login';
  private _accessToken = '';
  private _fromAddress = '';
  private _fromName = '';
  private _connected = false;

  constructor(config: SmtpTransportConfig) {
    this._host = config.host;
    this._port = config.port;
    this._secure = config.secure;
    this._user = config.user;
    this._pass = config.pass ?? '';
    this._authMethod = config.authMethod ?? 'login';
    this._accessToken = config.accessToken ?? '';
    this._fromAddress = config.fromAddress;
    this._fromName = config.fromName;
    this._timeout = config.timeout;
  }

  get connected(): boolean {
    return this._connected;
  }

  /**
   * 建立 SMTP 连接并完成认证
   */
  async connect(): Promise<void> {
    const socket = new Socket();
    this.socket = socket;

    return new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.close();
        reject(new Error(`SMTP 连接超时 (${this._timeout}ms)`));
      }, this._timeout);

      socket.connect(this._port, this._host, () => {
        /* 连接建立后等待 220 欢迎消息 */
      });

      socket.setEncoding('utf-8');

      let handshakeDone = false;

      socket.on('data', async (data: string) => {
        this.buffer += data;

        if (!this.buffer.includes('\r\n')) return;

        if (!handshakeDone) {
          handshakeDone = true;
          clearTimeout(timeout);

          try {
            const greeting = this.readResponseLine();
            if (!greeting.startsWith('220')) {
              throw new Error(`SMTP 连接被拒: ${greeting}`);
            }

            await this.sendCommand(`EHLO ${this._host}`, 250);

            if (!this._secure) {
              const starttls = await this.tryStartTls(socket);
              if (!starttls) {
                await this.authenticate();
              }
            } else {
              await this.authenticate();
            }

            this._connected = true;
            resolve();
          } catch (err) {
            this.close();
            reject(err);
          }
        } else {
          /* 后续数据由 readResponse 处理 */
        }
      });

      socket.on(`error`, (err: Error) => {
        clearTimeout(timeout);
        this.close();
        reject(err);
      });

      socket.on(`close`, () => {
        this._connected = false;
      });
    });
  }

  /**
   * 尝试 STARTTLS 升级
   */
  private async tryStartTls(socket: Socket): Promise<boolean> {
    try {
      await this.sendCommand('STARTTLS', 220);
    } catch {
      // @ignore-catch: 服务端不支持 STARTTLS 时回退明文连接继续认证（既有 SMTP 兼容语义）
      return false;
    }

    /* 升级到 TLS */
    const tlsSocket = tlsConnect({
      socket,
      host: this._host,
      rejectUnauthorized: false,
    });

    this.socket = tlsSocket;
    this.buffer = '';

    return new Promise<void>((resolve, reject) => {
      tlsSocket.once('secureConnect', async () => {
        try {
          /* EHLO again after STARTTLS */
          await this.sendCommand(`EHLO ${this._host}`, 250);
          await this.authenticate();
          resolve();
        } catch (err) {
          reject(err);
        }
      });

      tlsSocket.once(`error`, (err: Error) => {
        reject(err);
      });
    }).then(() => true);
  }

  /**
   * SMTP 认证：login = AUTH LOGIN；oauth2 = AUTH XOAUTH2
   */
  private async authenticate(): Promise<void> {
    if (this._authMethod === 'oauth2') {
      if (!this._accessToken) {
        throw new Error('SMTP OAuth2 缺少 accessToken');
      }
      const sasl = Buffer.from(
        `user=${this._user}\x01auth=Bearer ${this._accessToken}\x01\x01`,
        'utf8'
      ).toString('base64');
      await this.writeRaw(`AUTH XOAUTH2 ${sasl}\r\n`);
      const first = await this.readResponse();
      const code = parseInt(first.slice(0, 3), 10);
      if (code === 235) return;
      if (code === 334) {
        // SASL 失败挑战：回空行后读取最终响应码
        await this.writeRaw('\r\n');
        const final = await this.readResponse();
        if (final.startsWith('235')) return;
        throw new Error(`SMTP XOAUTH2 认证失败: ${final}`);
      }
      throw new Error(`SMTP XOAUTH2 认证失败: ${first}`);
    }
    const userB64 = Buffer.from(this._user, 'utf-8').toString('base64');
    const passB64 = Buffer.from(this._pass, 'utf-8').toString('base64');

    await this.sendCommand('AUTH LOGIN', 334);
    await this.sendCommand(userB64, 334);
    await this.sendCommand(passB64, 235);
  }

  /**
   * 发送邮件
   *
   * @returns SMTP 响应的 message-id（如果有）
   */
  async sendMail(params: {
    to: string[];
    cc?: string[];
    subject: string;
    body: string;
    htmlBody?: string;
    attachments?: SmtpAttachment[];
  }): Promise<string | undefined> {
    if (!this._connected || !this.socket) {
      throw new Error('SMTP 未连接');
    }

    const { to, cc, subject, body, htmlBody, attachments } = params;

    /* MAIL FROM */
    await this.sendCommand(`MAIL FROM:<${this._fromAddress}>`, 250);

    /* RCPT TO（to + cc 去重后投递，与信封口径一致） */
    const recipients = Array.from(
      new Set(
        [...to, ...(cc ?? [])]
          .map((recipient) => recipient.trim())
          .filter(Boolean)
      )
    );
    for (const recipient of recipients) {
      await this.sendCommand(`RCPT TO:<${recipient}>`, 250);
    }

    /* DATA */
    await this.sendCommand('DATA', 354);

    /* 构建 MIME 消息 */
    const message = this.buildMimeMessage({
      to,
      cc,
      subject,
      body,
      htmlBody,
      attachments,
    });

    await this.writeRaw(message + '\r\n.\r\n');

    const response = await this.readResponse();
    if (!response.startsWith('250')) {
      throw new Error(`SMTP 发送失败: ${response}`);
    }

    /* 尝试提取 message-id */
    const idMatch = response.match(/<([^>]+)>/);
    return idMatch ? idMatch[1] : undefined;
  }

  /**
   * 构建符合 RFC 2822 的 MIME 消息
   */
  private buildMimeMessage(params: {
    to: string[];
    cc?: string[];
    subject: string;
    body: string;
    htmlBody?: string;
    attachments?: SmtpAttachment[];
  }): string {
    const { to, cc, subject, body, htmlBody, attachments } = params;
    const boundary = makeBoundary();
    const hasAttachments = attachments && attachments.length > 0;

    const from = this._fromName
      ? `=?UTF-8?B?${Buffer.from(this._fromName, 'utf-8').toString('base64')}?= <${this._fromAddress}>`
      : `<${this._fromAddress}>`;

    const lines: string[] = [
      `From: ${from}`,
      `To: ${to.join(', ')}`,
      ...(cc && cc.length > 0 ? [`Cc: ${cc.join(', ')}`] : []),
      `Subject: =?UTF-8?B?${Buffer.from(subject, 'utf-8').toString('base64')}?=`,
      'MIME-Version: 1.0',
      `Date: ${new Date().toUTCString()}`,
      `X-Mailer: Liri Email Channel`,
    ];

    if (hasAttachments) {
      lines.push(
        `Content-Type: multipart/mixed; boundary="${boundary}"`,
        '',
        `--${boundary}`
      );
    }

    /* 正文部分 */
    if (htmlBody && hasAttachments) {
      lines.push(
        'Content-Type: multipart/alternative; boundary="alt' + boundary + '"',
        '',
        `--alt${boundary}`,
        'Content-Type: text/plain; charset="utf-8"',
        'Content-Transfer-Encoding: 7bit',
        '',
        body,
        '',
        `--alt${boundary}`,
        'Content-Type: text/html; charset="utf-8"',
        'Content-Transfer-Encoding: 7bit',
        '',
        htmlBody,
        '',
        `--alt${boundary}--`
      );
    } else if (htmlBody) {
      lines.push(
        'Content-Type: multipart/alternative; boundary="alt' + boundary + '"',
        '',
        `--alt${boundary}`,
        'Content-Type: text/plain; charset="utf-8"',
        'Content-Transfer-Encoding: 7bit',
        '',
        body,
        '',
        `--alt${boundary}`,
        'Content-Type: text/html; charset="utf-8"',
        'Content-Transfer-Encoding: 7bit',
        '',
        htmlBody,
        '',
        `--alt${boundary}--`
      );
    } else {
      lines.push(
        'Content-Type: text/plain; charset="utf-8"',
        'Content-Transfer-Encoding: 7bit',
        '',
        body
      );
    }

    if (hasAttachments) {
      for (const att of attachments!) {
        lines.push(
          '',
          `--${boundary}`,
          `Content-Type: ${att.contentType}; name="${att.filename}"`,
          'Content-Transfer-Encoding: base64',
          `Content-Disposition: attachment; filename="${att.filename}"`,
          '',
          base64Chunked(att.content)
        );
      }
      lines.push('', `--${boundary}--`);
    }

    return lines.join('\r\n');
  }

  /**
   * 发送 QUIT 并关闭连接
   */
  async quit(): Promise<void> {
    try {
      await this.sendCommand('QUIT', 221);
    } catch (err) {
      // 忽略 QUIT 错误

      handleError(err, {
        module: 'channels:email',
        action: 'quit',
      });
    }
    this.close();
  }

  /** 关闭 socket */
  private close(): void {
    this._connected = false;
    if (this.socket) {
      try {
        this.socket.destroy();
      } catch (err) {
        // 忽略

        handleError(err, {
          module: 'channels:email',
          action: 'close',
        });
      }
      this.socket = null;
    }
    this.buffer = '';
  }

  /** 发送 SMTP 命令并等待预期响应码 */
  private async sendCommand(
    command: string,
    expectedCode: number
  ): Promise<string> {
    await this.writeRaw(command + '\r\n');
    const response = await this.readResponse();
    const code = parseInt(response.slice(0, 3), 10);
    if (code !== expectedCode) {
      throw new Error(
        `SMTP 错误 [期望 ${expectedCode}, 收到 ${code}]: ${response}`
      );
    }
    return response;
  }

  /** 写入原始数据到 socket */
  private writeRaw(data: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (!this.socket) {
        return reject(new Error('SMTP socket 未连接'));
      }
      this.socket.write(data, 'utf-8', (err?: Error | null) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  /** 从缓冲区读取一行响应 */
  private readResponseLine(): string {
    const idx = this.buffer.indexOf('\r\n');
    if (idx === -1) return '';
    const line = this.buffer.slice(0, idx);
    this.buffer = this.buffer.slice(idx + 2);
    return line;
  }

  /** 读取 SMTP 完整响应（处理多行连续响应） */
  private readResponse(): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const waitForData = (): void => {
        const fullResponse: string[] = [];

        while (this.buffer.length > 0) {
          const line = this.readResponseLine();
          if (!line) break;

          fullResponse.push(line);

          /* 多行响应最后一行格式为 "NNN text"（第四位是空格而非连字符） */
          if (line.length >= 4 && line[3] === ' ') {
            this.buffer = '';
            resolve(fullResponse.join('\r\n'));
            return;
          }
        }

        /* 缓冲区数据不够，等待更多数据 */
        if (this.socket) {
          const onData = (data: string) => {
            this.buffer += data;
            this.socket?.removeListener('data', onData);
            waitForData();
          };
          this.socket.on('data', onData);

          /* 超时保护 */
          setTimeout(() => {
            this.socket?.removeListener('data', onData);
            reject(new Error('SMTP 读取响应超时'));
          }, this._timeout);
        } else {
          reject(new Error('SMTP socket 已关闭'));
        }
      };

      waitForData();
    });
  }
}

/** 根据文件扩展名返回 MIME 类型（发送附件/图片与 OfficeMail 共用） */
export function mimeTypeForExt(ext: string): string {
  const map: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    pdf: 'application/pdf',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    zip: 'application/zip',
    gz: 'application/gzip',
    tar: 'application/x-tar',
    txt: 'text/plain',
    html: 'text/html',
    htm: 'text/html',
    json: 'application/json',
    xml: 'application/xml',
    csv: 'text/csv',
    mp3: 'audio/mpeg',
    mp4: 'video/mp4',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
  };
  return map[ext] || 'application/octet-stream';
}
