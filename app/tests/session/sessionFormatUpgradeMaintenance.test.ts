import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import {
  SESSION_KERNEL_COMMAND,
  runSessionKernelMaintenance,
} from '@modules/session/kernel/SessionKernelMaintenance';
import { SESSION_FORMAT_V2_GENERATION } from '@modules/session/kernel/SessionFormatV2Migration';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-format-upgrade-'));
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

async function seedKernel(root: string): Promise<{
  legacyDir: string;
  kernelDir: string;
  sessionDir: string;
}> {
  const legacyDir = join(root, 'legacy');
  const kernelDir = join(root, 'kernel');
  mkdirSync(legacyDir, { recursive: true });
  const port = new JsonlSessionPersistence(kernelDir, {
    currentGeneration: 1,
  });
  const writer = await port.openForWrite('s-upgrade');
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
  return {
    legacyDir,
    kernelDir,
    sessionDir: join(kernelDir, 's_s-upgrade'),
  };
}

describe('upgrade-format 维护命令', () => {
  test('默认 dry-run 不落盘；--execute 发布 v2；可指定 sessionId 过滤', async () => {
    const root = newRoot();
    const { legacyDir, kernelDir, sessionDir } = await seedKernel(root);
    const before = readFileSync(join(sessionDir, 'events.jsonl'), 'utf8');

    const dry = await runSessionKernelMaintenance({
      command: 'upgrade-format',
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
    });
    expect(dry.command).toBe('upgrade-format');
    if (dry.command !== 'upgrade-format') throw new Error('unexpected');
    expect(dry.upgradeFormat.dryRun).toBe(true);
    expect(dry.upgradeFormat.targetGeneration).toBe(
      SESSION_FORMAT_V2_GENERATION
    );
    expect(dry.upgradeFormat.sessions).toEqual([
      expect.objectContaining({
        sessionId: 's-upgrade',
        fromGeneration: 1,
        action: 'planned',
      }),
    ]);
    expect(existsSync(join(sessionDir, 'events.v2.jsonl'))).toBe(false);
    expect(
      JSON.parse(readFileSync(join(sessionDir, 'format.json'), 'utf8'))
    ).toEqual({ generation: 1 });

    const exec = await runSessionKernelMaintenance({
      command: 'upgrade-format',
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      execute: true,
    });
    if (exec.command !== 'upgrade-format') throw new Error('unexpected');
    expect(exec.upgradeFormat.dryRun).toBe(false);
    expect(exec.upgradeFormat.sessions[0]).toEqual(
      expect.objectContaining({
        sessionId: 's-upgrade',
        action: 'migrated',
        toGeneration: 2,
      })
    );
    expect(existsSync(join(sessionDir, 'events.v2.jsonl'))).toBe(true);
    expect(
      JSON.parse(readFileSync(join(sessionDir, 'format.json'), 'utf8'))
    ).toEqual({ generation: 2 });
    expect(readFileSync(join(sessionDir, 'events.jsonl'), 'utf8')).toBe(before);

    const repeated = await runSessionKernelMaintenance({
      command: 'upgrade-format',
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      sessionId: 's-upgrade',
      execute: true,
    });
    if (repeated.command !== 'upgrade-format') throw new Error('unexpected');
    expect(repeated.upgradeFormat.sessions[0].action).toBe('already-current');

    expect(SESSION_KERNEL_COMMAND.upgradeFormat).toBe('upgrade-format');
  });

  test('limit 分批处理：已当前代不占配额，remaining 如实报告', async () => {
    const root = newRoot();
    const legacyDir = join(root, 'legacy');
    const kernelDir = join(root, 'kernel');
    mkdirSync(legacyDir, { recursive: true });
    const seedPort = new JsonlSessionPersistence(kernelDir, {
      currentGeneration: 1,
    });
    for (const sid of ['s-1', 's-2', 's-3']) {
      const writer = await seedPort.openForWrite(sid);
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
    }
    const first = await runSessionKernelMaintenance({
      command: 'upgrade-format',
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      limit: 1,
    });
    if (first.command !== 'upgrade-format') throw new Error('unexpected');
    expect(first.upgradeFormat.totals).toEqual({
      scanned: 1,
      planned: 1,
      migrated: 0,
      alreadyCurrent: 0,
      failed: 0,
      remaining: 2,
    });

    const exec = await runSessionKernelMaintenance({
      command: 'upgrade-format',
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      limit: 1,
      execute: true,
    });
    if (exec.command !== 'upgrade-format') throw new Error('unexpected');
    expect(exec.upgradeFormat.totals.migrated).toBe(1);
    expect(exec.upgradeFormat.totals.remaining).toBe(2);

    const second = await runSessionKernelMaintenance({
      command: 'upgrade-format',
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      limit: 1,
      execute: true,
    });
    if (second.command !== 'upgrade-format') throw new Error('unexpected');
    expect(second.upgradeFormat.totals.alreadyCurrent).toBe(1);
    expect(second.upgradeFormat.totals.migrated).toBe(1);
    expect(second.upgradeFormat.totals.remaining).toBe(1);
  });

  test('指定不存在会话在升级报告中如实失败，不抛出', async () => {
    const root = newRoot();
    const { legacyDir, kernelDir } = await seedKernel(root);
    const result = await runSessionKernelMaintenance({
      command: 'upgrade-format',
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      sessionId: 'missing-session',
    });
    if (result.command !== 'upgrade-format') throw new Error('unexpected');
    expect(result.upgradeFormat.sessions).toEqual([
      expect.objectContaining({
        sessionId: 'missing-session',
        action: 'failed',
      }),
    ]);
    expect(result.upgradeFormat.totals.failed).toBe(1);
  });
});
