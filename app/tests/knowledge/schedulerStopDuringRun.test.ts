/**
 * Issue #691：编译进行中 stop() 后状态不能被 finally 覆盖回 idle。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { KnowledgeCompileScheduler } from '@openliri/knowledge/KnowledgeCompileScheduler';

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-scheduler-stop-'));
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

describe('KnowledgeCompileScheduler stop during run', () => {
  it('运行中 stop 后状态保持 stopped 且不再调度', async () => {
    let calls = 0;
    const holder: { resolve: ((value: unknown) => void) | null } = {
      resolve: null,
    };
    const compileFn = () => {
      calls++;
      return new Promise((resolve) => {
        holder.resolve = resolve;
      });
    };
    const tickSource = { register: () => () => {} };
    const scheduler = new KnowledgeCompileScheduler(
      compileFn as never,
      { runOnStart: false, delayMs: 1, intervalMs: 1000 },
      tickSource as never
    );
    scheduler.start();
    scheduler.notifyFileChanged();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBe(1);
    expect(scheduler.getState()).toBe('running');

    scheduler.stop();
    holder.resolve?.({
      totalFound: 0,
      compiled: 0,
      skipped: 0,
      errors: [],
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(scheduler.getState()).toBe('stopped');

    scheduler.notifyFileChanged();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBe(1);
    scheduler.stop();
  });
});
