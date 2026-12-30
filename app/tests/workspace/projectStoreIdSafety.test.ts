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

  it('list 跳过 id 与目录名不一致/非法的新格式项目，且与 get 口径一致（issue #2551）', () => {
    const { store, liriDir } = makeStore();
    const storeDir = join(liriDir, 'projects');
    const projectJson = (id: string, name: string) =>
      JSON.stringify({
        id,
        workspaceId: 'default',
        name,
        status: 'active',
        sandboxPath: join(liriDir, 'sandbox'),
        createdAt: 'x',
        updatedAt: 'x',
      });

    // 目录 foo 内却是 id=bar（不一致）
    mkdirSync(join(storeDir, 'foo'), { recursive: true });
    writeFileSync(
      join(storeDir, 'foo', 'project.json'),
      projectJson('bar', 'ghost'),
      'utf-8'
    );
    // 目录名含 ..（非法路径段）
    mkdirSync(join(storeDir, 'bad..dir'), { recursive: true });
    writeFileSync(
      join(storeDir, 'bad..dir', 'project.json'),
      projectJson('bad..dir', 'unsafe'),
      'utf-8'
    );

    const list = store.list();
    expect(list.map((p) => p.id)).toEqual([]);
    expect(store.get('bar')).toBeNull();
    expect(store.get('foo')).toBeNull();
    expect(store.get('bad..dir')).toBeNull();
  });

  it('损坏新目录不遮蔽同名合法 legacy 项目（issue #2551）', () => {
    const { store, liriDir } = makeStore();
    const storeDir = join(liriDir, 'projects');
    const legacyProject = {
      id: 'foo',
      workspaceId: 'default',
      name: '合法旧项目',
      status: 'active',
      sandboxPath: join(liriDir, 'sandbox'),
      createdAt: 'x',
      updatedAt: 'x',
    };
    mkdirSync(join(storeDir, 'foo'), { recursive: true });
    writeFileSync(
      join(storeDir, 'foo', 'project.json'),
      JSON.stringify({ ...legacyProject, id: 'bar', name: 'ghost' }),
      'utf-8'
    );
    writeFileSync(
      join(storeDir, 'foo.json'),
      JSON.stringify(legacyProject),
      'utf-8'
    );

    const list = store.list();
    const matches = list.filter((p) => p.id === 'foo');
    expect(matches).toHaveLength(1);
    expect(matches[0]?.name).toBe('合法旧项目');
    expect(list.some((p) => p.id === 'bar')).toBe(false);
    expect(store.get('foo')?.name).toBe('合法旧项目');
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
