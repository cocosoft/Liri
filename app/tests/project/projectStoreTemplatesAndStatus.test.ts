import { describe, it, expect, afterAll } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, sep } from 'path';
import { ProjectStore } from '@modules/workspace/ProjectStore';
import { WorkItemStore } from '@modules/workspace/WorkItemStore';
import { runWithPrincipal } from '@openliri/kernel/identity/requestScope';
import { resolveScopedWorkspaceRoot } from '@openliri/infra/environment';

const liriDir = mkdtempSync(join(tmpdir(), 'project-store-templates-'));

afterAll(() => {
  try {
    rmSync(liriDir, { force: true, recursive: true });
  } catch {
    /* 清理失败不阻断 */
  }
});

function makeStore(): ProjectStore {
  return new ProjectStore(liriDir, new WorkItemStore(liriDir));
}

describe('ProjectStore — 模板返回值隔离', () => {
  it('修改 getTemplates/getTemplate 返回值不污染后续调用', () => {
    const store = makeStore();
    const originalName = store.getTemplates()[0].name;
    const first = store.getTemplates();
    first[0].name = 'HACK';
    first[0].defaultTags!.push('HACK');
    first[0].checklist!.push('HACK');

    const second = store.getTemplates();
    expect(second[0].name).toBe(originalName);
    expect(second[0].defaultTags).not.toContain('HACK');
    expect(second[0].checklist).not.toContain('HACK');

    const template = store.getTemplate('bug');
    expect(template).toBeDefined();
    const originalBugName = template!.name;
    template!.name = 'HACK';
    template!.defaultTags!.push('HACK');
    const next = store.getTemplate('bug');
    expect(next?.name).toBe(originalBugName);
    expect(next?.defaultTags).not.toContain('HACK');
  });
});

describe('ProjectStore.removeWorkItem — 未关联 no-op', () => {
  it('移除未关联工作项不刷新 updatedAt 且不写盘；已关联正常移除', () => {
    const store = makeStore();
    const p = store.create({
      workspaceId: 'default',
      name: 'p-remove',
      delaySandbox: true,
    });
    store.save({ ...p, updatedAt: '2020-01-01T00:00:00.000Z' });

    const noop = store.removeWorkItem(p.id, 'missing-work-item');
    expect(noop?.updatedAt).toBe('2020-01-01T00:00:00.000Z');
    expect(store.get(p.id)?.updatedAt).toBe('2020-01-01T00:00:00.000Z');

    store.addWorkItem(p.id, 'w1');
    expect(store.get(p.id)?.workItemIds).toEqual(['w1']);
    const removed = store.removeWorkItem(p.id, 'w1');
    expect(removed?.workItemIds).toEqual([]);
    expect(store.get(p.id)?.workItemIds).toEqual([]);
  });
});

describe('ProjectStore.relocate — 同路径归一化 noop', () => {
  it('同目录带尾部分隔符判定 noop；真正换目录正常保存', () => {
    const store = makeStore();
    const dir = join(liriDir, 'sandbox-relocate');
    const other = join(liriDir, 'sandbox-other');
    mkdirSync(dir, { recursive: true });
    mkdirSync(other, { recursive: true });
    const p = store.create({
      workspaceId: 'default',
      name: 'p-relocate',
      sandboxPath: dir,
    });

    const noop = store.relocate(p.id, dir + sep);
    expect(noop?.noop).toBe(true);
    expect(noop?.project.sandboxPath).toBe(dir);
    expect(store.get(p.id)?.sandboxPath).toBe(dir);

    const moved = store.relocate(p.id, other);
    expect(moved?.noop).toBe(false);
    expect(moved?.project.sandboxPath).toBe(other);
    expect(store.get(p.id)?.sandboxPath).toBe(other);
  });
});

describe('ProjectStore.list — legacy 异名文件防护', () => {
  it('legacy 文件名与内部 id 不一致时跳过，不覆盖已有新项目', () => {
    const caseDir = join(liriDir, 'legacy-mismatch-case');
    const store = new ProjectStore(caseDir, new WorkItemStore(caseDir));
    const project = store.create({
      workspaceId: 'default',
      name: '新项目',
      delaySandbox: true,
    });
    const storeDir = join(caseDir, 'projects');
    writeFileSync(
      join(storeDir, 'ghost.json'),
      JSON.stringify({ ...project, name: '旧覆盖' }),
      'utf8'
    );

    const list = store.list();
    const matches = list.filter((p) => p.id === project.id);
    expect(matches).toHaveLength(1);
    expect(matches[0].name).toBe('新项目');
    expect(existsSync(join(storeDir, 'ghost', 'project.json'))).toBe(false);
  });
});

describe('ProjectStore.create — sandboxPath 租户边界 (#2326)', () => {
  it('已认证身份默认落租户工作区根；显式指定根外路径被拒', () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'project-store-scoped-'));
    const prev = process.env.LIRI_DATA_DIR;
    process.env.LIRI_DATA_DIR = dataRoot;
    try {
      const principal = {
        tenantId: 'tenant-a',
        userId: 'user-a',
        roles: ['user'],
      };
      const scopedRoot = resolveScopedWorkspaceRoot(principal);
      const store = new ProjectStore(dataRoot, new WorkItemStore(dataRoot));

      const project = runWithPrincipal(principal, () =>
        store.create({
          workspaceId: 'default',
          name: 'scoped-default',
          delaySandbox: true,
        })
      );
      expect(project.sandboxPath!.startsWith(scopedRoot)).toBe(true);

      const outside = mkdtempSync(join(tmpdir(), 'project-store-outside-'));
      try {
        expect(() =>
          runWithPrincipal(principal, () =>
            store.create({
              workspaceId: 'default',
              name: 'scoped-outside',
              sandboxPath: outside,
              delaySandbox: true,
            })
          )
        ).toThrow(/工作区根/);
      } finally {
        rmSync(outside, { force: true, recursive: true });
      }
    } finally {
      if (prev === undefined) delete process.env.LIRI_DATA_DIR;
      else process.env.LIRI_DATA_DIR = prev;
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });
});

describe('ProjectStore.update — completedAt 生命周期', () => {
  it('completed 改为 paused 时清理 completedAt；仅改名保持原值', () => {
    const store = makeStore();
    const project = store.create({
      workspaceId: 'default',
      name: 'p-status',
      delaySandbox: true,
    });
    const completed = store.update(project.id, { status: 'completed' });
    expect(completed?.completedAt).toBeDefined();

    const paused = store.update(project.id, { status: 'paused' });
    expect(paused?.completedAt).toBeUndefined();

    const completed2 = store.update(project.id, { status: 'completed' });
    const renamed = store.update(project.id, { name: 'p-renamed' });
    expect(renamed?.completedAt).toBe(completed2?.completedAt);
  });
});
