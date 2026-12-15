/**
 * 项目删除后不复活（回归锁）
 *
 * 对应 `.trae/specs/项目模块前端优化方案.md` §六 回归清单「删除后后端项目不复活
 * （刷新列表不重新出现）」。
 *
 * 两种落盘布局都必须覆盖：
 *  ① 新布局 `<projects>/<id>/project.json`；
 *  ② 旧布局 `<projects>/<id>.json`（`list()` 会惰性迁移旧文件 ⇒ 若删除只删目录，
 *     下次列表会把它重新迁移出来，项目"复活"——BUG-4 的根因）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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

function makeStore(): {
  store: ProjectStore;
  liriDir: string;
  storeDir: string;
} {
  const liriDir = mkdtempSync(join(tmpdir(), 'proj-del-liri-'));
  tmpDirs.push(liriDir);
  const store = new ProjectStore(liriDir, new WorkItemStore(liriDir));
  // 与 ProjectStore.PROJECTS_DIR 对齐：<liriDir>/projects
  return { store, liriDir, storeDir: join(liriDir, 'projects') };
}

describe('ProjectStore.delete — 删除后列表不复活', () => {
  it('新布局：删除后 list 为空，且目录不再存在', () => {
    const { store, storeDir } = makeStore();
    const project = store.create({ workspaceId: 'default', name: 'p-new' });
    expect(existsSync(join(storeDir, project.id, 'project.json'))).toBe(true);

    expect(store.delete(project.id)).toBe(true);
    expect(existsSync(join(storeDir, project.id))).toBe(false);

    // 刷新列表（相当于前端重新拉取）不得重新出现
    expect(store.list().map((p) => p.id)).not.toContain(project.id);
    expect(store.get(project.id)).toBeNull();
  });

  it('旧布局 legacy-only：删除后旧 json 被清理，list 不再把它迁移复活', () => {
    const { store, storeDir } = makeStore();
    // 构造从未迁移过的旧格式项目（只有 <id>.json，没有目录）
    const id = 'legacy_proj_1';
    const now = new Date().toISOString();
    mkdirSync(storeDir, { recursive: true });
    writeFileSync(
      join(storeDir, `${id}.json`),
      JSON.stringify({
        id,
        workspaceId: 'default',
        name: 'legacy',
        description: '',
        status: 'active',
        phase: 'active',
        createdAt: now,
        updatedAt: now,
      }),
      'utf-8'
    );
    expect(existsSync(join(storeDir, `${id}.json`))).toBe(true);

    expect(store.delete(id)).toBe(true);

    // 旧文件必须一并删除，否则 list 的惰性迁移会把它重新写回新布局
    expect(existsSync(join(storeDir, `${id}.json`))).toBe(false);
    expect(store.list().map((p) => p.id)).not.toContain(id);
    expect(existsSync(join(storeDir, id, 'project.json'))).toBe(false);
  });
});
