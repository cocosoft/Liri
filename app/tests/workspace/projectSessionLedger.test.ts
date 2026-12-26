/**
 * Phase 0.D：工作区有序会话账本（对标 DSH Workspace.sessionIds / insertSessionBefore）。
 *
 * 口径：
 * - attachSession 新会话前插；已存在幂等不重排；
 * - insertSessionBefore 只移动目标会话，anchor 缺省追加末尾；
 * - detachSession 幂等移除；
 * - 账本随 project.json 持久化（跨实例可读）；项目不存在返回空。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ProjectStore } from '../../src/workspace/ProjectStore';
import { WorkItemStore } from '../../src/workspace/WorkItemStore';

const tmpDirs: string[] = [];

afterAll(() => {
  for (const dir of tmpDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响断言 */
    }
  }
});

function makeStore(): { store: ProjectStore; liriDir: string; dir: string } {
  const liriDir = mkdtempSync(join(tmpdir(), 'ledger-liri-'));
  const dir = mkdtempSync(join(tmpdir(), 'ledger-dir-'));
  tmpDirs.push(liriDir, dir);
  return {
    store: new ProjectStore(liriDir, new WorkItemStore(liriDir)),
    liriDir,
    dir,
  };
}

describe('ProjectStore — 有序会话账本', () => {
  it('attachSession 前插且幂等；跨实例持久化', () => {
    const { store, liriDir, dir } = makeStore();
    const project = store.create({
      workspaceId: 'default',
      name: 'p',
      sandboxPath: dir,
    });

    store.attachSession(project.id, 's1');
    store.attachSession(project.id, 's2');
    store.attachSession(project.id, 's2');

    expect(store.listSessionIds(project.id)).toEqual(['s2', 's1']);
    const reopened = new ProjectStore(liriDir, new WorkItemStore(liriDir));
    expect(reopened.listSessionIds(project.id)).toEqual(['s2', 's1']);
  });

  it('insertSessionBefore 按锚点移动；缺省追加末尾；未知会话不写', () => {
    const { store, dir } = makeStore();
    const project = store.create({
      workspaceId: 'default',
      name: 'p',
      sandboxPath: dir,
    });
    for (const id of ['s1', 's2', 's3']) store.attachSession(project.id, id);
    // 前插顺序：s3, s2, s1
    expect(store.listSessionIds(project.id)).toEqual(['s3', 's2', 's1']);

    store.insertSessionBefore(project.id, 's1', 's3');
    expect(store.listSessionIds(project.id)).toEqual(['s1', 's3', 's2']);

    store.insertSessionBefore(project.id, 's1');
    expect(store.listSessionIds(project.id)).toEqual(['s3', 's2', 's1']);

    store.insertSessionBefore(project.id, 's_missing', 's3');
    expect(store.listSessionIds(project.id)).toEqual(['s3', 's2', 's1']);
  });

  it('detachSession 幂等移除；项目不存在返回空/不抛', () => {
    const { store, dir } = makeStore();
    const project = store.create({
      workspaceId: 'default',
      name: 'p',
      sandboxPath: dir,
    });
    store.attachSession(project.id, 's1');
    store.attachSession(project.id, 's2');

    store.detachSession(project.id, 's1');
    store.detachSession(project.id, 's1');
    expect(store.listSessionIds(project.id)).toEqual(['s2']);

    expect(store.listSessionIds('proj_missing')).toEqual([]);
    expect(store.attachSession('proj_missing', 's1')).toBeNull();
  });
});
