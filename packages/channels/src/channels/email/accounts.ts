/**
 * 邮件账户管理模块
 * 对标 OpenClaw extensions/irc/src/accounts.ts
 */

export interface EmailAccount {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  fromAddress: string;
  fromName?: string;
  /** B4：SMTP 认证方式（缺省 login） */
  authMethod?: 'login' | 'oauth2';
  /** B4：SMTP OAuth2 accessToken */
  accessToken?: string;
  /** B4：IMAP 账户参数（缺省回落到 host/user/pass） */
  imapHost?: string;
  imapPort?: number;
  imapSecure?: boolean;
  imapStartTls?: boolean;
  imapUser?: string;
  imapPass?: string;
  imapMailbox?: string;
  imapLimit?: number;
  imapAuthMethod?: 'login' | 'oauth2';
  imapAccessToken?: string;
}

export interface ResolvedEmailAccount extends EmailAccount {
  fromName: string;
  resolved: boolean;
}

/** B4：具名邮件账户（通道配置 `accounts` 数组元素） */
export interface NamedEmailAccount extends EmailAccount {
  id: string;
  enabled?: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function normalizeEmailAccount(
  raw: Record<string, unknown>,
  fallbackId: string
): NamedEmailAccount {
  const rawId = typeof raw['id'] === 'string' ? raw['id'].trim() : '';
  const user = String(raw['user'] ?? '').trim();
  const fromAddress = String(raw['fromAddress'] ?? user).trim();
  const authMethod = raw['authMethod'] === 'oauth2' ? 'oauth2' : 'login';
  const imapAuthMethod =
    raw['imapAuthMethod'] === 'oauth2' ? 'oauth2' : undefined;
  return {
    id: rawId || fallbackId,
    host: String(raw['host'] ?? '').trim(),
    port: Number(raw['port'] ?? 587) || 587,
    secure: raw['secure'] !== false && raw['secure'] !== undefined,
    user,
    pass: String(raw['pass'] ?? ''),
    fromAddress,
    ...(typeof raw['fromName'] === 'string'
      ? { fromName: raw['fromName'] }
      : {}),
    authMethod,
    ...(typeof raw['accessToken'] === 'string'
      ? { accessToken: raw['accessToken'] }
      : {}),
    ...(typeof raw['imapHost'] === 'string'
      ? { imapHost: raw['imapHost'] }
      : {}),
    ...(typeof raw['imapPort'] === 'number'
      ? { imapPort: raw['imapPort'] }
      : {}),
    ...(typeof raw['imapSecure'] === 'boolean'
      ? { imapSecure: raw['imapSecure'] }
      : {}),
    ...(typeof raw['imapStartTls'] === 'boolean'
      ? { imapStartTls: raw['imapStartTls'] }
      : {}),
    ...(typeof raw['imapUser'] === 'string'
      ? { imapUser: raw['imapUser'] }
      : {}),
    ...(typeof raw['imapPass'] === 'string'
      ? { imapPass: raw['imapPass'] }
      : {}),
    ...(typeof raw['imapMailbox'] === 'string'
      ? { imapMailbox: raw['imapMailbox'] }
      : {}),
    ...(typeof raw['imapLimit'] === 'number'
      ? { imapLimit: raw['imapLimit'] }
      : {}),
    ...(imapAuthMethod ? { imapAuthMethod } : {}),
    ...(typeof raw['imapAccessToken'] === 'string'
      ? { imapAccessToken: raw['imapAccessToken'] }
      : {}),
    ...(raw['enabled'] === false ? { enabled: false } : {}),
  };
}

/**
 * B4：从通道配置提取邮件账户列表。
 * 兼容旧扁平配置（`host/user/pass...` 视为单个 `default` 账户）与
 * 多账户配置 `{ accounts: [{ id, host, ... }], activeAccountId? }`。
 */
export function extractEmailAccounts(
  config: Record<string, unknown>
): NamedEmailAccount[] {
  const rawAccounts = config['accounts'];
  if (Array.isArray(rawAccounts)) {
    const accounts = rawAccounts
      .map((item, index) => {
        const record = asRecord(item);
        return record
          ? normalizeEmailAccount(record, `account-${index + 1}`)
          : null;
      })
      .filter((item): item is NamedEmailAccount => item !== null);
    if (accounts.length > 0) return accounts;
  }
  if (!config['host'] && !config['user']) return [];
  return [normalizeEmailAccount(config, 'default')];
}

/** B4-5：所有未显式禁用的账户（按账户并行入站用） */
export function listEnabledEmailAccounts(
  accounts: readonly NamedEmailAccount[]
): NamedEmailAccount[] {
  return accounts.filter((account) => account.enabled !== false);
}

/** B4：按 activeAccountId/id/user 选择账户；显式指定未知账户 ⇒ null（fail-fast） */
export function selectEmailChannelAccount(
  accounts: readonly NamedEmailAccount[],
  accountId?: string | null
): NamedEmailAccount | null {
  if (accounts.length === 0) return null;
  const requested = accountId?.trim() ?? '';
  if (requested) {
    return (
      accounts.find(
        (account) => account.id === requested || account.user === requested
      ) ?? null
    );
  }
  return accounts.find((account) => account.enabled !== false) ?? accounts[0]!;
}

const accountStore = new Map<string, EmailAccount>();

export function registerEmailAccount(id: string, account: EmailAccount): void {
  accountStore.set(id, { ...account });
}

export function getEmailAccount(id: string): EmailAccount | undefined {
  return accountStore.get(id);
}

export function resolveEmailAccount(id: string): ResolvedEmailAccount | null {
  const account = accountStore.get(id);
  if (!account) return null;
  return {
    ...account,
    fromName: account.fromName || account.user.split('@')[0] || 'Liri',
    resolved: true,
  };
}

export function listEmailAccountIds(): string[] {
  return Array.from(accountStore.keys());
}

export function removeEmailAccount(id: string): boolean {
  return accountStore.delete(id);
}
