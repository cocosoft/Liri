// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-03（真机 `session_mx750bpp9ba2bf2918`）：
 * `replaceMessages` 必须把给定消息集**写盘**，使压缩结果跨重启保持（而非只改内存）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import '@openliri/kernel';
import { FileSystemUnifiedStorage } from '@modules/session/storage/FileSystemUnifiedStorage';
import { StorageType } from '@modules/session/storage/UnifiedStorage';
import type { UnifiedMessage } from '@modules/session/types/UnifiedMessage';

const SID = 'session_replace_test';

function message(id: string, content: string): UnifiedMessage {
  return {
    id,
    sessionId: SID,
    type: 'user' as never,
    role: 'user' as never,
    content,
    timestamp: 1000,
  };
}

function storage(root: string): FileSystemUnifiedStorage {
  return new FileSystemUnifiedStorage({
    type: StorageType.FILESYSTEM,
    basePath: root,
    legacyRoots: [],
  });
}

describe('replaceMessages：压缩结果写盘并跨重启保持', () => {
  let root: string;

  beforeEach(() => {
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    root = join(tmpdir(), `replace-msgs-${tag}`);
    mkdirSync(join(root, SID), { recursive: true });
    writeFileSync(
      join(root, SID, 'session.json'),
      JSON.stringify({
        id: SID,
        type: 'chat',
        title: 't',
        createdAt: 1,
        updatedAt: 1,
        lastActivityAt: 1,
        status: 'active',
        metadata: {},
      }),
      'utf-8'
    );
    writeFileSync(
      join(root, SID, 'messages.jsonl'),
      [message('m1', '1'), message('m2', '2'), message('m3', '3')]
        .map((m) => JSON.stringify(m))
        .join('\n') + '\n',
      'utf-8'
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('写回后同实例与新实例（模拟重启）都只读到压缩后的消息集', async () => {
    const s1 = storage(root);
    await s1.initialize();
    expect((await s1.getMessages(SID)).map((m) => m.id)).toEqual([
      'm1',
      'm2',
      'm3',
    ]);

    await s1.replaceMessages(SID, [message('m3', '3')]);
    expect((await s1.getMessages(SID)).map((m) => m.id)).toEqual(['m3']);
    // session.json 的 totalMessages 必须同步（否则重启前列表读数仍是压缩前条数）
    const persisted = JSON.parse(
      readFileSync(join(root, SID, 'session.json'), 'utf-8')
    );
    expect(persisted.metadata.totalMessages).toBe(1);
    await s1.close();

    const s2 = storage(root);
    await s2.initialize();
    expect((await s2.getMessages(SID)).map((m) => m.id)).toEqual(['m3']);
    await s2.close();
  });
});
