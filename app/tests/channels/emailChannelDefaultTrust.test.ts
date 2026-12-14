/**
 * EmailChannel 默认信任收紧（B1）
 *
 * 约束三点：
 *   1. 默认 dmPolicy = 'allowlist'（不再 'open'）；
 *   2. resolveSender 以发件人地址（from）作为 userId/displayName，不是 to；
 *   3. isApproved 不再硬编码 true，按 allowFrom 白名单判定（默认空 ⇒ 不批准）。
 *
 * 边界（如实）：resolveSender 当前无运行时调用方，本文件直接调用 security 适配器验证契约。
 */
import { describe, expect, it } from 'bun:test';
import { createEmailChannel } from '@modules/channels/email/EmailChannel';
import type { MessageContext } from '@modules/channels/types';

function makeCtx(senderId: string): MessageContext {
  return {
    channelId: 'email',
    senderId,
    messageId: 'msg-1',
    messageType: 'text',
    content: 'hello',
    timestamp: Date.now(),
    isDirectMessage: true,
    rawPayload: {},
  };
}

describe('EmailChannel 默认信任收紧（B1）', () => {
  it('默认 dmPolicy 为 allowlist（不再 open）', () => {
    const ch = createEmailChannel();
    expect(ch.security.dmPolicy).toBe('allowlist');
  });

  it('resolveSender 取发件人地址（from）为 userId/displayName，不是 to', async () => {
    const ch = createEmailChannel();
    const resolved = await ch.security.resolveSender({
      from: 'sender@example.com',
      to: 'recipient@example.com',
    });
    expect(resolved.userId).toBe('sender@example.com');
    expect(resolved.displayName).toBe('sender@example.com');
    expect(resolved.isApproved).toBe(false);
  });

  it('缺少 from 时回退 unknown 且不批准', async () => {
    const ch = createEmailChannel();
    const resolved = await ch.security.resolveSender({
      to: 'recipient@example.com',
    });
    expect(resolved.userId).toBe('unknown');
    expect(resolved.isApproved).toBe(false);
  });

  it('白名单内发件人放行，白名单外发件人拒绝（即使 to 命中白名单）', async () => {
    const ch = createEmailChannel();
    ch.security.allowFrom = ['allowed@example.com'];

    const allowed = await ch.security.resolveSender({
      from: 'allowed@example.com',
    });
    expect(allowed.isApproved).toBe(true);

    const caseInsensitive = await ch.security.resolveSender({
      from: 'Allowed@Example.com',
    });
    expect(caseInsensitive.isApproved).toBe(true);

    const denied = await ch.security.resolveSender({
      from: 'intruder@example.com',
      to: 'allowed@example.com',
    });
    expect(denied.userId).toBe('intruder@example.com');
    expect(denied.isApproved).toBe(false);
  });

  it('通配 allowFrom=* 时放行', async () => {
    const ch = createEmailChannel();
    ch.security.allowFrom = ['*'];
    const resolved = await ch.security.resolveSender({
      from: 'anyone@example.com',
    });
    expect(resolved.isApproved).toBe(true);
  });

  it('authorizeMessage：默认 allowlist + 空 allowFrom ⇒ 拒绝；命中白名单 ⇒ 放行', async () => {
    const ch = createEmailChannel();
    const ctx = makeCtx('sender@example.com');
    expect((await ch.security.authorizeMessage(ctx)).allowed).toBe(false);

    ch.security.allowFrom = ['sender@example.com'];
    expect((await ch.security.authorizeMessage(ctx)).allowed).toBe(true);
  });
});
