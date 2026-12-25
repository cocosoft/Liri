/**
 * Task 19：只读迁移单飞/源变化失效、format manifest 校验与旧会话收口报告。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { defineSessionFormatMigration } from '@modules/session/kernel/SessionFormatChain';
import { sessionFormatManifestChecksum } from '@modules/session/kernel/SessionFormatManifest';
import { SessionFormatUnsupportedError } from '@modules/session/contracts/sessionPersistenceContract';
import { buildLegacySessionUsageReport } from '@modules/session/storage/LegacySessionUsageReport';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-migration-pipeline-'));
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

async function writeV1(root: string) {
  const port = new JsonlSessionPersistence(join(root, 'kernel'), {
    currentGeneration: 1,
  });
  const writer = await port.openForWrite('s-fmt');
  await writer.append({
    type: 'turn/start',
    time: 1,
    data: { turn: 1 },
    schemaVersion: 1,
  });
  await writer.append({
    type: 'user/message',
    time: 2,
    data: { content: 'hello', messageId: 'u1' },
    schemaVersion: 1,
  });
  await writer.append({
    type: 'turn/end',
    time: 3,
    data: { turn: 1, finishReason: 'stop' },
    schemaVersion: 1,
  });
  await writer.close();
  return join(root, 'kernel', 's_s-fmt');
}

describe('Task 19 迁移管线与 manifest', () => {
  test('并发只读迁移单飞；源文件变化后缓存失效并重新准备', async () => {
    const root = newRoot();
    const sessionDir = await writeV1(root);
    let migratedEventCalls = 0;
    const portV2 = new JsonlSessionPersistence(join(root, 'kernel'), {
      currentGeneration: 2,
      migrations: [
        defineSessionFormatMigration({
          name: 'v1-to-v2-count',
          fromGeneration: 1,
          toGeneration: 2,
          migrateEvent: (event) => {
            migratedEventCalls += 1;
            return { ...event };
          },
        }),
      ],
    });
    const readAll = async (): Promise<number[]> => {
      const reader = await portV2.openReadOnly('s-fmt');
      const out: number[] = [];
      for await (const e of reader.readAll()) out.push(e.seq);
      await reader.close();
      return out;
    };
    const [a, b] = await Promise.all([readAll(), readAll()]);
    expect(a).toEqual([1, 2, 3]);
    expect(b).toEqual([1, 2, 3]);
    expect(migratedEventCalls).toBe(3);

    // 旧代源文件追加事件 ⇒ stat 签名变化，下一次只读重新迁移并看到新事件
    appendFileSync(
      join(sessionDir, 'events.jsonl'),
      `${JSON.stringify({
        type: 'user/message',
        schemaVersion: 1,
        seq: 4,
        time: 4,
        sessionId: 's-fmt',
        data: { content: 'more', messageId: 'u2' },
      })}\n`,
      'utf-8'
    );
    expect(await readAll()).toEqual([1, 2, 3, 4]);
    expect(migratedEventCalls).toBe(7);
  });

  test('迁移失败 rejection 被处理且下次可重新尝试', async () => {
    const root = newRoot();
    const sessionDir = await writeV1(root);
    const eventsPath = join(sessionDir, 'events.jsonl');
    const goodRaw = readFileSync(eventsPath, 'utf-8');
    writeFileSync(eventsPath, 'not-json\n', 'utf-8');
    const portV2 = new JsonlSessionPersistence(join(root, 'kernel'), {
      currentGeneration: 2,
      migrations: [
        defineSessionFormatMigration({
          name: 'v1-to-v2-fail',
          fromGeneration: 1,
          toGeneration: 2,
          migrateEvent: (event) => ({ ...event }),
        }),
      ],
    });
    await expect(portV2.openReadOnly('s-fmt')).rejects.toBeDefined();
    writeFileSync(eventsPath, goodRaw, 'utf-8');
    const reader = await portV2.openReadOnly('s-fmt');
    const seqs: number[] = [];
    for await (const e of reader.readAll()) seqs.push(e.seq);
    await reader.close();
    expect(seqs).toEqual([1, 2, 3]);
  });

  test('manifest：无 manifest 兼容，有效通过，篡改校验失败', async () => {
    const root = newRoot();
    const sessionDir = await writeV1(root);
    const port = new JsonlSessionPersistence(join(root, 'kernel'), {
      currentGeneration: 1,
    });
    const baseline = await port.verifyFormat('s-fmt');
    expect(baseline.eventCount).toBe(3);
    expect(baseline.lastSeq).toBe(3);

    const formatPath = join(sessionDir, 'format.json');
    const generation = JSON.parse(readFileSync(formatPath, 'utf-8')).generation;
    writeFileSync(
      formatPath,
      JSON.stringify({
        generation,
        lastSeq: 3,
        eventCount: 3,
        checksum: sessionFormatManifestChecksum(generation, 3, 3),
      }),
      'utf-8'
    );
    await expect(port.verifyFormat('s-fmt')).resolves.toMatchObject({
      eventCount: 3,
      lastSeq: 3,
    });

    writeFileSync(
      formatPath,
      JSON.stringify({
        generation,
        lastSeq: 3,
        eventCount: 3,
        checksum: 'tampered',
      }),
      'utf-8'
    );
    await expect(port.verifyFormat('s-fmt')).rejects.toBeInstanceOf(
      SessionFormatUnsupportedError
    );
  });

  test('旧会话收口报告只读统计，不修改目录', async () => {
    const root = newRoot();
    const sessionsRoot = join(root, 'sessions');
    mkdirSync(join(sessionsRoot, 'hashA', 'session_a'), { recursive: true });
    mkdirSync(join(sessionsRoot, 'hashA', 'session_b'), { recursive: true });
    writeFileSync(
      join(sessionsRoot, 'hashA', 'session_a', 'events.jsonl'),
      '{}\n',
      'utf-8'
    );
    writeFileSync(
      join(sessionsRoot, 'hashA', 'session_a', 'messages.jsonl'),
      '{}\n',
      'utf-8'
    );
    writeFileSync(
      join(sessionsRoot, 'hashA', 'session_b', 'messages.jsonl'),
      '{}\n',
      'utf-8'
    );
    const report = await buildLegacySessionUsageReport(sessionsRoot);
    expect(report.totalLegacySessions).toBe(2);
    expect(report.sessionsWithEventsJsonl).toBe(1);
    expect(report.sessionsWithMessagesJsonl).toBe(2);
    expect(report.sessionIds).toEqual(['session_a', 'session_b']);
  });
});
