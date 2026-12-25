/**
 * 方向化格式失败分类：保留统一错误码，同时用 kind 区分主要失败原因。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import {
  SessionFormatChain,
  defineSessionFormatMigration,
} from '@modules/session/kernel/SessionFormatChain';
import { InvariantSessionPersistence } from '@modules/session/kernel/InvariantSessionPersistence';
import {
  SESSION_FORMAT_ERROR_KIND,
  SessionFormatUnsupportedError,
} from '@modules/session/contracts/sessionPersistenceContract';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-error-taxonomy-'));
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

async function captureError(
  operation: Promise<unknown>
): Promise<SessionFormatUnsupportedError> {
  try {
    await operation;
  } catch (err) {
    expect(err).toBeInstanceOf(SessionFormatUnsupportedError);
    return err as SessionFormatUnsupportedError;
  }
  throw new Error('expected operation to reject');
}

async function captureReadError(
  port: JsonlSessionPersistence,
  sessionId: string
): Promise<SessionFormatUnsupportedError> {
  let reader: Awaited<
    ReturnType<JsonlSessionPersistence['openReadOnly']>
  > | null = null;
  try {
    reader = await port.openReadOnly(sessionId);
    for await (const _event of reader.readAll()) {
      // consume
    }
  } catch (err) {
    expect(err).toBeInstanceOf(SessionFormatUnsupportedError);
    return err as SessionFormatUnsupportedError;
  } finally {
    await reader?.close();
  }
  throw new Error('expected operation to reject');
}

describe('方向化 SessionFormatUnsupportedError.kind', () => {
  test('缺失/非法/未来 format.json 分类', async () => {
    const root = newRoot();
    const port = new JsonlSessionPersistence(join(root, 'kernel'), {
      currentGeneration: 1,
    });
    const dir = join(root, 'kernel', 's_s-tax');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'events.jsonl'), '', 'utf-8');

    const missing = await captureError(port.openReadOnly('s-tax'));
    expect(missing.code).toBe('SESSION_FORMAT_UNSUPPORTED');
    expect(missing.kind).toBe(SESSION_FORMAT_ERROR_KIND.missingFormat);

    writeFileSync(join(dir, 'format.json'), '{broken', 'utf-8');
    const invalid = await captureError(port.openReadOnly('s-tax'));
    expect(invalid.kind).toBe(SESSION_FORMAT_ERROR_KIND.invalidFormat);

    writeFileSync(join(dir, 'format.json'), '{"generation":9}', 'utf-8');
    const future = await captureError(port.openReadOnly('s-tax'));
    expect(future.kind).toBe(SESSION_FORMAT_ERROR_KIND.futureFormat);
  });

  test('构造兼容：旧构造无 kind 为 generic，options.kind 生效', () => {
    const legacy = new SessionFormatUnsupportedError('legacy');
    expect(legacy.kind).toBe(SESSION_FORMAT_ERROR_KIND.generic);
    const withKind = new SessionFormatUnsupportedError('migration', {
      kind: SESSION_FORMAT_ERROR_KIND.migrationConfig,
      cause: 'cause-detail',
    });
    expect(withKind.kind).toBe(SESSION_FORMAT_ERROR_KIND.migrationConfig);
    expect(withKind.code).toBe('SESSION_FORMAT_UNSUPPORTED');
  });

  test('SessionFormatChain 配置/链错误分类为 migration-config', () => {
    try {
      new SessionFormatChain(2, []);
      throw new Error('expected chain construction to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(SessionFormatUnsupportedError);
      expect((err as SessionFormatUnsupportedError).kind).toBe(
        SESSION_FORMAT_ERROR_KIND.migrationConfig
      );
    }
  });

  test('event line 超限分类为 event-too-large', async () => {
    const root = newRoot();
    const port = new JsonlSessionPersistence(join(root, 'kernel'), {
      currentGeneration: 1,
    });
    const dir = join(root, 'kernel', 's_s-large');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'format.json'), '{"generation":1}', 'utf-8');
    writeFileSync(
      join(dir, 'events.jsonl'),
      `${'x'.repeat(16 * 1024 * 1024 + 16)}\n`,
      'utf-8'
    );
    expect((await captureReadError(port, 's-large')).kind).toBe(
      SESSION_FORMAT_ERROR_KIND.eventTooLarge
    );
  }, 30000);

  test('迁移目标已有不同内容分类为 target-conflict', async () => {
    const root = newRoot();
    const kernelDir = join(root, 'kernel');
    const portV1 = new JsonlSessionPersistence(kernelDir, {
      currentGeneration: 1,
    });
    const writer = await portV1.openForWrite('s-conflict');
    await writer.append({ type: 'turn/start', time: 1, data: { turn: 1 } });
    await writer.close();
    writeFileSync(
      join(kernelDir, 's_s-conflict', 'events.v2.jsonl'),
      '{"different":true}\n',
      'utf-8'
    );
    const portV2 = new JsonlSessionPersistence(kernelDir, {
      currentGeneration: 2,
      migrations: [
        defineSessionFormatMigration({
          name: 'v1-to-v2',
          fromGeneration: 1,
          toGeneration: 2,
          migrateEvent: (event) => ({ ...event }),
        }),
      ],
    });
    expect((await captureError(portV2.openForWrite('s-conflict'))).kind).toBe(
      SESSION_FORMAT_ERROR_KIND.targetConflict
    );
  });

  test('不变量持久化拒绝分类为 invariant-violation', async () => {
    const root = newRoot();
    const base = new JsonlSessionPersistence(join(root, 'kernel'), {
      currentGeneration: 1,
    });
    const writer = await base.openForWrite('s-invariant');
    await writer.append({ type: 'turn/start', time: 1, data: { turn: 1 } });
    await writer.append({ type: 'turn/start', time: 2, data: { turn: 1 } });
    await writer.close();
    const invariant = new InvariantSessionPersistence(base);
    expect(
      (await captureError(invariant.openForWrite('s-invariant'))).kind
    ).toBe(SESSION_FORMAT_ERROR_KIND.invariantViolation);
  });

  test('未知事件/损坏事件/seq 缺口分类', async () => {
    const root = newRoot();
    const port = new JsonlSessionPersistence(join(root, 'kernel'), {
      currentGeneration: 1,
    });
    const dir = join(root, 'kernel', 's_s-events');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'format.json'), '{"generation":1}', 'utf-8');
    const line = (seq: number, type: string) =>
      JSON.stringify({
        type,
        schemaVersion: 1,
        seq,
        time: seq,
        sessionId: 's-events',
        data: {},
      });

    writeFileSync(
      join(dir, 'events.jsonl'),
      `${line(1, 'no/such')}\n`,
      'utf-8'
    );
    expect((await captureReadError(port, 's-events')).kind).toBe(
      SESSION_FORMAT_ERROR_KIND.unknownEvent
    );

    writeFileSync(join(dir, 'events.jsonl'), 'not-json\n', 'utf-8');
    expect((await captureReadError(port, 's-events')).kind).toBe(
      SESSION_FORMAT_ERROR_KIND.corruptEvent
    );

    writeFileSync(
      join(dir, 'events.jsonl'),
      `${line(1, 'turn/start')}\n${line(3, 'turn/end')}\n`,
      'utf-8'
    );
    expect((await captureReadError(port, 's-events')).kind).toBe(
      SESSION_FORMAT_ERROR_KIND.seqGap
    );
  });
});
