// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-13：`POST /v1/tools/:name/execute`（CoreAPI.executeTool）的授权上下文与**执行基准**回归。
 *
 * 背景（真机 `session_mxllit2mf23deaa552`）：该入口构造授权上下文时既没有 `approvalMode`
 *（本地会话缺省的 `auto-local` 永不生效 ⇒ 每次写都 ask），相对路径也落到 `resolveOutputDir()`
 *（`~/.pyapp/output`）—— 与聊天主链（会话工作区）不是同一个地方。
 *
 * 本用例锁四件事：
 *  ① 本地会话 ⇒ `approvalMode='auto-local'`，边界 = 会话工作区（裸会话按运行形态回落）；
 *  ② 会话声明的工作区作为边界（不再与 output 目录合并）；
 *  ③ 执行时 `options.cwd` 与会话工作区一致（相对路径写盘与授权边界同源）；
 *  ④ 会话显式 `ask` / 渠道会话 ⇒ 不放宽。
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as permissionModule from '@openliri/infra/permission';
import type { AuthorizeOutcome } from '@openliri/infra/permission';
import { resolveBareSessionWorkspace } from '@openliri/infra/environment';
import { SessionAgentOps } from '../../src/runtime/api/sessionAgentOps';

const TOOL_NAME = 'http_auth_probe';
const SESSION_ID = 'session_http_auth_probe';

let outcome: AuthorizeOutcome = { allowed: true };
const seenContexts: Array<Record<string, unknown> | undefined> = [];
const seenExecContexts: Array<Record<string, unknown> | undefined> = [];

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
  // 缺省以 ask 收口：只验证授权上下文，不进入工具执行
  outcome = {
    allowed: false,
    kind: 'ask',
    reason: 'probe',
    submittedToInbox: false,
  };
  seenContexts.length = 0;
  seenExecContexts.length = 0;
});

function makeOps(metadata: Record<string, unknown>, type?: string) {
  const tool = {
    name: TOOL_NAME,
    description: '授权上下文探针',
    params: [],
    execute: async () => ({ success: true, data: { ok: true } }),
    getInfo: () => ({ name: TOOL_NAME, description: '探针', params: [] }),
  };
  const ops = new SessionAgentOps({
      getToolVisibilityOps: () =>
        import('../../src/entrypoints/coreApiAppDepsFacades').then((m) =>
          m.createToolVisibilityOpsFacade()()
        ),    getToolManager: () => ({
      executeTool: async (
        _name: string,
        _args: unknown,
        context?: Record<string, unknown>
      ) => {
        seenExecContexts.push(context);
        return { success: true, data: { ok: true } };
      },
      getInner: () => ({
        getTool: () => tool,
        validateToolInput: () => null,
      }),
    }),
    getChatManager: () => ({}),
    getSessionManager: () => ({
      getSession: () => ({ type, metadata }),
    }),
    getSessionMessagesRead: () => ({}),
    getMessageMutation: () => ({}),
    getSessionTitling: () => ({}),
    getCoordinator: () => ({}),
    getConverterEngine: () => ({}),
    getFileTypeDetector: () => ({}),
    getPermissionManager: () => ({}),
  } as never);
  return ops;
}

async function run(
  metadata: Record<string, unknown>,
  type?: string
): Promise<Record<string, unknown>> {
  await makeOps(metadata, type).executeTool(SESSION_ID, {
    id: 'call-probe',
    name: TOOL_NAME,
    arguments: { file_path: 'probe.txt', content: 'x' },
  });
  const ctx = seenContexts[0];
  expect(ctx).toBeDefined();
  return ctx as Record<string, unknown>;
}

describe('CoreAPI.executeTool：HTTP 直调的授权上下文', () => {
  test('本地会话 ⇒ auto-local，边界 = 裸会话工作区（与聊天链同源）', async () => {
    const ctx = await run({ sessionType: 'local' }, 'local');
    const bare = resolveBareSessionWorkspace(SESSION_ID);
    expect(ctx.approvalMode).toBe('auto-local');
    expect(ctx.workspacePath).toBe(bare);
    expect(ctx.workspaceRoots).toEqual([bare]);
  });

  test('会话声明的工作区作为边界（不再与 output 目录合并）', async () => {
    const workspace =
      process.platform === 'win32' ? 'D:\\work\\proj' : '/work/proj';
    const ctx = await run({ workspacePath: workspace }, 'local');
    expect(ctx.approvalMode).toBe('auto-local');
    expect(ctx.workspacePath).toBe(workspace);
    expect(ctx.workspaceRoots).toEqual([workspace]);
  });

  test('执行上下文 options.cwd 与授权边界同源（相对路径写盘不跑偏）', async () => {
    outcome = { allowed: true };
    await makeOps({ sessionType: 'local' }, 'local').executeTool(SESSION_ID, {
      id: 'call-probe',
      name: TOOL_NAME,
      arguments: { file_path: 'probe.txt', content: 'x' },
    });
    const execCtx = seenExecContexts[0] as
      | { options?: { cwd?: string } }
      | undefined;
    expect(execCtx?.options?.cwd).toBe(resolveBareSessionWorkspace(SESSION_ID));
  });

  test('会话显式声明 ask ⇒ 原样透传（不放宽）', async () => {
    const ctx = await run({ approvalMode: 'ask' }, 'local');
    expect(ctx.approvalMode).toBe('ask');
  });

  test('渠道会话 ⇒ ask（不因本机默认放宽）', async () => {
    const ctx = await run({ sessionType: 'channel' }, 'channel');
    expect(ctx.approvalMode).toBe('ask');
  });
});
