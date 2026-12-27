/**
 * Phase 0.F：旧工作区数据幂等迁移到统一 ProjectStore。
 *
 * 来源：~/.pyapp/workspaces.json 注册表 + data/workspaces 下带 .workspace.json 的目录；
 * 口径：保留旧 id/name/description/sandboxPath；已有 id 或同规范路径不重复建；
 * 非法 meta 记录 errors 并继续；重复执行幂等。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ProjectStore } from '../../src/workspace/ProjectStore';
import { WorkItemStore } from '../../src/workspace/WorkItemStore';
import { migrateLegacyWorkspaces } from '../../src/workspace/LegacyWorkspaceMigration';

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响断言 */
    }
  }
});

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'ws-legacy-mig-'));
  roots.push(root);
  const liriDataDir = join(root, 'data');
  const store = new ProjectStore(liriDataDir, new WorkItemStore(liriDataDir));
  const registryPath = join(root, 'pyapp', 'workspaces.json');
  const dataWorkspacesDir = join(root, 'data', 'workspaces');
  mkdirSync(join(root, 'pyapp'), { recursive: true });
  mkdirSync(dataWorkspacesDir, { recursive: true });

  const alpha = join(dataWorkspacesDir, 'alpha');
  const gamma = join(dataWorkspacesDir, 'gamma');
  const broken = join(dataWorkspacesDir, 'broken');
  for (const dir of [alpha, gamma, broken]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(
    join(alpha, '.workspace.json'),
    JSON.stringify({ id: 'ws_alpha', name: 'Alpha', description: 'a' }),
    'utf-8'
  );
  writeFileSync(
    join(gamma, '.workspace.json'),
    JSON.stringify({ id: 'ws_gamma', name: 'Gamma', description: 'g' }),
    'utf-8'
  );
  writeFileSync(join(broken, '.workspace.json'), '{bad json', 'utf-8');
  writeFileSync(
    registryPath,
    JSON.stringify({ workspaces: { Alpha: alpha } }),
    'utf-8'
  );
  return { root, store, registryPath, dataWorkspacesDir, alpha, gamma };
}

describe('migrateLegacyWorkspaces', () => {
  it('迁移注册表与 data/workspaces 中的工作区，保留旧 id 并记录非法 meta', () => {
    const f = makeFixture();
    const result = migrateLegacyWorkspaces({
      store: f.store,
      registryPath: f.registryPath,
      dataWorkspacesDir: f.dataWorkspacesDir,
    });

    expect(result.scanned).toBe(3);
    expect(result.created).toBe(2);
    expect(result.errors.length).toBe(1);

    const projects = f.store.list();
    expect(projects.map((p) => p.id).sort()).toEqual(['ws_alpha', 'ws_gamma']);
    const alpha = projects.find((p) => p.id === 'ws_alpha')!;
    expect(alpha.name).toBe('Alpha');
    expect(alpha.description).toBe('a');
    expect(alpha.sandboxPath).toBe(f.alpha);
  });

  it('重复执行幂等：不产生重复项目', () => {
    const f = makeFixture();
    const opts = {
      store: f.store,
      registryPath: f.registryPath,
      dataWorkspacesDir: f.dataWorkspacesDir,
    };
    migrateLegacyWorkspaces(opts);
    const second = migrateLegacyWorkspaces(opts);
    expect(second.created).toBe(0);
    expect(second.skipped).toBe(2);
    expect(f.store.list().length).toBe(2);
  });

  it('同规范路径已有项目 ⇒ 跳过，不覆盖既有项目', () => {
    const f = makeFixture();
    const existing = f.store.create({
      workspaceId: 'default',
      name: 'Existing',
      sandboxPath: f.alpha,
      delaySandbox: true,
    });
    const result = migrateLegacyWorkspaces({
      store: f.store,
      registryPath: f.registryPath,
      dataWorkspacesDir: f.dataWorkspacesDir,
    });
    expect(result.created).toBe(1);
    expect(f.store.get('ws_alpha')).toBeNull();
    expect(f.store.get(existing.id)?.name).toBe('Existing');
  });
});
