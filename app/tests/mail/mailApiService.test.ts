/**
 * A6-1-2a：mail 域领域服务（@openliri/office/mail/api/mailApiService）单测
 *
 * 通过 MailApiDeps 注入 fake EmailTool / 加密 / 落盘目录，覆盖：
 * 配置保存（校验/连通性失败/成功）、脱敏读取、清除、发送与已发送记录、
 * 读标记、搜索、删除归档、刷新、收件箱、已发送列表。
 */
import { describe, expect, it } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  deleteMailByUid,
  deleteMailConfig,
  listMailInbox,
  listSentMails,
  markMailReadByUid,
  readMailConfig,
  refreshMailInbox,
  saveMailConfig,
  searchMail,
  sendMailFromApi,
  type MailApiDeps,
  type MailEmailToolLike,
} from '@openliri/office/mail/api/mailApiService';
import type { EmailAccount, EmailConfig } from '@openliri/office/mail/types';
import { EmailConfigService } from '@openliri/office/email/EmailConfigService';

function makeFakeTool(overrides: Partial<MailEmailToolLike> = {}) {
  const state: {
    loaded: number;
    savedConfig: EmailConfig | null;
    accounts: EmailAccount[];
    markRead: Array<{ uid: number; read: boolean }>;
    deleted: number[];
    sentArgs: unknown[];
    sentMails: unknown[];
    inboxLimit: number | null;
    searchLimit: number | null;
  } = {
    loaded: 0,
    savedConfig: null,
    accounts: [],
    markRead: [],
    deleted: [],
    sentArgs: [],
    sentMails: [],
    inboxLimit: null,
    searchLimit: null,
  };

  const tool: MailEmailToolLike = {
    configService: {
      async load(): Promise<EmailConfig> {
        state.loaded++;
        return { accounts: [...state.accounts] };
      },
      async save(config: EmailConfig): Promise<void> {
        state.savedConfig = config;
        state.accounts = [...config.accounts];
      },
    },
    getAccounts: () => [...state.accounts],
    async config(account: EmailAccount): Promise<void> {
      state.accounts.push(account);
    },
    async testConnection() {
      return { ok: true };
    },
    reader: {
      async markRead(uid: number, read: boolean): Promise<void> {
        state.markRead.push({ uid, read });
      },
      async deleteMessage(uid: number): Promise<void> {
        state.deleted.push(uid);
      },
    },
    async search(_query: string, limit?: number) {
      state.searchLimit = limit ?? null;
      return state.sentMails;
    },
    async inbox(limit?: number) {
      state.inboxLimit = limit ?? 20;
      return state.inboxLimit === 5
        ? [1, 2]
        : Array.from({ length: state.inboxLimit }, (_, i) => i);
    },
    async send(args) {
      state.sentArgs.push(args);
      return {
        messageId: 'mid-1',
        accepted: ['a@x.com'],
        rejected: [],
      };
    },
    ...overrides,
  };
  return { tool, state };
}

function makeDeps(overrides: Partial<MailApiDeps> = {}): {
  deps: MailApiDeps;
  toolState: ReturnType<typeof makeFakeTool>['state'];
  encrypted: string[];
  recorded: Array<{ to: string; subject: string; messageId?: string }>;
} {
  const fake = makeFakeTool();
  const encrypted: string[] = [];
  const recorded: Array<{ to: string; subject: string; messageId?: string }> =
    [];
  const deps: MailApiDeps = {
    createEmailTool: () => fake.tool,
    encryptPassword: (plain: string) => {
      encrypted.push(plain);
      return `enc(${plain})`;
    },
    officeHome: () => '/tmp/fake-home',
    recordSentMail: (entry) => {
      recorded.push(entry);
    },
    getSentMails: () => [
      {
        messageId: 'm1',
        to: 'b@y.com',
        subject: 'hi',
        sentAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    ...overrides,
  };
  return { deps, toolState: fake.state, encrypted, recorded };
}

describe('A6-1-2a mailApiService', () => {
  it('saveMailConfig：邮箱格式非法 / 密码为空 ⇒ 400 语义错误结果', async () => {
    const { deps } = makeDeps();
    const badEmail = await saveMailConfig({ emailAddress: 'not-mail' }, deps);
    expect(badEmail).toEqual({
      ok: false,
      reason: 'invalid-email',
      message: '邮箱地址格式不正确',
    });
    const noPass = await saveMailConfig(
      { emailAddress: 'a@x.com', password: '' },
      deps
    );
    expect(noPass).toEqual({
      ok: false,
      reason: 'missing-password',
      message: '密码不能为空',
    });
  });

  it('saveMailConfig：IMAP 连通性失败 ⇒ connection-test-failed（带原因）', async () => {
    const fake = makeFakeTool({
      testConnection: async () => {
        throw new Error('login refused');
      },
    });
    const { deps } = makeDeps({ createEmailTool: () => fake.tool });
    const outcome = await saveMailConfig(
      { emailAddress: 'a@x.com', password: 'secret' },
      deps
    );
    expect(outcome).toEqual({
      ok: false,
      reason: 'connection-test-failed',
      message: '连接测试失败：login refused',
    });
    expect(fake.state.loaded).toBe(0);
  });

  it('saveMailConfig：默认值填充 + 连通性通过后用密文落盘', async () => {
    const { deps, toolState, encrypted } = makeDeps();
    const outcome = await saveMailConfig(
      { emailAddress: 'a@x.com', password: 'secret' },
      deps
    );
    expect(outcome).toEqual({ ok: true, accountCount: 1 });
    expect(encrypted).toEqual(['secret']);
    expect(toolState.accounts.length).toBe(1);
    const account = toolState.accounts[0]!;
    expect(account.provider).toBe('gmail');
    expect(account.smtpHost).toBe('smtp.gmail.com');
    expect(account.smtpPort).toBe(587);
    expect(account.imapHost).toBe('imap.gmail.com');
    expect(account.imapPort).toBe(993);
    expect(account.pass).toBe('enc(secret)');
  });

  it('saveMailConfig：outlook / custom 默认值、显式主机优先与单账户覆盖', async () => {
    const { deps, toolState } = makeDeps();
    toolState.accounts = [
      {
        id: 'old',
        provider: 'custom',
        authMethod: 'password',
        user: 'old@x.com',
      },
    ];
    // outlook 未传 smtpHost 时也必须使用 Office 365 默认主机，不能落入 Gmail 分支
    const legacy = await saveMailConfig(
      {
        emailAddress: 'o@x.com',
        password: 'p',
        provider: 'outlook',
      },
      deps
    );
    expect(legacy).toEqual({ ok: true, accountCount: 1 });
    expect(toolState.accounts).toHaveLength(1);
    expect(toolState.accounts[0]!.user).toBe('o@x.com');
    expect(toolState.accounts[0]!.smtpHost).toBe('smtp.office365.com');
    expect(toolState.accounts[0]!.smtpPort).toBe(587);
    expect(toolState.accounts[0]!.imapHost).toBe('outlook.office365.com');
    expect(toolState.accounts[0]!.imapPort).toBe(993);
    // 单账户覆盖：直接 save 最新账户列表，不存在“先写空再追加”的中间态
    expect(toolState.savedConfig?.accounts).toHaveLength(1);
    expect(toolState.savedConfig?.accounts[0]!.user).toBe('o@x.com');

    // gmail 显式 host/port 优先于默认值
    const gmail = makeDeps();
    await saveMailConfig(
      {
        emailAddress: 'g@x.com',
        password: 'p',
        provider: 'gmail',
        smtpHost: 'smtp.proxy.example',
        smtpPort: 2525,
      },
      gmail.deps
    );
    expect(gmail.toolState.accounts[0]!.smtpHost).toBe('smtp.proxy.example');
    expect(gmail.toolState.accounts[0]!.smtpPort).toBe(2525);
    expect(gmail.toolState.accounts[0]!.imapHost).toBe('imap.gmail.com');

    const custom = makeDeps();
    await saveMailConfig(
      {
        emailAddress: 'c@x.com',
        password: 'p',
        provider: 'custom',
        smtpHost: 'smtp.c.com',
        imapHost: 'imap.c.com',
      },
      custom.deps
    );
    expect(custom.toolState.accounts[0]!.smtpPort).toBe(587);
    expect(custom.toolState.accounts[0]!.imapPort).toBe(993);

    // 非整数/越界端口不得写入配置，回退默认端口
    const invalidPort = makeDeps();
    await saveMailConfig(
      {
        emailAddress: 'p@x.com',
        password: 'p',
        provider: 'custom',
        smtpHost: 'smtp.c.com',
        smtpPort: 70000,
        imapHost: 'imap.c.com',
        imapPort: 587.5,
      },
      invalidPort.deps
    );
    expect(invalidPort.toolState.accounts[0]!.smtpPort).toBe(587);
    expect(invalidPort.toolState.accounts[0]!.imapPort).toBe(993);

    const negativePort = makeDeps();
    await saveMailConfig(
      {
        emailAddress: 'n@x.com',
        password: 'p',
        provider: 'custom',
        smtpHost: 'smtp.c.com',
        smtpPort: -1,
        imapHost: 'imap.c.com',
        imapPort: 0,
      },
      negativePort.deps
    );
    expect(negativePort.toolState.accounts[0]!.smtpPort).toBe(587);
    expect(negativePort.toolState.accounts[0]!.imapPort).toBe(993);
  });

  it('saveMailConfig：真实 EmailConfigService 连续保存仅保留最新账户', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'office-mail-real-'));
    const prevHome = process.env.LIRI_HOME;
    process.env.LIRI_HOME = home;
    const makeRealTool = (): MailEmailToolLike => {
      const svc = new EmailConfigService();
      return {
        configService: svc,
        getAccounts: () => svc.getAccounts(),
        config: async (account: EmailAccount) => {
          await svc.addAccount(account);
        },
        testConnection: async () => ({ ok: true }),
        reader: {
          async markRead() {},
          async deleteMessage() {},
        },
        async search() {
          return [];
        },
        async inbox() {
          return [];
        },
        async send() {
          return { messageId: '', accepted: [], rejected: [] };
        },
      };
    };
    const deps: MailApiDeps = {
      createEmailTool: makeRealTool,
      encryptPassword: (plain) => `enc(${plain})`,
      officeHome: () => home,
      recordSentMail: () => {},
      getSentMails: () => [],
    };
    try {
      const first = await saveMailConfig(
        { emailAddress: 'a@x.com', password: 'p1', provider: 'gmail' },
        deps
      );
      expect(first).toEqual({ ok: true, accountCount: 1 });
      const second = await saveMailConfig(
        { emailAddress: 'b@x.com', password: 'p2', provider: 'gmail' },
        deps
      );
      expect(second).toEqual({ ok: true, accountCount: 1 });

      const cfgPath = path.join(home, 'office', 'config', 'email.json');
      const accounts = (
        JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as EmailConfig
      ).accounts;
      expect(accounts).toHaveLength(1);
      expect(accounts[0]!.user).toBe('b@x.com');
      expect(accounts[0]!.pass).toBe('enc(p2)');

      await saveMailConfig(
        { emailAddress: 'o@x.com', password: 'p3', provider: 'outlook' },
        deps
      );
      const afterOutlook = (
        JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as EmailConfig
      ).accounts;
      expect(afterOutlook).toHaveLength(1);
      expect(afterOutlook[0]!.user).toBe('o@x.com');
      expect(afterOutlook[0]!.smtpHost).toBe('smtp.office365.com');
      expect(afterOutlook[0]!.imapHost).toBe('outlook.office365.com');
    } finally {
      if (prevHome === undefined) delete process.env.LIRI_HOME;
      else process.env.LIRI_HOME = prevHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('saveMailConfig（B4-3）：带 accountId 时按多账户 upsert 保留其它账户', async () => {
    const { deps, toolState } = makeDeps();
    toolState.accounts = [
      {
        id: 'acc-1',
        provider: 'custom',
        authMethod: 'password',
        user: 'one@x.com',
        smtpHost: 'smtp.one.com',
      },
    ];
    const saved = await saveMailConfig(
      {
        accountId: 'acc-2',
        emailAddress: 'two@x.com',
        password: 'p2',
        provider: 'custom',
        smtpHost: 'smtp.two.com',
        imapHost: 'imap.two.com',
      },
      deps
    );
    expect(saved).toEqual({ ok: true, accountCount: 2 });
    expect(toolState.accounts.map((a) => a.id)).toEqual(['acc-1', 'acc-2']);
    expect(toolState.accounts[1]!.pass).toBe('enc(p2)');

    // 同 id 再次保存 ⇒ 更新而非追加
    const updated = await saveMailConfig(
      {
        accountId: 'acc-2',
        emailAddress: 'two@x.com',
        password: 'p3',
        provider: 'custom',
        smtpHost: 'smtp.two.com',
        imapHost: 'imap.two.com',
      },
      deps
    );
    expect(updated).toEqual({ ok: true, accountCount: 2 });
    expect(toolState.accounts).toHaveLength(2);
    expect(toolState.accounts[1]!.pass).toBe('enc(p3)');
  });

  it('listMailInbox / searchMail：非法 limit 归一化为默认 20', async () => {
    const { deps, toolState } = makeDeps();
    await listMailInbox(-5, deps);
    expect(toolState.inboxLimit).toBe(20);
    await listMailInbox(Number.NaN, deps);
    expect(toolState.inboxLimit).toBe(20);
    await listMailInbox(5, deps);
    expect(toolState.inboxLimit).toBe(5);

    await searchMail('x', -1, deps);
    expect(toolState.searchLimit).toBe(20);
    await searchMail('x', 15, deps);
    expect(toolState.searchLimit).toBe(15);
  });

  it('readMailConfig：返回连接字段但不泄露密码', async () => {
    const { deps, toolState } = makeDeps();
    toolState.accounts = [
      {
        id: 'a1',
        provider: 'custom',
        authMethod: 'password',
        user: 'a@x.com',
        pass: 'cipher',
        smtpHost: 'smtp.x.com',
        smtpPort: 587,
        imapHost: 'imap.x.com',
        imapPort: 143,
      },
    ];
    const accounts = await readMailConfig(deps);
    expect(accounts).toEqual([
      {
        provider: 'custom',
        user: 'a@x.com',
        authMethod: 'password',
        smtpHost: 'smtp.x.com',
        smtpPort: 587,
        imapHost: 'imap.x.com',
        imapPort: 143,
      },
    ]);
    expect(JSON.stringify(accounts)).not.toContain('cipher');
    expect(toolState.loaded).toBe(1);
  });

  it('deleteMailConfig：删除 office/config/email.json 与 sent.json', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'office-mail-'));
    const officeDir = path.join(home, 'office');
    const configDir = path.join(officeDir, 'config');
    fs.mkdirSync(configDir, { recursive: true });
    const configPath = path.join(configDir, 'email.json');
    const sentPath = path.join(officeDir, 'sent.json');
    fs.writeFileSync(configPath, '{}');
    fs.writeFileSync(sentPath, '[]');

    const { deps } = makeDeps({ officeHome: () => home });
    await deleteMailConfig(deps);
    expect(fs.existsSync(configPath)).toBe(false);
    expect(fs.existsSync(sentPath)).toBe(false);
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('sendMailFromApi：缺必填 ⇒ 400 语义；成功发送并记录已发送', async () => {
    const { deps, toolState, recorded } = makeDeps();
    const invalid = await sendMailFromApi({ subject: 's' }, deps);
    expect(invalid).toEqual({
      ok: false,
      reason: 'missing-fields',
      message: '收件人、主题、正文不能为空',
    });

    const ok = await sendMailFromApi(
      {
        to: 'a@x.com, b@y.com',
        subject: '主题',
        body: '正文',
        attachments: [{ path: '/tmp/a.pdf' }],
      },
      deps
    );
    expect(ok).toEqual({
      ok: true,
      result: { messageId: 'mid-1', accepted: ['a@x.com'], rejected: [] },
    });
    expect(toolState.sentArgs).toEqual([
      {
        to: ['a@x.com', 'b@y.com'],
        subject: '主题',
        body: '正文',
        attachments: [{ path: '/tmp/a.pdf' }],
      },
    ]);
    expect(recorded).toEqual([
      { to: 'a@x.com, b@y.com', subject: '主题', messageId: 'mid-1' },
    ]);
  });

  it('sendMailFromApi：空数组收件人/纯空白主题正文被拦截且不发送', async () => {
    const cases: Array<Record<string, unknown>> = [
      { to: [], subject: 's', body: 'b' },
      { to: ['   '], subject: 's', body: 'b' },
      { to: 'a@x.com', subject: '   ', body: 'b' },
      { to: 'a@x.com', subject: 's', body: '   ' },
    ];
    for (const body of cases) {
      const { deps, toolState } = makeDeps();
      const res = await sendMailFromApi(body, deps);
      expect(res).toEqual({
        ok: false,
        reason: 'missing-fields',
        message: '收件人、主题、正文不能为空',
      });
      expect(toolState.sentArgs).toHaveLength(0);
    }
  });

  it('sendMailFromApi：cc/htmlBody/accountId 透传给 EmailTool.send（B3/B4）', async () => {
    const { deps, toolState } = makeDeps();
    const res = await sendMailFromApi(
      {
        to: 'a@x.com',
        subject: '主题',
        body: '正文',
        cc: 'c@x.com, d@x.com',
        htmlBody: '<p>正文</p>',
        accountId: 'acc-2',
      },
      deps
    );
    expect(res.ok).toBe(true);
    expect(toolState.sentArgs).toEqual([
      {
        to: ['a@x.com'],
        subject: '主题',
        body: '正文',
        attachments: undefined,
        cc: ['c@x.com', 'd@x.com'],
        htmlBody: '<p>正文</p>',
        accountId: 'acc-2',
      },
    ]);
  });

  it('sendMailFromApi：已发送记录写入失败不阻断发送结果（G-8）', async () => {
    const { deps } = makeDeps({
      recordSentMail: () => {
        throw new Error('disk full');
      },
    });
    const res = await sendMailFromApi(
      { to: 'a@x.com', subject: 's', body: 'b' },
      deps
    );
    expect(res.ok).toBe(true);
  });

  it('读标记 / 搜索 / 删除 / 刷新 / 收件箱 / 已发送列表', async () => {
    const { deps, toolState } = makeDeps();
    await markMailReadByUid(7, true, deps);
    expect(toolState.markRead).toEqual([{ uid: 7, read: true }]);

    await deleteMailByUid(9, deps);
    expect(toolState.deleted).toEqual([9]);
    expect(toolState.markRead).toEqual([{ uid: 7, read: true }]);

    await searchMail('invoice', 15, deps);
    const inbox5 = await listMailInbox(5, deps);
    expect(toolState.inboxLimit).toBe(5);
    expect(inbox5.length).toBe(2);

    const refreshed = await refreshMailInbox(deps);
    expect(toolState.inboxLimit).toBe(20);
    expect(refreshed).toBe(20);

    const sent = await listSentMails(deps);
    expect(sent.length).toBe(1);
    expect(sent[0]!.messageId).toBe('m1');
    expect(sent[0] as unknown).toMatchObject({
      from: 'b@y.com',
      date: '2026-01-01T00:00:00.000Z',
    });
  });
});
