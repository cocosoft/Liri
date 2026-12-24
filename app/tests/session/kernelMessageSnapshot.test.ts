import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  SessionMessageSnapshotStore,
  type SessionMessageSnapshotIdentity,
} from '@modules/session/kernel/SessionMessageSnapshot';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-message-snapshot-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  while (roots.length > 0) {
    const dir = roots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  }
});

const identity: SessionMessageSnapshotIdentity = {
  formatGeneration: 1,
  lastSeq: 42,
  sizeBytes: 4096,
  overlayFingerprint: 'overlay-v1',
};

describe('SessionMessageSnapshotStore', () => {
  test('save 后同 identity load 返回等价消息', async () => {
    const store = new SessionMessageSnapshotStore(newRoot());
    const messages = [
      { id: 'u1', role: 'user', content: 'hi', timestamp: 1 },
      {
        id: 'a1',
        role: 'assistant',
        content: 'hello',
        timestamp: 2,
        blocks: [{ id: 'b1', type: 'text', content: 'hello' }],
      },
    ];
    await store.save('s1', identity, messages);
    const loaded = await store.load('s1', identity);
    expect(loaded).toEqual(messages);
    expect(loaded).not.toBe(messages);
  });

  test('不同 formatGeneration/lastSeq/sizeBytes/overlayFingerprint 返回 null', async () => {
    const store = new SessionMessageSnapshotStore(newRoot());
    await store.save('s1', identity, [{ id: 'm1' }]);
    const variants: SessionMessageSnapshotIdentity[] = [
      { ...identity, formatGeneration: 2 },
      { ...identity, lastSeq: 43 },
      { ...identity, sizeBytes: 4097 },
      { ...identity, overlayFingerprint: 'overlay-v2' },
    ];
    for (const variant of variants) {
      expect(await store.load('s1', variant)).toBeNull();
    }
    expect(await store.load('s2', identity)).toBeNull();
  });

  test('损坏 JSON 与 checksum 不符返回 null 且不抛异常', async () => {
    const root = newRoot();
    const store = new SessionMessageSnapshotStore(root);
    await store.save('s1', identity, [{ id: 'm1', content: 'ok' }]);
    const file = join(root, 's_s1', '.messages.v1.json');
    const original = readFileSync(file, 'utf-8');
    writeFileSync(file, '{not-json', 'utf-8');
    expect(await store.load('s1', identity)).toBeNull();
    const parsed = JSON.parse(original) as {
      messages: Array<{ content?: string }>;
    };
    parsed.messages[0].content = 'tampered';
    writeFileSync(file, JSON.stringify(parsed), 'utf-8');
    expect(await store.load('s1', identity)).toBeNull();
  });

  test('合法 JSON 但非对象（null/数组）按损坏处理并返回 null', async () => {
    const root = newRoot();
    const store = new SessionMessageSnapshotStore(root);
    await store.save('s1', identity, [{ id: 'm1' }]);
    const file = join(root, 's_s1', '.messages.v1.json');
    writeFileSync(file, 'null', 'utf-8');
    expect(await store.load('s1', identity)).toBeNull();
    writeFileSync(file, '[]', 'utf-8');
    expect(await store.load('s1', identity)).toBeNull();
  });

  test('remove 后 load 返回 null', async () => {
    const store = new SessionMessageSnapshotStore(newRoot());
    await store.save('s1', identity, [{ id: 'm1' }]);
    await store.remove('s1');
    expect(await store.load('s1', identity)).toBeNull();
  });

  test('save/load 不修改调用方消息数组', async () => {
    const store = new SessionMessageSnapshotStore(newRoot());
    const messages = [
      {
        id: 'm1',
        role: 'assistant',
        content: '',
        timestamp: 1,
        blocks: [{ id: 'b1', type: 'text', content: 'x' }],
      },
    ];
    const snapshot = JSON.stringify(messages);
    await store.save('s1', identity, messages);
    const loaded = (await store.load('s1', identity)) as typeof messages;
    loaded[0].content = 'changed';
    (loaded[0].blocks[0] as { content: string }).content = 'changed';
    expect(JSON.stringify(messages)).toBe(snapshot);
  });
});
