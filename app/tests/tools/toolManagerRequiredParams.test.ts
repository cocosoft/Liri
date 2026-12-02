/**
 * §41.4 续（2026-10-23）：**HTTP/CoreAPI 路径**的必填参数前置校验
 *
 * 背景：主聊天链（`ToolRegistry.executeTool`）与 PDCA（`stepExecution`）已 fail-closed，
 * 但 `CoreAPIImpl.executeTool` → `ToolManager.executeTool` 此前未校验 ⇒ 缺参仍会进工具内部
 * 裸抛（实测 `file_write`：`path.dirname(undefined)`）。本文件锁定：
 *  ① 缺必填参数 ⇒ 不执行工具，返回 `success:false` + 缺哪个参数 + 本次收到的键；
 *  ② 参数齐全 ⇒ 正常执行（不误伤）。
 */
import { describe, test, expect } from 'bun:test';
import { ToolManager } from '../../src/tools/ToolManager';
import { ToolRegistry } from '../../src/tools/ToolRegistry';
import { mapToolExecutionResult } from '../../src/runtime/api/sessionAgentOps';
import type { Tool } from '../../src/tools/types/Tool';

const TOOL_NAME = 'required_param_probe';

const PARAMS = [
  {
    name: 'file_path',
    type: 'string',
    description: '目标文件路径',
    required: true,
  },
  {
    name: 'content',
    type: 'string',
    description: '写入内容',
    required: false,
  },
];

function createProbeTool(calls: { count: number }): Tool {
  return {
    name: TOOL_NAME,
    description: '必填参数校验探针',
    params: PARAMS,
    execute: async () => {
      calls.count += 1;
      return { success: true, data: { ok: true } };
    },
    getInfo: () => ({
      name: TOOL_NAME,
      description: '必填参数校验探针',
      params: PARAMS,
    }),
  } as unknown as Tool;
}

function createManager(calls: { count: number }): ToolManager {
  const manager = new ToolManager({
    loadBuiltinTools: false,
    registry: new ToolRegistry(),
  });
  manager.registerTool(createProbeTool(calls));
  return manager;
}

describe('ToolManager.executeTool：HTTP/CoreAPI 路径必填参数校验', () => {
  test('缺必填参数 ⇒ fail-closed，不执行工具，并给出可操作提示', async () => {
    const calls = { count: 0 };
    const manager = createManager(calls);

    const result = (await manager.executeTool(TOOL_NAME, {}, {})) as {
      success?: boolean;
      error?: string;
      newMessages?: Array<{ content: string }>;
    };

    expect(calls.count).toBe(0);
    expect(result.success).toBe(false);
    expect(result.error).toContain('file_path');
    expect(result.newMessages?.[0]?.content).toContain('file_path');
    expect(result.newMessages?.[0]?.content).toContain('（空）');
  });

  test('缺必填参数时提示本次收到的参数键（便于模型自纠）', async () => {
    const calls = { count: 0 };
    const manager = createManager(calls);

    const result = (await manager.executeTool(
      TOOL_NAME,
      { content: 'hello' },
      {}
    )) as { success?: boolean; newMessages?: Array<{ content: string }> };

    expect(calls.count).toBe(0);
    expect(result.success).toBe(false);
    expect(result.newMessages?.[0]?.content).toContain('content');
  });

  test('参数齐全 ⇒ 正常执行（不误伤）', async () => {
    const calls = { count: 0 };
    const manager = createManager(calls);

    const result = (await manager.executeTool(
      TOOL_NAME,
      { file_path: '/tmp/probe.txt', content: 'hello' },
      // 本用例只测「参数齐全不误伤」⇒ 显式声明上游已授权（默认档对未声明工具会 ask）
      { policyContext: { permissionAuthorized: true } } as never
    )) as { success?: boolean; data?: { ok?: boolean } };

    expect(calls.count).toBe(1);
    expect(result.success).toBe(true);
    expect(result.data?.ok).toBe(true);
  });

  test('缺参失败必须带机器可读归因（failureKind=tool_error）', async () => {
    const calls = { count: 0 };
    const manager = createManager(calls);

    const result = (await manager.executeTool(TOOL_NAME, {}, {})) as {
      failureKind?: string;
    };

    expect(calls.count).toBe(0);
    expect(result.failureKind).toBe('tool_error');
  });
});

/**
 * 2026-12-02（治理复核）：HTTP/CoreAPI 入口的**预检**。
 *
 * 背景（真机）：该入口此前先 `authorizeToolCall`、后校验必填参数 ⇒ `bash {}` 这类
 * 注定失败的调用会先留下「待批准」审批卡，批准后仍因缺参失败（审批噪音）。
 * 预检必须：不执行、不授权，直接返回缺参失败。
 */
describe('ToolManager.validateToolInput：发卡前的必填参数预检', () => {
  test('缺参 ⇒ 返回失败结果且不执行工具', () => {
    const calls = { count: 0 };
    const manager = createManager(calls);

    const failure = manager.validateToolInput(TOOL_NAME, {}) as {
      success?: boolean;
      error?: string;
      failureKind?: string;
    } | null;

    expect(calls.count).toBe(0);
    expect(failure?.success).toBe(false);
    expect(failure?.failureKind).toBe('tool_error');
    expect(failure?.error).toContain('file_path');
  });

  test('参数齐全 ⇒ null（交给后续授权/执行）', () => {
    const calls = { count: 0 };
    const manager = createManager(calls);

    expect(
      manager.validateToolInput(TOOL_NAME, { file_path: '/tmp/probe.txt' })
    ).toBeNull();
    expect(calls.count).toBe(0);
  });

  test('工具不存在 ⇒ null（不越权代办 not_found 语义）', () => {
    const calls = { count: 0 };
    const manager = createManager(calls);

    expect(manager.validateToolInput('no_such_tool', {})).toBeNull();
  });
});

/**
 * 2026-12-02（治理复核）：`/v1/tools/:name/execute` 出口的失败判据。
 *
 * 与聊天链路 `toolResultPostProcess.ts` 同源：带 `error` 且未显式声明 success ⇒ 失败；
 * 失败但未归因 ⇒ `tool_error`（不留空归因，INV-EC-O2）。
 */
describe('mapToolExecutionResult：HTTP 出口的 success/failureKind 判据', () => {
  const call = {
    id: 'probe-call',
    name: 'probe',
    arguments: {},
  } as unknown as Parameters<typeof mapToolExecutionResult>[0];

  test('仅带 error ⇒ success=false 且归因 tool_error', () => {
    const r = mapToolExecutionResult(call, { error: 'boom' }, 5);
    expect(r.success).toBe(false);
    expect(r.failureKind).toBe('tool_error');
  });

  test('显式失败归因原样透传', () => {
    const r = mapToolExecutionResult(
      call,
      { success: false, error: 'no browser', failureKind: 'env_unavailable' },
      5
    );
    expect(r.success).toBe(false);
    expect(r.failureKind).toBe('env_unavailable');
  });

  test('成功结果 ⇒ success=true 且无失败归因', () => {
    const r = mapToolExecutionResult(
      call,
      { success: true, data: { ok: 1 } },
      5
    );
    expect(r.success).toBe(true);
    expect(r.failureKind).toBeNull();
  });
});
