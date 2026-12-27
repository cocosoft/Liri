/**
 * Issue #745：KnowledgeConfig scheduler 配置应接入编译调度器。
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { KnowledgeCompileScheduler } from '@openliri/knowledge/KnowledgeCompileScheduler';
import { DomainSnapshotOps } from '../../src/runtime/api/domainSnapshotOps';

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-scheduler-cfg-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'config'), { recursive: true });
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

function writeScheduler(next: { intervalMs: number; runOnStart: boolean }) {
  writeFileSync(
    join(home, 'config', 'knowledge.json'),
    JSON.stringify({ scheduler: next }),
    'utf-8'
  );
}

describe('调度器配置接入', () => {
  it('intervalMs 与 runOnStart 来自 KnowledgeConfig', async () => {
    const captured: Array<{
      config: { intervalMs: number; runOnStart: boolean };
    }> = [];
    const startSpy = spyOn(
      KnowledgeCompileScheduler.prototype,
      'start'
    ).mockImplementation(function (this: {
      config: { intervalMs: number; runOnStart: boolean };
    }) {
      captured.push(this);
    });
    try {
      const port = await new DomainSnapshotOps().getKnowledgeOpsPort();

      writeScheduler({ intervalMs: 123456, runOnStart: true });
      await port.startKnowledgeCompileScheduler(
        {},
        { runOnStart: true },
        () => {}
      );
      expect(captured[0]?.config.intervalMs).toBe(123456);
      expect(captured[0]?.config.runOnStart).toBe(true);

      writeScheduler({ intervalMs: 123456, runOnStart: false });
      await port.startKnowledgeCompileScheduler(
        {},
        { runOnStart: true },
        () => {}
      );
      expect(captured[1]?.config.runOnStart).toBe(false);
    } finally {
      startSpy.mockRestore();
    }
  });
});
