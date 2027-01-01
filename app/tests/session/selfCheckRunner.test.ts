import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runRuntimeHealthSelfCheck } from '@modules/session/kernel/SessionSelfCheckHarness';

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

describe('#Phase D runtime-health 自检基线闭环', () => {
  test('坏→still_open→fixed→regressed 分类正确且基线保留 fixed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'selfcheck-'));
    roots.push(dir);
    const healthPath = join(dir, 'health.json');
    const baseline = join(dir, 'baseline.json');
    const writeHealth = (rssMb: number, heapOverTotal: boolean) =>
      writeFileSync(
        healthPath,
        JSON.stringify({
          at: '2027-01-01T10:00:00Z',
          buildCommit: 'abc123',
          rssMb,
          heapUsedMb: heapOverTotal ? 700 : 400,
          heapTotalMb: 380,
          externalMb: 300,
          heapOverTotal,
        })
      );
    const run = () =>
      runRuntimeHealthSelfCheck({
        healthFilePath: healthPath,
        baselinePath: baseline,
        repoCommit: 'abc123',
        now: '2027-01-01T10:00:00Z',
      });

    writeHealth(2100, true);
    const first = await run();
    expect(first.diff.summary.new).toBe(2);
    expect(first.run.findings.length).toBe(2);

    const second = await run();
    expect(second.diff.summary.still_open).toBe(2);

    writeHealth(900, false);
    const fixed = await run();
    expect(fixed.diff.summary.fixed).toBe(2);
    expect(fixed.run.findings).toEqual([]);

    writeHealth(2100, false);
    const regressed = await run();
    expect(regressed.diff.summary.regressed).toBe(1);
    expect(regressed.diff.summary.stale).toBe(1);
  });
});
