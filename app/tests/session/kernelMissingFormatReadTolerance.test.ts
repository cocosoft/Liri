/**
 * 新会话只写 metadata sidecar 时，内核事件日志尚未初始化（无 format.json）。
 * 读路径必须把这类目录视作空会话，而不是 500；但已有事件文件却缺 format.json 仍须 fail-closed。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import {
  SESSION_FORMAT_ERROR_KIND,
  SESSION_FORMAT_GENERATION,
  SessionFormatUnsupportedError,
} from '@modules/session/contracts/sessionPersistenceContract';

const roots: string[] = [];

function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-missing-format-'));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  while (roots.length > 0) {
    try {
      rmSync(roots.pop()!, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  }
});

describe('内核读路径：metadata-only 新会话容忍 missing format.json', () => {
  test('stat / openReadOnly / list 均把仅有 metadata.json 的目录视作空会话', async () => {
    const root = newRoot();
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    const sessionId = 's-sidecar-only';
    const dir = join(root, 'kernel', `s_${encodeURIComponent(sessionId)}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'metadata.json'),
      JSON.stringify({
        schemaVersion: 1,
        sessionId,
        createdAt: 1,
        updatedAt: 1,
        metadata: {},
      }),
      'utf-8'
    );

    const stat = await port.stat(sessionId);
    expect(stat.generation).toBe(SESSION_FORMAT_GENERATION);
    expect(stat.lastSeq).toBe(0);
    expect(stat.sizeBytes).toBe(0);

    const reader = await port.openReadOnly(sessionId);
    const events: unknown[] = [];
    try {
      for await (const event of reader.readAll()) events.push(event);
    } finally {
      await reader.close();
    }
    expect(events).toEqual([]);

    const listed = await port.list();
    expect(listed.map((item) => item.sessionId)).toContain(sessionId);
  });

  test('已有事件日志却缺 format.json 仍按 missing-format fail-closed', async () => {
    const root = newRoot();
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    const sessionId = 's-broken';
    const dir = join(root, 'kernel', `s_${encodeURIComponent(sessionId)}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'events.v2.jsonl'), '', 'utf-8');

    try {
      await port.openReadOnly(sessionId);
      throw new Error('expected openReadOnly to reject');
    } catch (err) {
      expect(err).toBeInstanceOf(SessionFormatUnsupportedError);
      expect((err as SessionFormatUnsupportedError).kind).toBe(
        SESSION_FORMAT_ERROR_KIND.missingFormat
      );
    }

    try {
      await port.stat(sessionId);
      throw new Error('expected stat to reject');
    } catch (err) {
      expect(err).toBeInstanceOf(SessionFormatUnsupportedError);
      expect((err as SessionFormatUnsupportedError).kind).toBe(
        SESSION_FORMAT_ERROR_KIND.missingFormat
      );
    }
  });
});
