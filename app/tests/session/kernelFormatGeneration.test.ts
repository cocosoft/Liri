/**
 * T8：格式代际只读迁移准备、校验与代际回退。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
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
import { SessionAlreadyOwnedError } from '@modules/session/contracts/sessionPersistenceContract';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-format-generation-'));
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

const v1ToV2 = defineSessionFormatMigration({
  name: 'v1-to-v2-identity',
  fromGeneration: 1,
  toGeneration: 2,
  migrateEvent: (event) => ({ ...event }),
});

async function writeV1(root: string): Promise<{
  port: JsonlSessionPersistence;
  sessionDir: string;
}> {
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
  return { port, sessionDir: join(root, 'kernel', 's_s-fmt') };
}

describe('内核格式代际迁移与回退（T8）', () => {
  test('readOnly 只做内存迁移不写盘；write open 发布新代且旧代字节不变', async () => {
    const root = newRoot();
    const { sessionDir } = await writeV1(root);
    const formatPath = join(sessionDir, 'format.json');
    const oldEventsPath = join(sessionDir, 'events.jsonl');
    const oldFormatRaw = readFileSync(formatPath, 'utf-8');
    const oldEventsRaw = readFileSync(oldEventsPath, 'utf-8');

    const portV2 = new JsonlSessionPersistence(join(root, 'kernel'), {
      currentGeneration: 2,
      migrations: [v1ToV2],
    });
    const reader = await portV2.openReadOnly('s-fmt');
    const readEvents = [];
    for await (const e of reader.readAll()) readEvents.push(e);
    await reader.close();
    expect(readEvents.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(readFileSync(formatPath, 'utf-8')).toBe(oldFormatRaw);
    expect(existsSync(join(sessionDir, 'events.v2.jsonl'))).toBe(false);

    const verifiedBefore = await portV2.verifyFormat('s-fmt');
    expect(verifiedBefore.storedGeneration).toBe(1);
    expect(verifiedBefore.currentFileExists).toBe(false);
    expect(verifiedBefore.lastSeq).toBe(3);

    const writer = await portV2.openForWrite('s-fmt');
    await writer.close();
    expect(JSON.parse(readFileSync(formatPath, 'utf-8')).generation).toBe(2);
    expect(existsSync(join(sessionDir, 'events.v2.jsonl'))).toBe(true);
    expect(readFileSync(oldEventsPath, 'utf-8')).toBe(oldEventsRaw);
    const verifiedAfter = await portV2.verifyFormat('s-fmt');
    expect(verifiedAfter.storedGeneration).toBe(2);
    expect(verifiedAfter.currentFileExists).toBe(true);
    expect(verifiedAfter.eventCount).toBe(3);
  });

  test('rollback-generation：dry-run 不改盘；apply 回退 format 且保留新代；活跃写者拒绝', async () => {
    const root = newRoot();
    await writeV1(root);
    const portV2 = new JsonlSessionPersistence(join(root, 'kernel'), {
      currentGeneration: 2,
      migrations: [v1ToV2],
    });
    const writer = await portV2.openForWrite('s-fmt');
    await writer.close();
    const sessionDir = join(root, 'kernel', 's_s-fmt');
    const formatPath = join(sessionDir, 'format.json');
    const v2EventsPath = join(sessionDir, 'events.v2.jsonl');
    const v2Raw = readFileSync(v2EventsPath, 'utf-8');

    const dry = await portV2.rollbackGeneration('s-fmt', 1, { apply: false });
    expect(dry.applied).toBe(false);
    expect(JSON.parse(readFileSync(formatPath, 'utf-8')).generation).toBe(2);

    const active = await portV2.openForWrite('s-fmt');
    await expect(
      portV2.rollbackGeneration('s-fmt', 1, { apply: true })
    ).rejects.toBeInstanceOf(SessionAlreadyOwnedError);
    await active.close();

    const applied = await portV2.rollbackGeneration('s-fmt', 1, {
      apply: true,
    });
    expect(applied.applied).toBe(true);
    expect(applied.backupPath).toBeTruthy();
    expect(JSON.parse(readFileSync(formatPath, 'utf-8')).generation).toBe(1);
    expect(existsSync(v2EventsPath)).toBe(true);
    expect(readFileSync(v2EventsPath, 'utf-8')).toBe(v2Raw);
    const verified = await portV2.verifyFormat('s-fmt');
    expect(verified.storedGeneration).toBe(1);
    expect(verified.lastSeq).toBe(3);
    await expect(
      portV2.rollbackGeneration('s-fmt', 5, { apply: false })
    ).rejects.toThrow();
  });

  test('旧代流式迁移：忽略物理尾半行、发布新代且旧代字节不变', async () => {
    const root = newRoot();
    const { sessionDir } = await writeV1(root);
    const oldEventsPath = join(sessionDir, 'events.jsonl');
    const raw = readFileSync(oldEventsPath, 'utf-8');
    writeFileSync(
      oldEventsPath,
      `${raw}{"type":"user/message","seq":4`,
      'utf-8'
    );
    const oldRaw = readFileSync(oldEventsPath, 'utf-8');
    const portV2 = new JsonlSessionPersistence(join(root, 'kernel'), {
      currentGeneration: 2,
      migrations: [v1ToV2],
    });
    const writer = await portV2.openForWrite('s-fmt');
    await writer.close();
    expect(
      JSON.parse(readFileSync(join(sessionDir, 'format.json'), 'utf-8'))
        .generation
    ).toBe(2);
    expect(readFileSync(oldEventsPath, 'utf-8')).toBe(oldRaw);
    const reader = await portV2.openReadOnly('s-fmt');
    const seqs = [];
    for await (const e of reader.readAll()) seqs.push(e.seq);
    await reader.close();
    expect(seqs).toEqual([1, 2, 3]);
  });

  test('seq 不连续：只读、写打开与 verifyFormat 均 fail-closed', async () => {
    const root = newRoot();
    const { sessionDir } = await writeV1(root);
    const eventsPath = join(sessionDir, 'events.jsonl');
    const lines = readFileSync(eventsPath, 'utf-8')
      .split('\n')
      .filter((l) => l.trim().length > 0);
    writeFileSync(eventsPath, `${lines[0]}\n${lines[2]}\n`, 'utf-8');
    const port = new JsonlSessionPersistence(join(root, 'kernel'), {
      currentGeneration: 1,
    });
    await expect(port.verifyFormat('s-fmt')).rejects.toThrow();
    await expect(port.openForWrite('s-fmt')).rejects.toThrow();
    const reader = await port.openReadOnly('s-fmt');
    await expect(
      (async () => {
        for await (const _e of reader.readAll()) void _e;
      })()
    ).rejects.toThrow();
  });

  test('迁移目标已存在：不同内容 fail-closed 不覆盖；相同内容可幂等恢复发布', async () => {
    const root = newRoot();
    const { sessionDir } = await writeV1(root);
    const formatPath = join(sessionDir, 'format.json');
    const oldEventsPath = join(sessionDir, 'events.jsonl');
    const v2Path = join(sessionDir, 'events.v2.jsonl');
    const oldRaw = readFileSync(oldEventsPath, 'utf-8');
    writeFileSync(v2Path, '{"corrupt":"foreign-target"}\n', 'utf-8');
    const portV2 = new JsonlSessionPersistence(join(root, 'kernel'), {
      currentGeneration: 2,
      migrations: [v1ToV2],
    });
    await expect(portV2.openForWrite('s-fmt')).rejects.toThrow();
    expect(JSON.parse(readFileSync(formatPath, 'utf-8')).generation).toBe(1);
    expect(readFileSync(oldEventsPath, 'utf-8')).toBe(oldRaw);

    writeFileSync(v2Path, oldRaw, 'utf-8');
    const writer = await portV2.openForWrite('s-fmt');
    await writer.close();
    expect(JSON.parse(readFileSync(formatPath, 'utf-8')).generation).toBe(2);
  });

  test('维护命令 verify/rollback-generation：只读校验与参数校验', async () => {
    const root = newRoot();
    await writeV1(root);
    const { runSessionKernelMaintenance, SESSION_KERNEL_COMMAND } =
      await import('@modules/session/kernel/SessionKernelMaintenance');
    const verified = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.verify,
      legacySessionsDir: join(root, 'legacy'),
      kernelSessionsDir: join(root, 'kernel'),
      sessionId: 's-fmt',
    });
    expect(verified.command).toBe('verify');
    if (verified.command === 'verify') {
      expect(verified.verify.storedGeneration).toBe(1);
      // 默认已切 v2；只读 verify 不落盘 ⇒ 当前代目标文件尚未写出
      expect(verified.verify.currentFileExists).toBe(false);
      expect(verified.verify.lastSeq).toBe(3);
      expect(verified.verify.eventCount).toBe(3);
    }
    await expect(
      runSessionKernelMaintenance({
        command: SESSION_KERNEL_COMMAND.rollbackGeneration,
        legacySessionsDir: join(root, 'legacy'),
        kernelSessionsDir: join(root, 'kernel'),
        sessionId: 's-fmt',
        targetGeneration: 9,
        execute: false,
      })
    ).rejects.toThrow();
  });
});
