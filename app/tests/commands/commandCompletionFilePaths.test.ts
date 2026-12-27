import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

import { CommandCompletionManager } from '../../src/commands/completion/CommandCompletionManager';
import { CommandRegistry } from '../../src/commands/registry/CommandRegistry';
import type { Command } from '../../src/commands/types/index';

function setup(): CommandCompletionManager {
  const registry = new CommandRegistry();
  registry.register({
    type: 'action',
    name: 'edit',
    description: 'edit file',
    loadedFrom: 'builtin',
  } as Command);
  return new CommandCompletionManager(registry);
}

function makeTempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), 'cmd-completion-paths-'));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe('CommandCompletionManager 文件补全路径前缀', () => {
  it('空参数补全列出当前目录普通文件与目录', () => {
    const manager = setup();
    const { dir, cleanup } = makeTempDir();
    const originalCwd = process.cwd();
    try {
      mkdirSync(path.join(dir, 'sub'));
      writeFileSync(path.join(dir, 'alpha.txt'), '');
      writeFileSync(path.join(dir, '.hidden'), '');
      process.chdir(dir);

      const values = manager.getCompletions('/edit ').map((item) => item.value);
      expect(values).toContain('alpha.txt');
      expect(values).toContain('sub/');
    } finally {
      process.chdir(originalCwd);
      cleanup();
    }
  });

  it('目录结尾带分隔符列出目录内部项', () => {
    const manager = setup();
    const { dir, cleanup } = makeTempDir();
    try {
      const sub = path.join(dir, 'sub');
      mkdirSync(sub);
      writeFileSync(path.join(sub, 'one.txt'), '');
      writeFileSync(path.join(sub, 'two.txt'), '');
      mkdirSync(path.join(sub, 'nested'));

      const values = manager
        .getCompletions(`/edit ${sub}${path.sep}`)
        .map((item) => item.value);
      expect(values).toContain(path.join(sub, 'one.txt'));
      expect(values).toContain(path.join(sub, 'two.txt'));
      expect(values).toContain(path.join(sub, 'nested') + '/');
    } finally {
      cleanup();
    }
  });

  it('普通路径前缀仍正确过滤', () => {
    const manager = setup();
    const { dir, cleanup } = makeTempDir();
    try {
      const sub = path.join(dir, 'sub');
      mkdirSync(sub);
      writeFileSync(path.join(sub, 'one.txt'), '');
      writeFileSync(path.join(sub, 'two.txt'), '');

      const values = manager
        .getCompletions(`/edit ${path.join(sub, 'o')}`)
        .map((item) => item.value);
      expect(values).toEqual([path.join(sub, 'one.txt')]);
    } finally {
      cleanup();
    }
  });
});
