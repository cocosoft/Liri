/**
 * P3（2026-12-05）：数据目录维护 —— 体积预估 + 迁移后旧目录清理（下次启动执行）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setUserDataDirOverride } from '@openliri/infra/environment';
import { summarizeDirectory } from '@openliri/infra/environment/directoryStats';
import {
  PENDING_CLEANUP_MARKER,
  runPendingDataDirCleanup,
  scheduleOldDataDirCleanup,
} from '@openliri/infra/environment/pendingCleanup';

let newHome: string;
let oldDir: string;

beforeEach(() => {
  newHome = mkdtempSync(join(tmpdir(), 'datadir-new-'));
  oldDir = mkdtempSync(join(tmpdir(), 'datadir-old-'));
  setUserDataDirOverride(newHome);
});

afterEach(() => {
  setUserDataDirOverride(null);
  rmSync(newHome, { recursive: true, force: true });
  rmSync(oldDir, { recursive: true, force: true });
});

describe('summarizeDirectory — 迁移前体积预估', () => {
  it('递归统计文件数与字节数', async () => {
    writeFileSync(join(oldDir, 'a.txt'), 'abc', 'utf-8');
    mkdirSync(join(oldDir, 'sub'));
    writeFileSync(join(oldDir, 'sub', 'b.txt'), 'defg', 'utf-8');

    const stats = await summarizeDirectory(oldDir);
    expect(stats.files).toBe(2);
    expect(stats.bytes).toBe(7);
    expect(stats.truncated).toBe(false);
    // 顶层占比：sub=4B，根级文件=3B
    expect(stats.topLevel.map((x) => x.name)).toEqual(['sub', '(root)']);
    expect(stats.topLevel.find((x) => x.name === 'sub')?.bytes).toBe(4);
    expect(stats.estimatedSeconds).toBeGreaterThanOrEqual(1);
  });

  it('超过条目上限 ⇒ truncated', async () => {
    writeFileSync(join(oldDir, 'a.txt'), 'a', 'utf-8');
    writeFileSync(join(oldDir, 'b.txt'), 'b', 'utf-8');
    const stats = await summarizeDirectory(oldDir, { maxEntries: 1 });
    expect(stats.truncated).toBe(true);
  });
});

describe('旧目录清理 — 延后到下次启动', () => {
  it('登记后不立即删除；启动期只清理"新目录已有同尺寸副本"的文件', () => {
    writeFileSync(join(oldDir, 'settings.json'), '{}', 'utf-8');
    writeFileSync(join(oldDir, '.env'), 'A=1', 'utf-8');
    writeFileSync(join(oldDir, 'data.txt'), 'x', 'utf-8');
    writeFileSync(join(oldDir, 'orphan.txt'), 'only-old', 'utf-8');
    mkdirSync(join(oldDir, 'sessions'));
    writeFileSync(join(oldDir, 'sessions', 's.json'), '{}', 'utf-8');

    // 模拟迁移结果：新目录有 data.txt / sessions/s.json 的副本，没有 orphan.txt
    writeFileSync(join(newHome, 'data.txt'), 'x', 'utf-8');
    mkdirSync(join(newHome, 'sessions'));
    writeFileSync(join(newHome, 'sessions', 's.json'), '{}', 'utf-8');

    const scheduled = scheduleOldDataDirCleanup(oldDir);
    expect(scheduled.ok).toBe(true);
    // 登记不等于删除：旧目录内容仍在
    expect(existsSync(join(oldDir, 'data.txt'))).toBe(true);
    expect(existsSync(join(newHome, PENDING_CLEANUP_MARKER))).toBe(true);

    const result = runPendingDataDirCleanup();
    expect(result).not.toBeNull();
    expect(result?.errors).toEqual([]);
    expect(result?.removed).toBe(2);

    // 保留启动所需文件 + 新目录没有副本的旧文件
    expect(readFileSync(join(oldDir, 'settings.json'), 'utf-8')).toBe('{}');
    expect(readFileSync(join(oldDir, '.env'), 'utf-8')).toBe('A=1');
    expect(readFileSync(join(oldDir, 'orphan.txt'), 'utf-8')).toBe('only-old');
    expect(existsSync(join(oldDir, 'data.txt'))).toBe(false);
    expect(existsSync(join(oldDir, 'sessions'))).toBe(false);
    // 标记已消费
    expect(existsSync(join(newHome, PENDING_CLEANUP_MARKER))).toBe(false);
  });

  it('新旧目录重叠 ⇒ 拒绝登记', () => {
    setUserDataDirOverride(join(oldDir, 'nested'));
    mkdirSync(join(oldDir, 'nested'));

    const scheduled = scheduleOldDataDirCleanup(oldDir);
    expect(scheduled.ok).toBe(false);
    expect(existsSync(join(oldDir, 'nested', PENDING_CLEANUP_MARKER))).toBe(
      false
    );
  });

  it('无登记标记 ⇒ 启动期无事可做', () => {
    expect(runPendingDataDirCleanup()).toBeNull();
  });
});
