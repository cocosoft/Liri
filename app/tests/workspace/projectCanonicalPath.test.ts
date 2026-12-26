/**
 * Phase 0.A：工作区路径规范化与唯一性（对标 DSH WorkspaceRegistry 的 realpath 唯一键）。
 *
 * 口径：
 * - 同一规范目录（含尾斜杠/符号链接/Windows 大小写变体）重复 create ⇒ 返回既有实体，不产生重复项目；
 * - 存储的 sandboxPath 为规范路径（存在目录时为 realpath）；
 * - relocate 到已被其他项目占用的目录 ⇒ 明确拒绝，原项目不变；
 * - relocate 到自身路径的别名 ⇒ noop。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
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

function makeStore(): { store: ProjectStore; liriDir: string; dir: string } {
  const liriDir = mkdtempSync(join(tmpdir(), 'canon-liri-'));
  const dir = mkdtempSync(join(tmpdir(), 'canon-dir-'));
  tmpDirs.push(liriDir, dir);
  return {
    store: new ProjectStore(liriDir, new WorkItemStore(liriDir)),
    liriDir,
    dir,
  };
}

function makeDirLink(target: string, link: string): boolean {
  try {
    symlinkSync(
      target,
      link,
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    return true;
  } catch {
    return false;
  }
}

describe('ProjectStore — 规范路径与重复工作区', () => {
  it('同一目录重复 create（含尾部分隔符）返回既有项目，不产生第二条记录', () => {
    const { store, dir } = makeStore();
    const first = store.create({
      workspaceId: 'default',
      name: 'first',
      sandboxPath: dir,
    });
    const trailing =
      dir.endsWith('\\') || dir.endsWith('/')
        ? dir
        : `${dir}${process.platform === 'win32' ? '\\' : '/'}`;
    const second = store.create({
      workspaceId: 'default',
      name: 'second',
      sandboxPath: trailing,
    });

    expect(second.id).toBe(first.id);
    expect(store.list().filter((p) => p.id === first.id)).toHaveLength(1);
    expect(
      store.list().filter((p) => p.sandboxPath === first.sandboxPath)
    ).toHaveLength(1);
  });

  it('通过符号链接/目录联接指向同一目录 ⇒ 去重为同一项目，并存储规范路径', () => {
    const { store, dir } = makeStore();
    const link = join(
      dir,
      '..',
      `canon-link-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    if (!makeDirLink(dir, link)) return; // 环境不允许创建链接时跳过该场景
    tmpDirs.push(link);

    const first = store.create({
      workspaceId: 'default',
      name: 'real',
      sandboxPath: dir,
    });
    const second = store.create({
      workspaceId: 'default',
      name: 'alias',
      sandboxPath: link,
    });

    expect(second.id).toBe(first.id);
    expect(first.sandboxPath).toBe(realpathSync(dir));
    expect(store.list().filter((p) => p.id === first.id)).toHaveLength(1);
  });

  it('Windows 大小写变体视为同一路径', () => {
    if (process.platform !== 'win32') return;
    const { store, dir } = makeStore();
    const first = store.create({
      workspaceId: 'default',
      name: 'case-a',
      sandboxPath: dir,
    });
    const second = store.create({
      workspaceId: 'default',
      name: 'case-b',
      sandboxPath: dir.toUpperCase(),
    });
    expect(second.id).toBe(first.id);
    expect(store.list()).toHaveLength(1);
  });

  it('relocate 到已被其他项目占用的目录 ⇒ 抛错且原项目路径不变', () => {
    const { store, dir } = makeStore();
    const otherDir = mkdtempSync(join(dir, 'other-'));
    tmpDirs.push(otherDir);
    const a = store.create({
      workspaceId: 'default',
      name: 'a',
      sandboxPath: dir,
    });
    const b = store.create({
      workspaceId: 'default',
      name: 'b',
      sandboxPath: otherDir,
    });

    expect(() => store.relocate(a.id, otherDir)).toThrow(/已被其他项目/);
    expect(store.get(a.id)?.sandboxPath).toBe(a.sandboxPath);
    expect(store.get(b.id)?.sandboxPath).toBe(b.sandboxPath);
    expect(store.get(b.id)).not.toBeNull();
  });

  it('relocate 到自身目录的别名（尾斜杠/链接）⇒ noop', () => {
    const { store, dir } = makeStore();
    const project = store.create({
      workspaceId: 'default',
      name: 'alias-relocate',
      sandboxPath: dir,
    });
    const link = join(
      dir,
      '..',
      `canon-reloc-link-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    if (!makeDirLink(dir, link)) {
      const trailing =
        dir.endsWith('\\') || dir.endsWith('/')
          ? dir
          : `${dir}${process.platform === 'win32' ? '\\' : '/'}`;
      const result = store.relocate(project.id, trailing);
      expect(result?.noop).toBe(true);
      return;
    }
    tmpDirs.push(link);
    const result = store.relocate(project.id, link);
    expect(result?.noop).toBe(true);
    expect(store.get(project.id)?.sandboxPath).toBe(project.sandboxPath);
  });

  it('缺失目录的延迟创建仍可创建，但同一解析路径不重复', () => {
    const { store, dir } = makeStore();
    const missing = join(dir, 'future');
    expect(existsSync(missing)).toBe(false);
    const first = store.create({
      workspaceId: 'default',
      name: 'delayed',
      sandboxPath: missing,
      delaySandbox: true,
    });
    const second = store.create({
      workspaceId: 'default',
      name: 'delayed-2',
      sandboxPath: `${missing}/`,
      delaySandbox: true,
    });
    expect(second.id).toBe(first.id);
    expect(existsSync(missing)).toBe(false);
  });
});
