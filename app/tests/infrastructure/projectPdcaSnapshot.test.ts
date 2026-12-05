/**
 * P1-4（2026-12-05）：编排阶段快照写入项目元数据。
 *
 * 覆盖：
 * - `pdca:stage:*` 事件投影的字段落盘（taskId / stage / status / awaitingApproval / lastFailedAt）；
 * - 项目不存在时只记 warn，不抛错（旁路不得影响编排主流程）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProjectStore } from '../../src/workspace/ProjectStore';
import { WorkItemStore } from '../../src/workspace/WorkItemStore';
import { persistProjectPdcaSnapshot } from '../../src/workspace/projectPdcaSnapshot';

let dataDir: string;
const prevDataDir = process.env.LIRI_DATA_DIR;

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'pdca-snapshot-'));
  process.env.LIRI_DATA_DIR = dataDir;
});

afterAll(() => {
  if (prevDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = prevDataDir;
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* 忽略清理失败 */
  }
});

function openStore() {
  return createProjectStore(dataDir, new WorkItemStore(dataDir));
}

describe('persistProjectPdcaSnapshot（P1-4）', () => {
  it('把阶段 / 待审批 / 失败时间写入项目快照', () => {
    const store = openStore();
    const project = store.create({
      workspaceId: 'default',
      name: '快照项目',
      delaySandbox: true,
    });

    persistProjectPdcaSnapshot({
      projectId: project.id,
      taskId: 'pdca_snapshot',
      stage: 'execute',
      status: 'running',
      awaitingApproval: true,
      failed: true,
    });

    const saved = openStore().get(project.id);
    expect(saved?.pdcaSnapshot).toMatchObject({
      taskId: 'pdca_snapshot',
      stage: 'execute',
      status: 'running',
      awaitingApproval: true,
    });
    expect(typeof saved?.pdcaSnapshot?.lastFailedAt).toBe('string');
    expect(saved?.pdcaSnapshot?.updatedAt).toBeTruthy();
  });

  it('项目不存在 ⇒ 不抛错（旁路失败不影响主流程）', () => {
    expect(() =>
      persistProjectPdcaSnapshot({ projectId: 'proj_missing', stage: 'plan' })
    ).not.toThrow();
  });
});
