import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  runRuntimeHealthSelfCheck,
  scanLogBounded,
} from '@modules/session/kernel/SessionSelfCheckHarness';

describe('#Phase D 自检日志兜底扫描与修复窗口切分', () => {
  test('scanLogBounded 只读单文件、按 maxLines/maxBytes 有界并脱敏', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'selfcheck-log-'));
    try {
      const logPath = join(dir, 'app.log');
      const lines: string[] = [];
      for (let i = 0; i < 50; i++) {
        lines.push(
          JSON.stringify({
            timestamp: `2027-01-01T10:00:${String(i % 60).padStart(2, '0')}Z`,
            level: i === 40 ? 'error' : 'info',
            module: 'test',
            message: i === 40 ? 'boom token=sk-secret123456' : `line ${i}`,
          })
        );
      }
      writeFileSync(logPath, lines.join('\n'), 'utf-8');
      const scan = await scanLogBounded({
        filePath: logPath,
        maxLines: 12,
        maxBytes: 64 * 1024,
      });
      expect(scan.scannedLines).toBe(12);
      expect(scan.errorCount).toBe(1);
      expect(scan.samples[0]?.snippet).not.toContain('sk-secret123456');
      expect(scan.samples[0]?.snippet).toContain('REDACTED');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('afterCommit 切分掉修复前 finding，日志错误进入探针/findings', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'selfcheck-window-'));
    try {
      const healthPath = join(dir, 'health.json');
      const logPath = join(dir, 'app.log');
      writeFileSync(
        healthPath,
        JSON.stringify({
          at: '2027-01-01T09:00:00Z',
          rssMb: 2200,
          heapUsedMb: 700,
          heapTotalMb: 400,
          heapOverTotal: true,
        })
      );
      writeFileSync(
        logPath,
        JSON.stringify({
          timestamp: '2027-01-01T09:00:00Z',
          level: 'error',
          message: 'old error',
        })
      );
      const result = await runRuntimeHealthSelfCheck({
        healthFilePath: healthPath,
        repoCommit: 'abc123',
        now: '2027-01-01T09:00:00Z',
        window: {
          start: '2027-01-01T09:00:00Z',
          end: '2027-01-01T09:00:00Z',
          afterCommit: '2027-01-01T10:00:00Z',
        },
        logScan: { filePath: logPath, maxLines: 10 },
      });
      // health finding firstSeenAt 早于 afterCommit 被丢弃；日志 finding firstSeenAt=now(09:00) 也被丢弃
      expect(result.run.findings).toEqual([]);
      expect(result.run.probes.some((p) => p.name === 'log-scan.bounded')).toBe(
        true
      );
      expect(result.logScan?.errorCount).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
