/**
 * EmailReader IMAP UID 语义：search 的 UID 数组必须以 UID 模式 fetch，
 * 正文 fetchOne 必须显式传 { uid: true }；inbox 仍按序列号范围读取。
 */
import { describe, expect, it } from 'bun:test';
import { EmailReader } from '@openliri/office/email/EmailReader';
import type { EmailConfigService } from '@openliri/office/email/EmailConfigService';
import type { EmailAccount } from '@openliri/office/mail/types';

const ACCOUNT: EmailAccount = {
  id: 'acc-1',
  provider: 'custom',
  authMethod: 'password',
  user: 'u@example.com',
  pass: 'secret',
  imapHost: 'imap.example.com',
  imapPort: 993,
};

function makeConfigService(): EmailConfigService {
  return {
    getAccounts: () => [ACCOUNT],
  } as unknown as EmailConfigService;
}

class FakeImapFlow {
  static instances: FakeImapFlow[] = [];
  static fetchUids: number[] = [42];
  static searchUids: number[] = [42];
  fetchCalls: Array<{
    range: unknown;
    query: unknown;
    options: unknown;
  }> = [];
  fetchOneCalls: Array<{ seq: unknown; query: unknown; options: unknown }> = [];
  searchCalls: Array<{ query: unknown; options: unknown }> = [];

  events: string[] = [];

  constructor(_config: unknown) {
    FakeImapFlow.instances.push(this);
  }

  async connect() {}
  async logout() {
    this.events.push('logout');
  }
  close() {
    this.events.push('close');
  }

  async messageFlagsAdd() {}
  async messageFlagsRemove() {}
  async messageDelete() {}

  async mailboxOpen(_folder: string) {
    return { exists: 3 };
  }

  async search(query: unknown, options: unknown) {
    this.searchCalls.push({ query, options });
    return [...FakeImapFlow.searchUids];
  }

  async *fetch(range: unknown, query: unknown, options?: unknown) {
    this.fetchCalls.push({ range, query, options });
    for (const uid of FakeImapFlow.fetchUids) {
      yield {
        uid,
        envelope: {
          from: [{ address: 'sender@example.com' }],
          subject: `邮件-${uid}`,
          messageId: `m-${uid}`,
          date: new Date('2026-01-01T00:00:00Z'),
        },
        bodyStructure: { type: 'text/plain', part: '1' },
      };
    }
  }

  async fetchOne(seq: unknown, query: unknown, options?: unknown) {
    this.fetchOneCalls.push({ seq, query, options });
    const uidMode =
      typeof options === 'object' &&
      options !== null &&
      (options as { uid?: boolean }).uid === true;
    // 与 imapflow@1.7.8 真实返回一致：Map<string, Buffer>
    return {
      bodyParts: uidMode
        ? new Map([['1', Buffer.from('hello body')]])
        : new Map(),
    };
  }
}

function makeReader(): EmailReader {
  FakeImapFlow.instances = [];
  FakeImapFlow.fetchUids = [42];
  FakeImapFlow.searchUids = [42];
  return new EmailReader(makeConfigService(), async () => ({
    ImapFlow: FakeImapFlow,
  }));
}

describe('EmailReader IMAP UID 语义', () => {
  it('search：UID 列表以 UID 模式 fetch，正文 fetchOne 显式 uid', async () => {
    const reader = makeReader();
    const mails = await reader.search('hello', 10);
    expect(mails).toHaveLength(1);
    expect(mails[0]!.snippet).toBe('hello body');

    const instance = FakeImapFlow.instances[0]!;
    expect(instance.searchCalls[0]!.query).toEqual({
      text: 'hello',
      seq: '1:3',
    });
    expect(instance.searchCalls[0]!.options).toEqual({ uid: true });
    expect(instance.fetchCalls[0]!.range).toEqual([42]);
    expect(instance.fetchCalls[0]!.options).toEqual({ uid: true });
    expect(instance.fetchOneCalls[0]!.seq).toBe(42);
    expect(instance.fetchOneCalls[0]!.options).toEqual({ uid: true });
  });

  it('收件箱/搜索结果按最新在前返回', async () => {
    const reader = makeReader();
    FakeImapFlow.fetchUids = [10, 11];
    const inbox = await reader.inbox(2);
    expect(inbox.map((m) => m.uid)).toEqual([11, 10]);

    FakeImapFlow.searchUids = [20, 21];
    FakeImapFlow.fetchUids = [20, 21];
    const searched = await reader.search('hello', 10);
    expect(searched.map((m) => m.uid)).toEqual([21, 20]);
  });

  it('markRead/deleteMessage：先 logout 再 close 结束 IMAP 会话', async () => {
    const reader = makeReader();
    await reader.markRead(42, true);
    expect(FakeImapFlow.instances[0]!.events).toEqual(['logout', 'close']);

    await reader.deleteMessage(43);
    expect(FakeImapFlow.instances[1]!.events).toEqual(['logout', 'close']);
  });

  it('inbox：仍按序列号范围 fetch，正文 fetchOne 显式 uid', async () => {
    const reader = makeReader();
    const mails = await reader.inbox(2);
    expect(mails).toHaveLength(1);
    expect(mails[0]!.snippet).toBe('hello body');

    const instance = FakeImapFlow.instances[0]!;
    expect(instance.fetchCalls[0]!.range).toEqual({ start: 2, end: 3 });
    expect(instance.fetchCalls[0]!.options).toBeUndefined();
    expect(instance.fetchOneCalls[0]!.options).toEqual({ uid: true });
  });
});
