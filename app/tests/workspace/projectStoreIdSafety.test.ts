/**
 * issue #1889：ProjectStore 所有按 id 的入口必须拒绝路径穿越/分隔符等非法 id，
 * 不能读写 storeDir 之外的 project.json。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ProjectStore } from '../../src/workspace/ProjectStore';
import { WorkItemStore } from '../../src/workspace/WorkItemStore';

const dirs: string[] = [];

function makeStore(): { store: ProjectStore; liriDir: string } {
  const liriDir = mkdtempSync(join(tmpdir(), 'proj-id-safety-'));
  dirs.push(liriDir);
  return {
    store: new ProjectStore(liriDir, new WorkItemStore(liriDir)),
    liriDir,
  };
}

afterAll(() => {
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响断言 */
    }
  }
});

describe('ProjectStore 项目 id 路径段校验（#1889）', () => {
  it('get 不读取 storeDir 之外的 project.json', () => {
    const { store, liriDir } = makeStore();
    const evilDir = join(liriDir, 'evil');
    mkdirSync(evilDir, { recursive: true });
    writeFileSync(
      join(evilDir, 'project.json'),
      JSON.stringify({
        id: 'evil',
        workspaceId: 'default',
        name: 'outside',
        status: 'active',
        sandboxPath: '/tmp/outside',
        createdAt: 'x',
        updatedAt: 'x',
      }),
      'utf-8'
    );

    for (const badId of ['../evil', '..\\evil', 'a/b', 'a..b', 'C:evil', '']) {
      expect(store.get(badId), badId).toBeNull();
    }
  });

  it('create 拒绝非法 id 且不向外部写盘', () => {
    const { store, liriDir } = makeStore();
    const sandbox = join(liriDir, 'sandbox');
    let threw = false;
    try {
      store.create({
        id: '../written',
        workspaceId: 'default',
        name: 'w',
        delaySandbox: true,
        sandboxPath: sandbox,
      });
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(existsSync(join(liriDir, 'written', 'project.json'))).toBe(false);
  });

  it('delete / getRules / saveRules 均拒绝非法 id', () => {
    const { store, liriDir } = makeStore();
    const evilDir = join(liriDir, 'evil');
    mkdirSync(evilDir, { recursive: true });
    const evilProject = join(evilDir, 'project.json');
    writeFileSync(
      evilProject,
      JSON.stringify({
        id: 'evil',
        workspaceId: 'default',
        name: 'outside',
        status: 'active',
        sandboxPath: '/tmp/outside',
        createdAt: 'x',
        updatedAt: 'x',
      }),
      'utf-8'
    );
    writeFileSync(join(liriDir, 'evil-rules.md'), 'keep', 'utf-8');

    expect(store.delete('../evil')).toBe(false);
    expect(existsSync(evilProject)).toBe(true);
    expect(readFileSync(evilProject, 'utf-8')).toContain('outside');

    expect(store.getRules('../evil')).toBe('');
    expect(() => store.saveRules('../evil', 'pwned')).toThrow();
    expect(existsSync(join(evilDir, 'rules.md'))).toBe(false);
  });
});
