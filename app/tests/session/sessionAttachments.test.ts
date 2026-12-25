import { describe, expect, it } from 'bun:test';
import {
  copySessionAttachmentsForFork,
  findAttachmentOwnerIds,
  listSessionAttachments,
  normalizeAttachmentType,
  readSessionAttachments,
  removeSessionAttachment,
  SESSION_ATTACHMENT_PAYLOAD_MAX_BYTES,
  upsertSessionAttachment,
  validateAttachmentPayload,
} from '../../../packages/service/src/session/kernel/SessionAttachments';

describe('会话附件注册表（Codex thread_attachments 对齐）', () => {
  it('type/identityKey/payload 校验与大小上限', () => {
    expect(normalizeAttachmentType(' file ')).toBe('file');
    expect(() => normalizeAttachmentType('')).toThrow();
    expect(() => normalizeAttachmentType('bad type')).toThrow();
    expect(validateAttachmentPayload({ path: 'a.txt' })).toEqual({
      path: 'a.txt',
    });
    expect(() => validateAttachmentPayload([])).toThrow();
    expect(() => validateAttachmentPayload(null)).toThrow();
    expect(() =>
      validateAttachmentPayload({
        blob: 'x'.repeat(SESSION_ATTACHMENT_PAYLOAD_MAX_BYTES),
      })
    ).toThrow();
  });

  it('幂等 upsert、分页 cursor、删除幂等与损坏数据安全忽略', () => {
    const metadata: Record<string, unknown> = {};
    const first = upsertSessionAttachment(
      metadata,
      { type: 'file', identityKey: 'k1', payload: { path: 'a' } },
      100
    );
    expect(first.created).toBe(true);
    expect(first.attachment.createdAt).toBe(100);
    metadata.attachments = first.attachments;

    const updated = upsertSessionAttachment(
      metadata,
      { type: 'file', identityKey: 'k1', payload: { path: 'b' } },
      200
    );
    expect(updated.created).toBe(false);
    expect(updated.attachment.createdAt).toBe(100);
    expect(updated.attachment.updatedAt).toBe(200);
    expect(updated.attachments).toHaveLength(1);

    metadata.attachments = [
      ...updated.attachments,
      ...upsertSessionAttachment(
        metadata,
        { type: 'image', identityKey: 'k2', payload: { id: 'img' } },
        300
      ).attachments.filter((a) => a.identityKey === 'k2'),
      { bad: true },
    ];

    const page1 = listSessionAttachments(metadata, { limit: 1 });
    expect(page1.total).toBe(2);
    expect(page1.items.map((i) => i.identityKey)).toEqual(['k1']);
    expect(page1.nextCursor).toBeDefined();
    const page2 = listSessionAttachments(metadata, {
      limit: 1,
      cursor: page1.nextCursor,
    });
    expect(page2.items.map((i) => i.type)).toEqual(['image']);
    expect(page2.nextCursor).toBeUndefined();
    expect(
      listSessionAttachments(metadata, { type: 'file' }).items.map(
        (i) => i.identityKey
      )
    ).toEqual(['k1']);

    const removed = removeSessionAttachment(metadata, 'file', 'k1');
    expect(removed.removed).toBe(true);
    expect(removed.attachments.map((i) => i.identityKey)).toEqual(['k2']);
    const again = removeSessionAttachment(
      { attachments: removed.attachments },
      'file',
      'k1'
    );
    expect(again.removed).toBe(false);
    expect(again.attachments).toHaveLength(1);
    expect(readSessionAttachments({ attachments: [{ bad: true }] })).toEqual(
      []
    );
  });

  it('fork 复制附件成员并深拷贝 payload，无附件返回 undefined', () => {
    const upserted = upsertSessionAttachment(
      {},
      { type: 'file', identityKey: 'k1', payload: { nested: { path: 'a' } } },
      1
    );
    const copied = copySessionAttachmentsForFork({
      attachments: upserted.attachments,
    });
    expect(copied).toHaveLength(1);
    expect(copied![0]).toEqual(upserted.attachment);
    expect(copied![0].payload).not.toBe(upserted.attachment.payload);
    expect(copySessionAttachmentsForFork({})).toBeUndefined();
    expect(copySessionAttachmentsForFork({ attachments: [] })).toBeUndefined();
  });

  it('按 type+identityKey 反查 owner 会话（跨会话去重排序）', () => {
    const a = upsertSessionAttachment(
      {},
      { type: 'file', identityKey: 'same', payload: {} },
      1
    );
    const b = upsertSessionAttachment(
      {},
      { type: 'file', identityKey: 'other', payload: {} },
      1
    );
    const owners = findAttachmentOwnerIds(
      [
        { id: 's-b', metadata: { attachments: a.attachments } },
        { id: 's-a', metadata: { attachments: a.attachments } },
        { id: 's-c', metadata: { attachments: b.attachments } },
      ],
      'file',
      'same'
    );
    expect(owners).toEqual(['s-a', 's-b']);
  });
});
