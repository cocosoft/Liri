// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-13：`POST /v1/tools/:name/execute`（CoreAPI.executeTool）的授权上下文回归。
 *
 * 背景（真机 `session_mxllit2mf23deaa552`）：该入口构造授权上下文时既没有 `approvalMode`
 *（本地会话缺省的 `auto-local` 永不生效 ⇒ 每次写都 ask），也没有把**实际写盘基准**
 *（本入口不传 `options.cwd` ⇒ 相对路径落在 `resolveOutputDir()`）纳入边界。
 *
 * 本用例锁三件事：
 *  ① 本地会话 ⇒ 传 `approvalMode='auto-local'`，且边界含 `resolveOutputDir()`；
 *  ② 会话显式声明 `ask` ⇒ 原样透传（不放宽）；
 *  ③ 渠道会话 ⇒ `ask`（不因"本机默认"放宽）。
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as permissionModule from '@openliri/infra/permission';
import type { AuthorizeOutcome } from '@openliri/infra/permission';
import { resolveOutputDir } from '@openliri/infra/environment';
import { SessionAgentOps } from '../../src/runtime/api/sessionAgentOps';

const TOOL_NAME = 'http_auth_probe';
const SESSION_ID = 'session_http_auth_probe';

let outcome: AuthorizeOutcome = { allowed: true };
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
  // 一律以 ask 收口：只验证授权上下文，不进入工具执行
  outcome = {
    allowed: false,
    kind: 'ask',
    reason: 'probe',
    submittedToInbox: false,
  };
  seenContexts.length = 0;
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
    getToolManager: () => ({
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
  test('本地会话 ⇒ auto-local，且边界含实际写盘基准（resolveOutputDir）', async () => {
    const ctx = await run({ sessionType: 'local' }, 'local');
    expect(ctx.approvalMode).toBe('auto-local');
    expect(ctx.workspacePath).toBe(resolveOutputDir());
    expect(ctx.workspaceRoots).toEqual([resolveOutputDir()]);
  });

  test('会话声明的工作区并入根列表（绝对路径写入同样免问）', async () => {
    const workspace =
      process.platform === 'win32' ? 'D:\\work\\proj' : '/work/proj';
    const ctx = await run({ workspacePath: workspace }, 'local');
    expect(ctx.approvalMode).toBe('auto-local');
    expect(ctx.workspaceRoots).toEqual([resolveOutputDir(), workspace]);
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
