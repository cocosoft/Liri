import { describe, it, expect, afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ProjectStore } from '@modules/workspace/ProjectStore';
import { WorkItemStore } from '@modules/workspace/WorkItemStore';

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
