import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateLegalSessionEvents } from '@modules/session/kernel/SessionEventGenerator';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import {
  SESSION_KERNEL_COMMAND,
  runSessionKernelMaintenance,
} from '@modules/session/kernel/SessionKernelMaintenance';
import { replayKernelSessionTrace } from '@modules/session/kernel/SessionTraceReplay';

const roots: string[] = [];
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

describe('Phase P1 真实会话日志只读回放校验', () => {
  test('冷派生 / legacy 导出 / 目录投影一致；维护 replay 命令只读报告', async () => {
    const root = mkdtempSync(join(tmpdir(), 'trace-replay-'));
    roots.push(root);
    const kernelRoot = join(root, 'kernel');
    const port = new JsonlSessionPersistence(kernelRoot);
    const events = generateLegalSessionEvents({
      seed: 11,
      turns: 4,
      includeCompaction: false,
    });
    const writer = await port.openForWrite('s-replay');
    for (const ev of events) {
      await writer.append({
        type: ev.type,
        time: ev.time,
        data: ev.data,
        schemaVersion: 1,
      });
    }
    await writer.close();

    const report = await replayKernelSessionTrace({
      port,
      sessionId: 's-replay',
    });
    expect(report.readOnly).toBe(true);
    expect(report.ok).toBe(true);
    expect(report.eventCount).toBe(events.length);
    expect(report.coldMessageCount).toBe(report.legacyExportMessageCount);
    expect(report.coldDigest.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(report.catalog.found).toBe(true);
    expect(report.issues).toEqual([]);

    const cli = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.replay,
      legacySessionsDir: join(root, 'legacy'),
      kernelSessionsDir: kernelRoot,
      sessionId: 's-replay',
    });
    expect(cli.command).toBe('replay');
    if (cli.command === 'replay') {
      expect(cli.replay.ok).toBe(true);
      expect(cli.replay.readOnly).toBe(true);
    }
  });
});
