/**
 * IMAP 客户端配置共享构造（EmailReader 读信与 EmailTool.testConnection 共用）
 *
 * N-8：143 端口走 STARTTLS（secure:false），其余默认 SSL（993）。
 */

export interface ImapAccountConfigSource {
  imapHost?: string;
  smtpHost?: string;
  imapPort?: number;
  user?: string;
  pass?: string;
}

export interface ImapClientConfig {
  [key: string]: unknown;
  host: string;
  port: number;
  secure: boolean;
  auth: { user: string; pass: string };
}

/**
 * 构造 ImapFlow 连接配置：
 * - 端口缺省 993；143 ⇒ STARTTLS（secure:false），其余 ⇒ SSL（secure:true）；
 * - imapHost 缺省时由 smtpHost 推导（smtp→imap）；
 * - 传入 pass 参数优先（如调用方已解密密文密码）。
 */
export function buildImapClientConfig(
  account: ImapAccountConfigSource,
  pass?: string
): ImapClientConfig {
  const port = account.imapPort || 993;
  const host =
    account.imapHost || account.smtpHost?.replace('smtp', 'imap') || '';
  return {
    host,
    port,
    secure: port !== 143,
    auth: {
      user: account.user ?? '',
      pass: pass ?? account.pass ?? '',
    },
  };
}
