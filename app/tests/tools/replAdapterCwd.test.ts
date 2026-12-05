/**
 * P1-3（2026-12-05）：REPL 启动必须使用 `context.options.cwd`。
 *
 * 修复前 `REPLToolAdapter` 调 `startREPL(language)` 不传 cwd ⇒ 子进程继承进程 cwd
 * （安装版 = 安装目录）。本用例在真实 REPL 里执行 `os.getcwd()` 验证落点。
 * 无 python / 写隔离不可用（CI 沙箱能力缺失）时按既有口径跳过。
 */
import { describe, expect, test, afterAll } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPLToolAdapter } from '@openliri/tool-code/adapters/REPLToolAdapter';
import { replSessionManager } from '@openliri/tool-code/repl/REPLSessionManager';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/Tool';
import { getEmptyToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { isShellWriteIsolationEffective } from '@modules/sandbox';

const pythonAvailable = (() => {
  try {
    return spawnSync('python', ['--version'], { stdio: 'pipe' }).status === 0;
  } catch {
    return false;
  }
})();
const canSpawn = pythonAvailable && isShellWriteIsolationEffective();
const cwd = mkdtempSync(join(tmpdir(), 'repl-adapter-cwd-'));

afterAll(() => {
  replSessionManager.clearSessions();
  try {
    rmSync(cwd, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    });
  } catch {
    /* best-effort */
  }
});

describe('P1-3：REPL 适配器传递上下文 cwd', () => {
  test.skipIf(!canSpawn)(
    'start 后的子进程 cwd = context.options.cwd',
    async () => {
      const adapter = new REPLToolAdapter();
      const empty = getEmptyToolUseContext();
      const context = {
        ...empty,
        options: { ...empty.options, cwd },
      } as ToolUseContext;

      const started = await adapter.execute(
        { action: 'start', language: 'python' },
        context
      );
      expect(started.success).toBe(true);
      const sessionId = (started.data as { sessionId?: string })?.sessionId;
      expect(sessionId).toBeTruthy();

      try {
        const printed = await adapter.execute(
          {
            action: 'execute',
            sessionId,
            code: 'import os\nprint(os.getcwd())',
          },
          context
        );
        const data = printed.data as { output?: string } | undefined;
        const output = `${data?.output ?? ''}${printed.output ?? ''}`;
        const normalized = output.toLowerCase().replace(/\\/g, '/');
        expect(normalized).toContain(cwd.toLowerCase().replace(/\\/g, '/'));
      } finally {
        await adapter.execute({ action: 'stop', sessionId }, context);
      }
    }
  );
});
