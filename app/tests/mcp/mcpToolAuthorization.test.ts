/**
 * MCP `CallTool` 入口统一授权回归（2027-01-02）
 *
 * 背景：`app/src/entrypoints/mcp.ts` 此前直接 `tool.call(...)`，绕过
 * `ToolManager.executeTool` → `authorizeToolCall`；`hasPermissionsToUseTool`
 * 删除后该入口没有任何权限判定。本用例锁定：
 *  ① deny ⇒ 不执行工具，返回 isError；
 *  ② ask  ⇒ 不执行工具，提示需人工审批；
 *  ③ allow ⇒ 正常执行并返回 data JSON；
 *  ④ 接线守卫：mcp.ts 经 `executeMcpToolCall` 调用 `ToolManager.executeTool`，
 *     不再直接 `tool.call`，也不再保留未使用的 `getEmptyToolPermissionContext`。
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import * as permissionModule from '@openliri/infra/permission';
import type { AuthorizeOutcome } from '@openliri/infra/permission';
import { ToolManager } from '../../src/tools/ToolManager';
import { ToolRegistry } from '../../src/tools/ToolRegistry';
import type { Tool } from '../../src/tools/types/Tool';
import type { ToolUseContext } from '../../src/tools/types/ToolUseContext';
import { handleMcpCallTool } from '../../src/entrypoints/mcpToolCall.js';

const TOOL_NAME = 'mcp_auth_probe';

let outcome: AuthorizeOutcome = { allowed: true };
let calls = 0;
const seenContexts: Array<Record<string, unknown> | undefined> = [];

const authSpy = spyOn(permissionModule, 'authorizeToolCall').mockImplementation(
  async (
    _port: unknown,
    request: { context?: Record<string, unknown> }
  ): Promise<AuthorizeOutcome> => {
    seenContexts.push(request.context);
    return outcome;
  }
);

afterAll(() => {
  authSpy.mockRestore();
});

beforeEach(() => {
  outcome = { allowed: true };
  calls = 0;
  seenContexts.length = 0;
});

function createManager(): ToolManager {
  const manager = new ToolManager({
    loadBuiltinTools: false,
    registry: new ToolRegistry(),
  });
  const tool = {
    name: TOOL_NAME,
    description: 'MCP 授权探针',
    params: [],
    isEnabled: () => true,
    execute: async () => {
      calls += 1;
      return { success: true, data: { ok: true } };
    },
    getInfo: () => ({
      name: TOOL_NAME,
      description: 'MCP 授权探针',
      params: [],
    }),
  } as unknown as Tool;
  manager.registerTool(tool);
  return manager;
}

function makeContext(): ToolUseContext {
  return {
    abortController: new AbortController(),
  } as unknown as ToolUseContext;
}

async function callTool(
  name: string,
  args: Record<string, unknown> = {}
): Promise<Awaited<ReturnType<typeof handleMcpCallTool>>> {
  const manager = createManager();
  return await handleMcpCallTool(
    {
      toolManager: manager,
      tools: manager.getAllTools(),
      toolUseContext: makeContext(),
    },
    name,
    args
  );
}

function textOf(result: {
  content: Array<{ type: string; text?: string }>;
}): string {
  return result.content.map((item) => item.text ?? '').join('\n');
}

describe('MCP CallTool 统一授权', () => {
  test('deny ⇒ 不执行工具且返回 isError', async () => {
    outcome = { allowed: false, kind: 'deny', reason: 'rule-42' };

    const result = await callTool(TOOL_NAME);

    expect(calls).toBe(0);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('rule-42');
  });

  test('ask ⇒ 不执行工具且提示需要人工审批（未提交审批卡）', async () => {
    outcome = {
      allowed: false,
      kind: 'ask',
      reason: 'needs approval',
      submittedToInbox: false,
    };

    const result = await callTool(TOOL_NAME);

    expect(calls).toBe(0);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('需要人工审批');
    expect(textOf(result)).toContain('needs approval');
    expect(textOf(result)).toContain('未提交审批卡');
    expect(textOf(result)).not.toContain('请批准后重试');
  });

  test('allow ⇒ 执行一次并返回 data JSON', async () => {
    const result = await callTool(TOOL_NAME);

    expect(calls).toBe(1);
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(textOf(result))).toEqual({ ok: true });
    expect(seenContexts).toHaveLength(1);
  });

  test('未知工具 ⇒ 返回 not found isError', async () => {
    const result = await callTool('missing_probe');

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('not found');
  });

  test('接线守卫：mcp.ts 走 handleMcpCallTool，不直接执行 tool', () => {
    const src = readFileSync(
      join(import.meta.dir, '..', '..', 'src', 'entrypoints', 'mcp.ts'),
      'utf8'
    );

    expect(src).toContain('handleMcpCallTool');
    expect(src).not.toMatch(/\btool\??\.(call|execute)\s*\(/);
    expect(src).not.toContain('getEmptyToolPermissionContext');
  });
});
