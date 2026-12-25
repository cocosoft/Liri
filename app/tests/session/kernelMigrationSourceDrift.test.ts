/**
 * 写打开迁移期间旧代源文件发生变化 ⇒ fail-closed，不发布新代。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { defineSessionFormatMigration } from '@modules/session/kernel/SessionFormatChain';
import {
  SESSION_FORMAT_ERROR_KIND,
  SessionFormatUnsupportedError,
} from '@modules/session/contracts/sessionPersistenceContract';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-migration-drift-'));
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

describe('迁移源文件并发漂移', () => {
  test('迁移过程中旧代源文件被改写：抛出 sourceDrift，不发布目标代', async () => {
    const root = newRoot();
    const v1 = new JsonlSessionPersistence(join(root, 'kernel'), {
      currentGeneration: 1,
    });
    const writer = await v1.openForWrite('s-drift');
    await writer.append({
      type: 'turn/start',
      time: 1,
      data: { turn: 1 },
      schemaVersion: 1,
    });
    await writer.append({
      type: 'turn/end',
      time: 2,
      data: { turn: 1, finishReason: 'stop' },
      schemaVersion: 1,
    });
    await writer.close();
    const sessionDir = join(root, 'kernel', 's_s-drift');
    const oldEventsPath = join(sessionDir, 'events.jsonl');
    const oldRaw = readFileSync(oldEventsPath, 'utf-8');

    let mutated = false;
    const v2 = new JsonlSessionPersistence(join(root, 'kernel'), {
      currentGeneration: 2,
      migrations: [
        defineSessionFormatMigration({
          name: 'v1-to-v2-drift',
          fromGeneration: 1,
          toGeneration: 2,
          migrateEvent: (event) => {
            if (!mutated) {
              mutated = true;
              appendFileSync(oldEventsPath, '\n', 'utf-8');
            }
            return { ...event };
          },
        }),
      ],
    });
    let error: unknown;
    try {
      await v2.openForWrite('s-drift');
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(SessionFormatUnsupportedError);
    expect((error as SessionFormatUnsupportedError).kind).toBe(
      SESSION_FORMAT_ERROR_KIND.sourceDrift
    );
    expect(
      JSON.parse(readFileSync(join(sessionDir, 'format.json'), 'utf-8'))
        .generation
    ).toBe(1);
    expect(existsSync(join(sessionDir, 'events.v2.jsonl'))).toBe(false);
    // 原文件保留（包含外部追加内容），不被迁移覆盖
    expect(readFileSync(oldEventsPath, 'utf-8')).toBe(oldRaw + '\n');
    void writeFileSync;
  });
});
