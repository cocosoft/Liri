/**
 * 梦境日志存储回归（2026-12-25，评估报告 P1-03）。
 *
 * 回归点：
 * - `addDreamLogEntry` 不等待落盘，调用方以为已写入；
 * - `clearDreamLogs` 只清内存不截断文件，重启后日志复活；
 * - 文件只追加不设上限，统计随内存上限截断。
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  addDreamLogEntry,
  clearDreamLogs,
  dreamLogPath,
  getDreamLogs,
  getDreamStats,
} from '@modules/buddy/dreamLogStore';

const originalDataDir = process.env.LIRI_DATA_DIR;
let tempDir = '';

const makeEvent = (index: number) => ({
  type: 'dream:completed' as const,
  taskId: `task-${index}`,
  summary: `dream ${index}`,
  sessionsCount: 1,
  insightsGenerated: 1,
  timestamp: 1_000 + index,
});

describe('梦境日志存储（P1-03）', () => {
  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'buddy-dream-log-test-'));
    process.env.LIRI_DATA_DIR = tempDir;
    // 同进程内其他测试文件可能已使用过 dreamLogStore 模块单例：先清空再测
    await clearDreamLogs();
  });

  afterAll(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    if (originalDataDir === undefined) delete process.env.LIRI_DATA_DIR;
    else process.env.LIRI_DATA_DIR = originalDataDir;
  });

  it('addDreamLogEntry 等待落盘完成后再返回', async () => {
    await addDreamLogEntry(makeEvent(1));
    const raw = readFileSync(dreamLogPath(), 'utf-8');
    expect(raw.trim().split('\n')).toHaveLength(1);
  });

  it('clearDreamLogs 同步截断磁盘文件（重启不会复活）', async () => {
    await addDreamLogEntry(makeEvent(2));
    await clearDreamLogs();
    expect(readFileSync(dreamLogPath(), 'utf-8')).toBe('');
    expect((await getDreamLogs()).total).toBe(0);
  });

  it('超过上限时文件只保留最近 500 条，不无限追加', async () => {
    for (let i = 0; i < 505; i++) {
      await addDreamLogEntry(makeEvent(i));
    }
    const lines = readFileSync(dreamLogPath(), 'utf-8')
      .trim()
      .split('\n')
      .filter(Boolean);
    expect(lines.length).toBe(500);
    const { logs, total } = await getDreamLogs(5, 0);
    expect(total).toBe(500);
    expect(logs).toHaveLength(5);
    expect(logs[0]!.taskId).toBe('task-504');
    const stats = await getDreamStats();
    expect(stats.totalCompleted).toBe(500);
  }, 30000);

  it('并发追加不丢条目且全部落到 JSONL', async () => {
    await clearDreamLogs();
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        addDreamLogEntry(makeEvent(1000 + i))
      )
    );
    const lines = readFileSync(dreamLogPath(), 'utf-8')
      .trim()
      .split('\n')
      .filter(Boolean);
    expect(lines.length).toBe(20);
    expect((await getDreamLogs(50, 0)).total).toBe(20);
  });
});
