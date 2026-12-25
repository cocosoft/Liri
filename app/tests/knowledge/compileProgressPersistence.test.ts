/**
 * 编译进度跨重启持久化回归（P2-09 / R08-001）
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import {
  startCompileProgress,
  updateCompileProgress,
  finishCompileProgress,
  getCompileProgress,
} from '@openliri/knowledge/CompileProgressTracker';

let home: string;
let previousOverride: string | null;

function statePath(): string {
  return join(home, 'data', 'knowledge-compile-progress.json');
}

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-progress-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'data'), { recursive: true });
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  rmSync(home, { recursive: true, force: true });
});

describe('CompileProgressTracker 持久化', () => {
  it('读取到重启前的 compiling 状态时降级为 done 并标注中断', () => {
    writeFileSync(
      statePath(),
      JSON.stringify({
        status: 'compiling',
        current: 2,
        total: 5,
        startedAt: 123,
        lastError: null,
        result: null,
      }),
      'utf-8'
    );

    const progress = getCompileProgress();

    expect(progress.status).toBe('done');
    expect(progress.current).toBe(2);
    expect(progress.total).toBe(5);
    expect(progress.startedAt).toBe(123);
    expect(progress.lastError).toContain('重启');
  });

  it('start/update/finish 状态写入磁盘', () => {
    startCompileProgress(3);
    updateCompileProgress(1);
    finishCompileProgress({ compiled: 1, skipped: 2, errors: 0 });

    const saved = JSON.parse(readFileSync(statePath(), 'utf-8')) as {
      status: string;
      result: { compiled: number } | null;
    };
    expect(saved.status).toBe('done');
    expect(saved.result?.compiled).toBe(1);
  });
});
