/**
 * T9：冷日志压缩、校验、按需解压读取与活跃写者保护。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { compressKernelSessionLog } from '@modules/session/kernel/SessionLogCompression';
import { defineSessionFormatMigration } from '@modules/session/kernel/SessionFormatChain';
import { SessionAlreadyOwnedError } from '@modules/session/contracts/sessionPersistenceContract';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-log-compression-'));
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

async function writeSession(root: string) {
  const kernelRoot = join(root, 'kernel');
  const port = new JsonlSessionPersistence(kernelRoot, {
    currentGeneration: 1,
  });
  const writer = await port.openForWrite('s-compress');
  await writer.append({
    type: 'turn/start',
    time: 1,
    data: { turn: 1 },
    schemaVersion: 1,
  });
  await writer.append({
    type: 'user/message',
    time: 2,
    data: { content: 'compress me', messageId: 'u1' },
    schemaVersion: 1,
  });
  await writer.append({
    type: 'turn/end',
    time: 3,
    data: { turn: 1, finishReason: 'stop' },
    schemaVersion: 1,
  });
  await writer.close();
  return { kernelRoot, port, sessionDir: join(kernelRoot, 's_s-compress') };
}

describe('内核冷日志压缩（T9）', () => {
  test('压缩前校验保留原文件；成功后生成 .gz 并可流式读取/再写', async () => {
    const root = newRoot();
    const { kernelRoot, port, sessionDir } = await writeSession(root);
    const eventsPath = join(sessionDir, 'events.jsonl');
    const original = readFileSync(eventsPath);
    const old = new Date(Date.now() - 60_000);
    utimesSync(eventsPath, old, old);

    const dry = await compressKernelSessionLog({
      kernelRoot,
      sessionId: 's-compress',
      minAgeMs: 1_000,
      dryRun: true,
    });
    expect(dry.compressed).toBe(false);
    expect(existsSync(eventsPath)).toBe(true);

    const staleTemp = join(sessionDir, 'events.jsonl.gz.tmp.stale');
    writeFileSync(staleTemp, 'stale-temp', 'utf-8');
    const result = await compressKernelSessionLog({
      kernelRoot,
      sessionId: 's-compress',
      minAgeMs: 1_000,
    });
    expect(result.compressed).toBe(true);
    expect(existsSync(staleTemp)).toBe(false);
    const { KERNEL_METRIC, kernelMetrics } =
      await import('@modules/session/kernel/SessionKernelMetrics');
    expect(
      kernelMetrics.snapshot()[KERNEL_METRIC.staleTempCleaned]
    ).toBeGreaterThanOrEqual(1);
    expect(existsSync(eventsPath)).toBe(false);
    const gzPath = `${eventsPath}.gz`;
    expect(existsSync(gzPath)).toBe(true);

    const reader = await port.openReadOnly('s-compress');
    const events = [];
    for await (const e of reader.readAll()) events.push(e);
    await reader.close();
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3]);
    const stat = await port.stat('s-compress');
    expect(stat.lastSeq).toBe(3);
    const verified = await port.verifyFormat('s-compress');
    expect(verified.eventCount).toBe(3);
    expect(verified.lastSeq).toBe(3);

    const active = await port.openForWrite('s-compress');
    const appended = await active.append({
      type: 'user/message',
      time: 4,
      data: { content: 'after decompress', messageId: 'u2' },
      schemaVersion: 1,
    });
    expect(appended).toEqual({ ok: true, seq: 4 });
    await active.close();
    expect(existsSync(eventsPath)).toBe(true);
    expect(existsSync(gzPath)).toBe(false);
    expect(original.length).toBeGreaterThan(0);
  });

  test('维护命令 compress：默认 dry-run，execute 后压缩冷会话', async () => {
    const root = newRoot();
    const { kernelRoot, sessionDir } = await writeSession(root);
    const eventsPath = join(sessionDir, 'events.jsonl');
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    utimesSync(eventsPath, old, old);
    const { runSessionKernelMaintenance, SESSION_KERNEL_COMMAND } =
      await import('@modules/session/kernel/SessionKernelMaintenance');
    const dry = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.compress,
      legacySessionsDir: join(root, 'legacy'),
      kernelSessionsDir: kernelRoot,
      sessionId: 's-compress',
      execute: false,
    });
    expect(dry.command).toBe('compress');
    if (dry.command === 'compress') {
      expect(dry.compression.results.length).toBe(1);
      expect(dry.compression.results[0]?.compressed).toBe(false);
    }
    expect(existsSync(eventsPath)).toBe(true);

    const applied = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.compress,
      legacySessionsDir: join(root, 'legacy'),
      kernelSessionsDir: kernelRoot,
      sessionId: 's-compress',
      execute: true,
    });
    expect(applied.command).toBe('compress');
    if (applied.command === 'compress') {
      expect(applied.compression.results[0]?.compressed).toBe(true);
    }
    expect(existsSync(eventsPath)).toBe(false);
    expect(existsSync(`${eventsPath}.gz`)).toBe(true);
  });

  test('批量 compress：单会话损坏失败不阻断其它冷会话', async () => {
    const root = newRoot();
    const { kernelRoot, port, sessionDir } = await writeSession(root);
    const eventsPath = join(sessionDir, 'events.jsonl');
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    utimesSync(eventsPath, old, old);

    const badWriter = await port.openForWrite('s-bad-compress');
    await badWriter.append({
      type: 'turn/start',
      time: 1,
      data: { turn: 1 },
      schemaVersion: 1,
    });
    await badWriter.append({
      type: 'user/message',
      time: 2,
      data: { content: 'x', messageId: 'u1' },
      schemaVersion: 1,
    });
    await badWriter.append({
      type: 'turn/end',
      time: 3,
      data: { turn: 1, finishReason: 'stop' },
      schemaVersion: 1,
    });
    await badWriter.close();
    const badEventsPath = join(kernelRoot, 's_s-bad-compress', 'events.jsonl');
    const lines = readFileSync(badEventsPath, 'utf-8')
      .split('\n')
      .filter((l) => l.trim().length > 0);
    writeFileSync(badEventsPath, `${lines[0]}\n${lines[2]}\n`, 'utf-8');
    utimesSync(badEventsPath, old, old);

    const { runSessionKernelMaintenance, SESSION_KERNEL_COMMAND } =
      await import('@modules/session/kernel/SessionKernelMaintenance');
    const result = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.compress,
      legacySessionsDir: join(root, 'legacy'),
      kernelSessionsDir: kernelRoot,
      execute: true,
    });
    expect(result.command).toBe('compress');
    if (result.command === 'compress') {
      expect(result.compression.results.length).toBe(2);
      const good = result.compression.results.find(
        (r) => r.sessionId === 's-compress'
      );
      const bad = result.compression.results.find(
        (r) => r.sessionId === 's-bad-compress'
      );
      expect(good?.compressed).toBe(true);
      expect(bad?.compressed).toBe(false);
      expect(bad?.reason).toBe('compress-error');
      expect(bad?.error).toBeTruthy();
    }
    expect(existsSync(`${eventsPath}.gz`)).toBe(true);
  });

  test('写打开清理遗留解压临时文件', async () => {
    const root = newRoot();
    const { sessionDir, port } = await writeSession(root);
    const stale = join(sessionDir, 'events.jsonl.decompress.stale.tmp');
    writeFileSync(stale, 'partial', 'utf-8');
    const writer = await port.openForWrite('s-compress');
    await writer.close();
    expect(existsSync(stale)).toBe(false);
  });

  test('压缩旧代可作为代际回退目标校验（不强制解压到磁盘）', async () => {
    const root = newRoot();
    const { kernelRoot, sessionDir } = await writeSession(root);
    const eventsPath = join(sessionDir, 'events.jsonl');
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    utimesSync(eventsPath, old, old);
    await compressKernelSessionLog({
      kernelRoot,
      sessionId: 's-compress',
    });
    const portV2 = new JsonlSessionPersistence(kernelRoot, {
      currentGeneration: 2,
      migrations: [
        defineSessionFormatMigration({
          name: 'v1-to-v2-identity',
          fromGeneration: 1,
          toGeneration: 2,
          migrateEvent: (event) => ({ ...event }),
        }),
      ],
    });
    const writer = await portV2.openForWrite('s-compress');
    await writer.close();
    const dry = await portV2.rollbackGeneration('s-compress', 1, {
      apply: false,
    });
    expect(dry.applied).toBe(false);
    expect(dry.toGeneration).toBe(1);
  });

  test('plain/gz 转换期间已打开 reader 不返回空历史', async () => {
    const root = newRoot();
    const { kernelRoot, port, sessionDir } = await writeSession(root);
    const eventsPath = join(sessionDir, 'events.jsonl');
    const plainReader = await port.openReadOnly('s-compress');
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    utimesSync(eventsPath, old, old);
    await compressKernelSessionLog({ kernelRoot, sessionId: 's-compress' });
    const plainSeq: number[] = [];
    for await (const e of plainReader.readAll()) plainSeq.push(e.seq);
    await plainReader.close();
    expect(plainSeq).toEqual([1, 2, 3]);

    const gzReader = await port.openReadOnly('s-compress');
    const active = await port.openForWrite('s-compress');
    const gzSeq: number[] = [];
    for await (const e of gzReader.readAll()) gzSeq.push(e.seq);
    await gzReader.close();
    await active.close();
    expect(gzSeq).toEqual([1, 2, 3]);
  });

  test('维护 compress：dry-run 不受活跃写者阻断；execute 跳过 busy 会话', async () => {
    const root = newRoot();
    const { kernelRoot, port, sessionDir } = await writeSession(root);
    const eventsPath = join(sessionDir, 'events.jsonl');
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    utimesSync(eventsPath, old, old);
    const active = await port.openForWrite('s-compress');
    const { runSessionKernelMaintenance, SESSION_KERNEL_COMMAND } =
      await import('@modules/session/kernel/SessionKernelMaintenance');
    const dry = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.compress,
      legacySessionsDir: join(root, 'legacy'),
      kernelSessionsDir: kernelRoot,
      sessionId: 's-compress',
      execute: false,
    });
    expect(dry.command).toBe('compress');
    if (dry.command === 'compress') {
      expect(dry.compression.results[0]?.dryRun).toBe(true);
    }
    const busy = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.compress,
      legacySessionsDir: join(root, 'legacy'),
      kernelSessionsDir: kernelRoot,
      execute: true,
    });
    expect(busy.command).toBe('compress');
    if (busy.command === 'compress') {
      expect(busy.compression.results[0]?.compressed).toBe(false);
      expect(busy.compression.results[0]?.reason).toBe('skipped-conflict');
    }
    await active.close();
  });

  test('活跃写者占用时压缩拒绝；损坏 gzip 读取明确失败', async () => {
    const root = newRoot();
    const { kernelRoot, port, sessionDir } = await writeSession(root);
    const eventsPath = join(sessionDir, 'events.jsonl');
    const old = new Date(Date.now() - 60_000);
    utimesSync(eventsPath, old, old);
    const active = await port.openForWrite('s-compress');
    await expect(
      compressKernelSessionLog({
        kernelRoot,
        sessionId: 's-compress',
        minAgeMs: 1_000,
      })
    ).rejects.toBeInstanceOf(SessionAlreadyOwnedError);
    await active.close();

    rmSync(eventsPath, { force: true });
    writeFileSync(`${eventsPath}.gz`, 'not-a-gzip-stream', 'utf-8');
    const reader = await port.openReadOnly('s-compress');
    await expect(
      (async () => {
        for await (const _e of reader.readAll()) void _e;
      })()
    ).rejects.toThrow();
  });
});
