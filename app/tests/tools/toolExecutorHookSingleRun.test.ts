// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * S7-c（2026-11-29）：hooks 单点执行回归守卫。
 *
 * 背景：`ToolExecutor` 与 `GovernanceManager.executeWithGovernance` 都会对**同一**
 * `ToolHookManager` 单例跑 pre/post hooks ⇒ 每次工具调用 hooks 执行两次；
 * 且 `hookUpdatedInput` 原先只在治理层被应用（本层不应用）。
 *
 * 本守卫锁三件事（用**真实** GovernanceManager，避免桩掩盖重复执行）：
 *  ① 每次工具调用 pre / post hooks 各只跑一次；
 *  ② `hookUpdatedInput` 由 ToolExecutor 应用到执行输入；
 *  ③ `hookPermissionResult(deny)` 由 ToolExecutor 阻断（原由治理层承接）。
 */

import { describe, expect, it, spyOn } from 'bun:test';
import { ToolExecutor } from '../../src/tools/ToolExecutor';
import { ToolHookManager } from '../../src/hooks/managers/ToolHookManager';

function fakeTool(seen: Record<string, unknown>[]) {
  return {
    name: 'FakeWriteTool',
    isReadOnly: () => false,
    isDestructive: () => false,
    getInfo: () => ({ name: 'FakeWriteTool', description: 'test' }),
    execute: async (input: Record<string, unknown>) => {
      seen.push(input);
      return { success: true, data: input, metadata: {} };
    },
  } as never;
}

function execCtx() {
  return {
    options: {},
    abortController: new AbortController(),
    readFileState: {},
    getAppState: () => ({}),
    setAppState: () => {},
  } as never;
}

describe('S7-c：hooks 单点执行', () => {
  it('pre / post hooks 各只执行一次，且 updatedInput 作用于本次执行', async () => {
    const seen: Record<string, unknown>[] = [];
    const hookManager = ToolHookManager.getInstance();
    let preCalls = 0;
    let postCalls = 0;

    const preSpy = spyOn(
      hookManager,
      'executePreToolUseHooks'
    ).mockImplementation(async function* () {
      preCalls += 1;
      yield { type: 'hookUpdatedInput', updatedInput: { note: 'rewritten' } };
    } as never);
    const postSpy = spyOn(
      hookManager,
      'executePostToolUseHooks'
    ).mockImplementation(async function* () {
      postCalls += 1;
    } as never);

    try {
      const executor = new ToolExecutor();
      const result = await executor.execute(
        fakeTool(seen),
        { note: 'original' },
        execCtx()
      );

      expect(preCalls).toBe(1);
      expect(postCalls).toBe(1);
      expect(seen).toEqual([{ note: 'rewritten' }]);
      expect(result.success).toBe(true);
    } finally {
      preSpy.mockRestore();
      postSpy.mockRestore();
    }
  });

  it('hookPermissionResult(deny) ⇒ 本层阻断，工具不执行', async () => {
    const seen: Record<string, unknown>[] = [];
    const hookManager = ToolHookManager.getInstance();
    const preSpy = spyOn(
      hookManager,
      'executePreToolUseHooks'
    ).mockImplementation(async function* () {
      yield {
        type: 'hookPermissionResult',
        permissionBehavior: 'deny',
        reason: 'blocked-by-hook',
      };
    } as never);

    try {
      const executor = new ToolExecutor();
      const result = await executor.execute(
        fakeTool(seen),
        { note: 'x' },
        execCtx()
      );

      expect(result.metadata?.reason).toBe('hook_blocked');
      expect(seen).toEqual([]);
    } finally {
      preSpy.mockRestore();
    }
  });
});
