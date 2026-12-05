/**
 * P2-7（2026-12-05）：命令型 Hook 的 cwd 验收。
 *
 * 判据（报告 §11.9）：
 * 1. `context.cwd` 优先于进程 cwd；
 * 2. 无 `context.cwd` ⇒ 回落 `resolveProjectRoot()`（不再取进程 cwd）。
 *
 * 用"相对路径落盘标记"验证真实 spawn 的工作目录：命令只会写到实际 cwd 下。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { PermissionMode } from '@openliri/infra/permission/PermissionMode';
import { ToolHookManager } from '../../src/hooks/managers/ToolHookManager';

const manager = ToolHookManager.getInstance();
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function buildContext(toolName: string, cwd?: string) {
  return {
    toolName,
    toolUseID: `test-${toolName}`,
    input: {},
    permissionMode: 'default' as PermissionMode,
    cwd,
  };
}

async function drain(generator: AsyncGenerator<unknown>): Promise<void> {
  for await (const _ of generator) {
    // 消费到结束；断言只看标记文件落点
  }
}

const WRITE_MARKER = 'echo marker > hook-cwd-marker.txt';

describe('ToolHookManager 命令型 Hook 的 cwd', () => {
  it('context.cwd 优先：标记写在会话 cwd，而不是进程 cwd', async () => {
    const dir = makeTempDir('liri-hook-cwd-');
    const toolName = 'zz_hook_cwd_context';
    manager.registerPreToolUseHook(toolName, { command: WRITE_MARKER });

    await drain(
      manager.executePreToolUseHooks(buildContext(toolName, dir), {
        timeoutMs: 15000,
      })
    );

    expect(existsSync(join(dir, 'hook-cwd-marker.txt'))).toBe(true);
    expect(existsSync(join(process.cwd(), 'hook-cwd-marker.txt'))).toBe(false);
  });

  it('缺省回落 resolveProjectRoot()：标记写在项目根', async () => {
    const dir = makeTempDir('liri-hook-fallback-');
    const toolName = 'zz_hook_cwd_fallback';
    manager.registerPreToolUseHook(toolName, { command: WRITE_MARKER });

    const previous = process.env.LIRI_PROJECT_DIR;
    process.env.LIRI_PROJECT_DIR = dir;
    try {
      await drain(
        manager.executePreToolUseHooks(buildContext(toolName), {
          timeoutMs: 15000,
        })
      );
    } finally {
      if (previous === undefined) delete process.env.LIRI_PROJECT_DIR;
      else process.env.LIRI_PROJECT_DIR = previous;
    }

    expect(existsSync(join(dir, 'hook-cwd-marker.txt'))).toBe(true);
    expect(existsSync(join(process.cwd(), 'hook-cwd-marker.txt'))).toBe(false);
  });
});

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});
