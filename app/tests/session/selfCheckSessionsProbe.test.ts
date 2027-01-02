import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  evaluateSessionsLiteProbe,
  runRuntimeHealthSelfCheck,
} from '@modules/session/kernel/SessionSelfCheckHarness';

describe('#Phase D 结构化 sessions/pressure 探针', () => {
  test('sessions lite 探针统计归档/未读/metaNull；runner 纳入探针', async () => {
    const probe = evaluateSessionsLiteProbe([
      { id: 's1', archivedAt: '2027-01-01T00:00:00Z', hasUnread: true },
      { id: 's2', metadata: { archivedAt: '' }, hasUnread: false },
      { id: 's3' },
    ]);
    expect(probe.name).toBe('sessions.lite');
    expect(probe.metrics).toMatchObject({
      sessions: 3,
      archived: 1,
      unread: 1,
      missingId: 0,
    });

    const dir = mkdtempSync(join(tmpdir(), 'selfcheck-probes-'));
    try {
      const healthPath = join(dir, 'health.json');
      writeFileSync(
        healthPath,
        JSON.stringify({
          at: '2027-01-01T10:00:00Z',
          rssMb: 900,
          heapUsedMb: 400,
          heapTotalMb: 380,
          heapOverTotal: false,
          memoryPressure: 'none',
          pressureSignals: [],
        })
      );
      const result = await runRuntimeHealthSelfCheck({
        healthFilePath: healthPath,
        repoCommit: 'abc123',
        sessionsLite: [{ id: 's1', hasUnread: true }],
        now: '2027-01-01T10:00:00Z',
      });
      const reported =
        await import('@modules/session/kernel/SessionSelfCheckHarness');
      const result2 = await runRuntimeHealthSelfCheck({
        healthFilePath: healthPath,
        repoCommit: 'abc123',
        sessionsLite: [{ id: 's1', hasUnread: true }],
        healthReport: {
          status: 'ok',
          components: { a: true },
          memory: {},
          sessionKernel: {},
          eventLog: {},
        },
        now: '2027-01-01T10:00:00Z',
      });
      void reported;
      expect(result2.run.probes.map((p) => p.name)).toEqual(
        expect.arrayContaining([
          'runtime-health.pressure',
          'runtime-health.rss',
          'runtime-health.heap',
          'sessions.lite',
          'health.report',
        ])
      );
      expect(result2.run.findings).toEqual([]);
      const badRun = await runRuntimeHealthSelfCheck({
        healthFilePath: healthPath,
        repoCommit: 'abc123',
        sessionsLite: [{ hasUnread: true }],
        healthReport: { status: 'unhealthy', components: {} },
        now: '2027-01-01T10:00:00Z',
      });
      expect(badRun.run.findings.map((f) => f.title)).toEqual(
        expect.arrayContaining([
          'sessions.lite 返回缺失 id 的会话条目',
          'GET /v1/health/report 状态非健康',
        ])
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
