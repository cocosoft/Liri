/**
 * 2026-12-08：Windows cmd 下 POSIX 工具**执行前预检**。
 *
 * 真机 `session_mxene16h360a2fef4b`：`bun test | tail -40` 连续 3 次白跑
 *（失败后才给等价写法）。本组钉住：
 *  - `tail/head/wc/...` 在 win32 下预检命中；
 *  - `mkdir` 是 cmd 自带，不拦截；
 *  - 非 win32 不拦截；
 *  - `execute` 命中后直接返回 env_unavailable，不进入真实执行。
 */
import { describe, expect, it, spyOn } from 'bun:test';

import { findUnavailablePosixOnCmd } from '@openliri/tool-runtime/bash/cmdBuiltinHint';
import { BashTool } from '@openliri/tool-runtime/bash/BashTool';
import { ApprovedCommandRegistry } from '@openliri/infra/permission/ApprovedCommandRegistry';
import type { ToolUseContext } from '../../src/tools/types/Tool.js';

function makeContext(): ToolUseContext {
  return {
    sessionId: 'sess-posix-preflight',
    options: {} as ToolUseContext['options'],
    abortController: new AbortController(),
    readFileState: {},
  } as unknown as ToolUseContext;
}

describe('findUnavailablePosixOnCmd（执行前预检）', () => {
  it('win32：管道末段 tail 命中', () => {
    expect(
      findUnavailablePosixOnCmd('cd app && bun test | tail -40', 'win32')
    ).toMatchObject({ token: 'tail' });
  });

  it('win32：xargs / tee 命中', () => {
    expect(
      findUnavailablePosixOnCmd('echo a | xargs echo', 'win32')
    ).toMatchObject({ token: 'xargs' });
    expect(
      findUnavailablePosixOnCmd('echo a | tee out.txt', 'win32')
    ).toMatchObject({ token: 'tee' });
  });

  it('win32：mkdir 是 cmd 自带，不拦截', () => {
    expect(findUnavailablePosixOnCmd('mkdir out', 'win32')).toBeNull();
  });

  it('非 win32：不拦截', () => {
    expect(
      findUnavailablePosixOnCmd('bun test | tail -40', 'linux')
    ).toBeNull();
  });

  it('win32：正常命令不命中', () => {
    expect(findUnavailablePosixOnCmd('git status --short', 'win32')).toBeNull();
  });
});

describe('BashTool 预检：不 spawn', () => {
  it('win32 下 tail 预检直接失败，不进入执行', async () => {
    if (process.platform !== 'win32') return;
    const reg = new ApprovedCommandRegistry(60_000, false);
    try {
      const tool = new BashTool(reg);
      const execSpy = spyOn(
        tool as unknown as {
          runCommandAndBuildResult: (p: unknown) => Promise<unknown>;
        },
        'runCommandAndBuildResult'
      );
      const result = await tool.execute(
        { command: 'bun test 2>&1 | tail -40' },
        makeContext()
      );

      expect(result.failureKind).toBe('env_unavailable');
      expect(String(result.error)).toContain('tail');
      // P1-2（2026-12-08）：不止报"没有 tail"，还要说明输出已自动截断（不必再管道截取）
      expect(String(result.error)).toContain('输出已自动截断');
      expect(execSpy).not.toHaveBeenCalled();
      execSpy.mockRestore();
    } finally {
      reg.dispose();
    }
  });
});
