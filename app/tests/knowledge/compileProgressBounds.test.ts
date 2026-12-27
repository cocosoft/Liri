/**
 * Issue #1442：CompileProgressTracker 负数/NaN 进度收敛。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import {
  getCompileProgress,
  startCompileProgress,
  updateCompileProgress,
} from '@openliri/knowledge/CompileProgressTracker';

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-compile-progress-'));
  setUserDataDirOverride(home);
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('CompileProgressTracker 数值收敛', () => {
  it('负数/NaN total/current 归一为 0；正常进度不回归', () => {
    startCompileProgress(-5);
    expect(getCompileProgress().total).toBe(0);
    startCompileProgress(Number.NaN as never);
    expect(getCompileProgress().total).toBe(0);

    startCompileProgress(10);
    updateCompileProgress(-3);
    expect(getCompileProgress().current).toBe(0);
    updateCompileProgress(Number.NaN as never);
    expect(getCompileProgress().current).toBe(0);
    updateCompileProgress(4);
    expect(getCompileProgress().current).toBe(4);
  });
});
