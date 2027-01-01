import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateLegalSessionEvents } from '@modules/session/kernel/SessionEventGenerator';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import {
  SESSION_KERNEL_COMMAND,
  runSessionKernelMaintenance,
} from '@modules/session/kernel/SessionKernelMaintenance';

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

describe('SessionKernelMaintenance bisect（Phase C 分段前缀二分 CLI）', () => {
  test('legacy events.jsonl 与内核事件不一致时定位首个分歧回合段（只读）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kernel-bisect-'));
    roots.push(root);
    const legacyDir = join(root, 'legacy');
    const legacySessionDir = join(legacyDir, 's-bisect');
    mkdirSync(legacySessionDir, { recursive: true });
    const legacyEvents = generateLegalSessionEvents({
      seed: 5,
      turns: 4,
      includeCompaction: false,
    });
    writeFileSync(
      join(legacySessionDir, 'events.jsonl'),
      `${legacyEvents.map((e) => JSON.stringify(e)).join('\n')}\n`,
      'utf-8'
    );

    // 内核：修改第 3 轮 assistant/text 内容
    const kernelEvents = JSON.parse(JSON.stringify(legacyEvents)) as typeof legacyEvents;
    let turn = 0;
    for (const ev of kernelEvents) {
      if (ev.type === 'turn/start') turn += 1;
      if (turn === 3 && ev.type === 'assistant/text') {
        (ev.data as Record<string, unknown>).content = 'kernel changed turn 3';
      }
    }
    const kernelRoot = join(root, 'kernel');
    const port = new JsonlSessionPersistence(kernelRoot);
    const writer = await port.openForWrite('s-bisect');
    for (const ev of kernelEvents) {
      await writer.append({
        type: ev.type,
        time: ev.time,
        data: ev.data,
        schemaVersion: 1,
      });
    }
    await writer.close();

    const result = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.bisect,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelRoot,
      sessionId: 's-bisect',
    });
    expect(result.command).toBe('bisect');
    if (result.command === 'bisect') {
      expect(result.bisect.firstDivergentSegmentIndex).toBe(2);
      expect(result.bisect.leftSegment?.turn).toBe(3);
      expect(result.bisect.rightSegment?.turn).toBe(3);
      expect(result.bisect.comparisons).toBeLessThanOrEqual(2);
      expect(result.sources.readOnly).toBe(true);
    }
  });
});
