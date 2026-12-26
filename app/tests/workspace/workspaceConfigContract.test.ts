/**
 * Phase 3.2：工作区 `.liri` 配置契约统一入口。
 *
 * 钉住：配置文件/子目录清单是单一事实源；路径全部经契约函数构造；
 * JSON 读取区分“缺失/有效/非法”三种结果，非法配置 fail-loud。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  WORKSPACE_CONFIG_FILES,
  WORKSPACE_CONFIG_SUBDIRS,
  readWorkspaceJsonConfig,
  workspaceConfigPath,
} from '../../src/workspace/WorkspaceConfigContract';
import { WORKSPACE_CONFIG_DIR_NAME } from '@openliri/infra/environment';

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

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'ws-config-'));
  roots.push(root);
  return root;
}

describe('WorkspaceConfigContract', () => {
  it('配置文件与子目录清单包含 worktree 环境契约', () => {
    expect(WORKSPACE_CONFIG_FILES).toMatchObject({
      config: 'config.json',
      rules: 'rules.md',
      knowledge: 'knowledge.json',
      tools: 'tools.json',
      memory: 'memory.json',
      worktreeEnvironment: 'environments/worktree.json',
    });
    expect(WORKSPACE_CONFIG_SUBDIRS).toContain('environments');
  });

  it('workspaceConfigPath 始终落在 .liri 下', () => {
    const root = makeRoot();
    const path = workspaceConfigPath(root, 'worktreeEnvironment');
    expect(path).toBe(
      join(root, WORKSPACE_CONFIG_DIR_NAME, 'environments', 'worktree.json')
    );
  });

  it('JSON 读取：缺失 ⇒ null；有效 ⇒ 对象；非法 ⇒ fail-loud', () => {
    const root = makeRoot();
    expect(readWorkspaceJsonConfig(root, 'config')).toEqual({
      ok: true,
      value: null,
    });

    const dir = join(root, WORKSPACE_CONFIG_DIR_NAME);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.json'), '{"name":"demo"}', 'utf-8');
    const valid = readWorkspaceJsonConfig<{ name: string }>(root, 'config');
    expect(valid.ok).toBe(true);
    if (valid.ok) expect(valid.value?.name).toBe('demo');

    mkdirSync(join(dir, 'environments'), { recursive: true });
    writeFileSync(join(dir, 'environments', 'worktree.json'), '{bad', 'utf-8');
    const invalid = readWorkspaceJsonConfig(root, 'worktreeEnvironment');
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.error).toContain('worktree');
  });
});
