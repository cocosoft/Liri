// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * `applyToolPermissionGate` 的特征化测试（2026-11-17，T3 复杂度清理 stage 3）。
 *
 * 背景：`ToolExecutionService._executeInternal` 的「权限检查」整段（含 ask / deny /
 * 等审批 / 审批通道不可用四条出口）搬出为注入依赖的 `chat/services/permissionGate.ts`。
 * 本测试把四条出口与上下文透传口径钉住，供后续再拆分时对照。
 *
 * 手法：`spyOn` 权限层 `authorizeToolCall`（唯一判定入口）返回构造结论；其余依赖用最小桩。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';

import * as permission from '@openliri/infra/permission';
import { resolveOutputDir, resolveTempDir } from '@openliri/infra/environment';
import type { ToolPermissionPort } from '@openliri/infra/permission';
import * as notificationModule from '../../src/chat/services/EventNotificationService';
import {
  applyToolPermissionGate,
  type ToolPermissionGateDeps,
} from '../../src/chat/services/permissionGate';

const spies: Array<{ mockRestore: () => void }> = [];

function stubAuthorize(outcome: unknown) {
  const s = spyOn(permission, 'authorizeToolCall').mockResolvedValue(
    outcome as never
  );
  spies.push(s as unknown as { mockRestore: () => void });
  return s as unknown as { mock: { calls: unknown[][] } };
}

afterEach(() => {
  for (const s of spies.splice(0, spies.length)) s.mockRestore();
});

function makeDeps(
  overrides: Partial<ToolPermissionGateDeps> = {}
): ToolPermissionGateDeps {
  return {
    getPermissionManager: () =>
      ({
        checkPermissionForTool: async () => ({ allowed: true }),
      }) as ToolPermissionPort,
    resolveRegisteredTool: () => undefined,
    getSessionApprovalMode: () => 'ask',
    getSessionPermissionMode: () => undefined,
    getSessionWorkspacePath: () => '/ws',
    getSessionWorkspaceRoots: () => [],
    getSessionAutonomy: () => 'interactive',
    isCommandApproved: async () => false,
    workspaceRootsHint: () => '（可用根：/ws）',
    resolveNonIdempotentRetryReason: () => undefined,
    resolveIntentText: () => undefined,
    awaitingApprovalStatus: 'awaiting_approval',
    ...overrides,
  };
}

const toolCall = { id: 'call-1', name: 'file_write', sessionId: 'sess-1' };
const args = { path: '/ws/a.txt' };

describe('applyToolPermissionGate：权限闸门四条出口（特征化）', () => {
  it('2026-12-19：会话级沙箱权限位透传到 sandbox 信号', async () => {
    const spy = stubAuthorize({ allowed: true });
    await applyToolPermissionGate({
      toolCall,
      args,
      deps: makeDeps({ getSessionSandboxPermissionLevel: () => 'full' }),
    });
    const request = spy.mock.calls[0]?.[1] as {
      context?: { sandbox?: { permissionLevel?: string } };
    };
    expect(request.context?.sandbox?.permissionLevel).toBe('full');
  });

  it('① 允许（逐条批准）⇒ 放行且无自动放行标注', async () => {
    stubAuthorize({ allowed: true });

    const outcome = await applyToolPermissionGate({
      toolCall,
      args,
      deps: makeDeps(),
    });

    expect(outcome.result).toBeNull();
    expect(outcome.autoInfo).toBeUndefined();
  });

  it('① 允许（会话权限档自动放行）⇒ 回传来源编码', async () => {
    stubAuthorize({
      allowed: true,
      autoApproved: true,
      approvalSource: 'permission-mode:bypass',
    });

    const outcome = await applyToolPermissionGate({
      toolCall,
      args,
      deps: makeDeps(),
    });

    expect(outcome.result).toBeNull();
    expect(outcome.autoInfo).toEqual({
      autoApproved: true,
      approvalSource: 'permission-mode:bypass',
    });
  });

  it('① 判定上下文透传：会话 id / 工具名 / 工作区路径 / 默认审批模式 ask', async () => {
    const authorize = stubAuthorize({ allowed: true });

    await applyToolPermissionGate({ toolCall, args, deps: makeDeps() });

    const call = authorize.mock.calls[0]![1] as {
      toolName: string;
      context: Record<string, unknown>;
    };
    expect(call.toolName).toBe('file_write');
    expect(call.context).toMatchObject({
      sessionId: 'sess-1',
      toolCallId: 'call-1',
      approvalMode: 'ask',
      workspacePath: '/ws',
    });
  });

  // 2026-12-13（真机 session_mxllit2mf23deaa552）：裸会话（无 projectId / workspacePath）
  // 解析不出工作区 ⇒ `auto-local` 的 `no-workspace` 分支永远跳过 ⇒ 工作区内的写也要逐条审批。
  // 修复：审批边界与**执行 cwd 同源**（显式工作区仍优先；都没有时不臆造边界）。
  it('① 裸会话：工作区边界回落执行 cwd（与执行同源）', async () => {
    const authorize = stubAuthorize({ allowed: true });

    await applyToolPermissionGate({
      toolCall,
      args,
      executionCwd: '/repo',
      deps: makeDeps({
        getSessionApprovalMode: () => 'auto-local',
        getSessionWorkspacePath: () => undefined,
        getSessionWorkspaceRoots: () => [],
      }),
    });

    const call = authorize.mock.calls[0]![1] as {
      context: Record<string, unknown>;
    };
    expect(call.context).toMatchObject({
      approvalMode: 'auto-local',
      workspacePath: '/repo',
      executionCwd: '/repo',
    });
    expect(call.context.workspaceRoots).toEqual(
      expect.arrayContaining(['/repo', resolveOutputDir(), resolveTempDir()])
    );
    // 2026-12-19：受管写根另走 autoLocalRoots（不受多根灰度开关约束）
    expect(call.context.autoLocalRoots).toEqual(
      expect.arrayContaining([resolveOutputDir(), resolveTempDir()])
    );
  });

  it('① 显式工作区优先于执行 cwd（不被 cwd 覆盖），且不注入 autoLocalRoots', async () => {
    const authorize = stubAuthorize({ allowed: true });

    await applyToolPermissionGate({
      toolCall,
      args,
      executionCwd: '/repo',
      deps: makeDeps({ getSessionWorkspacePath: () => '/declared' }),
    });

    const call = authorize.mock.calls[0]![1] as {
      context: Record<string, unknown>;
    };
    expect(call.context).toMatchObject({
      workspacePath: '/declared',
      workspaceRoots: ['/declared'],
    });
    expect(call.context.autoLocalRoots).toBeUndefined();
  });

  it('① 无工作区且无执行 cwd ⇒ 不臆造边界（保持 ask）', async () => {
    const authorize = stubAuthorize({ allowed: true });

    await applyToolPermissionGate({
      toolCall,
      args,
      deps: makeDeps({
        getSessionWorkspacePath: () => undefined,
        getSessionWorkspaceRoots: () => [],
      }),
    });

    const call = authorize.mock.calls[0]![1] as {
      context: Record<string, unknown>;
    };
    expect(call.context.workspacePath).toBeUndefined();
    expect(call.context.workspaceRoots).toBeUndefined();
  });

  it('② DENY ⇒ permission_denied + 结构化 denyInfo 进 metadata', async () => {
    stubAuthorize({
      allowed: false,
      kind: 'deny',
      reason: 'denied by rule',
      denyInfo: { ruleId: 'R-1' },
    });

    const outcome = await applyToolPermissionGate({
      toolCall,
      args,
      deps: makeDeps(),
    });

    expect(outcome.result).toMatchObject({
      toolCallId: 'call-1',
      failureKind: 'permission_denied',
      metadata: { permissionDeny: { ruleId: 'R-1' } },
    });
    expect(String(outcome.result?.error)).toContain('Permission denied');
  });

  it('③ ask 但命中「已批准」⇒ 放行继续执行', async () => {
    stubAuthorize({
      allowed: false,
      kind: 'ask',
      reason: 'need approval',
      submittedToInbox: true,
    });

    const outcome = await applyToolPermissionGate({
      toolCall,
      args,
      deps: makeDeps({ isCommandApproved: async () => true }),
    });

    expect(outcome.result).toBeNull();
  });

  it('③ ask 未批准 + 已提交 Inbox ⇒ 返回等审批结果并广播 tool:completed', async () => {
    stubAuthorize({
      allowed: false,
      kind: 'ask',
      reason: 'need approval',
      submittedToInbox: true,
      inboxItemId: 'inbox-9',
    });
    const emit = spyOn(
      notificationModule.eventNotificationService,
      'emitCustomEvent'
    ).mockImplementation((() => {}) as never) as unknown as {
      mock: { calls: unknown[][] };
      mockRestore: () => void;
    };
    spies.push(emit);

    const outcome = await applyToolPermissionGate({
      toolCall,
      args,
      deps: makeDeps(),
    });

    expect(outcome.result).toMatchObject({
      result: {
        status: 'awaiting_approval',
        pendingApproval: true,
        inboxId: 'inbox-9',
      },
    });
    expect(emit.mock.calls[0]![0]).toBe('tool:completed');
  });

  it('③ ask 未批准 + 审批通道不可用 ⇒ 显式报错（非静默等待）', async () => {
    stubAuthorize({
      allowed: false,
      kind: 'ask',
      reason: 'inbox down',
      submittedToInbox: false,
    });

    const outcome = await applyToolPermissionGate({
      toolCall,
      args,
      deps: makeDeps(),
    });

    expect(String(outcome.result?.error)).toContain('审批通道不可用');
    expect(outcome.result).toMatchObject({
      failureKind: 'permission_denied',
      metadata: { approvalChannelDown: true },
    });
  });

  it('④ 权限管理器未注入（测试环境 fail-open）⇒ 放行', async () => {
    const outcome = await applyToolPermissionGate({
      toolCall,
      args,
      deps: makeDeps({ getPermissionManager: () => undefined }),
    });

    expect(outcome.result).toBeNull();
  });

  // Q3（2026-11-28）：回传生效权限档（供工具内 ask 分派）
  it('⑤ 生效权限档：会话档优先，缺省回落实例档', async () => {
    stubAuthorize({ allowed: true });

    const sessionMode = await applyToolPermissionGate({
      toolCall,
      args,
      deps: makeDeps({ getSessionPermissionMode: () => 'bypass' }),
    });
    expect(sessionMode.effectivePermissionMode).toBe('bypass');

    const instanceMode = await applyToolPermissionGate({
      toolCall,
      args,
      deps: makeDeps({
        getPermissionManager: () =>
          ({
            checkPermissionForTool: async () => ({ allowed: true }),
            getMode: () => 'dontAsk',
          }) as ToolPermissionPort,
      }),
    });
    expect(instanceMode.effectivePermissionMode).toBe('dontAsk');
  });

  it('⑥ 权限管理器未注入 ⇒ 生效权限档未知（undefined，不猜）', async () => {
    const outcome = await applyToolPermissionGate({
      toolCall,
      args,
      deps: makeDeps({ getPermissionManager: () => undefined }),
    });
    expect(outcome.effectivePermissionMode).toBeUndefined();
  });

  // PTC（2026-12-25）：子调用命中 ask 不建审批卡、不广播，直接返回 APPROVAL_REQUIRED
  it('⑦ PTC 子调用：suppressApproval ⇒ 透传 suppressInboxApproval 且不建卡/不广播', async () => {
    const authorize = stubAuthorize({
      allowed: false,
      kind: 'ask',
      reason: 'need approval',
      submittedToInbox: false,
    });
    const emit = spyOn(
      notificationModule.eventNotificationService,
      'emitCustomEvent'
    ).mockImplementation((() => {}) as never) as unknown as {
      mock: { calls: unknown[][] };
      mockRestore: () => void;
    };
    spies.push(emit);

    const outcome = await applyToolPermissionGate({
      toolCall,
      args,
      suppressApproval: true,
      deps: makeDeps(),
    });

    const call = authorize.mock.calls[0]![1] as {
      context: Record<string, unknown>;
    };
    expect(call.context.suppressInboxApproval).toBe(true);
    expect(outcome.result).toMatchObject({
      failureKind: 'permission_denied',
      metadata: { reason: 'approval_required', approvalRequired: true },
    });
    expect(String(outcome.result?.error)).toContain('APPROVAL_REQUIRED');
    expect(String(outcome.result?.error)).toContain('原生工具');
    expect(emit.mock.calls.length).toBe(0);
  });

  it('⑦ PTC 子调用：已预批准（approval cache 命中）仍放行', async () => {
    stubAuthorize({
      allowed: false,
      kind: 'ask',
      reason: 'need approval',
      submittedToInbox: false,
    });
    const outcome = await applyToolPermissionGate({
      toolCall,
      args,
      suppressApproval: true,
      deps: makeDeps({ isCommandApproved: async () => true }),
    });
    expect(outcome.result).toBeNull();
  });

  it('⑧ PTC 子调用审批等待：建卡/透传 ptcSubcall，但不广播顶层 tool:completed', async () => {
    const authorize = stubAuthorize({
      allowed: false,
      kind: 'ask',
      reason: 'need approval',
      submittedToInbox: true,
      inboxItemId: 'inbox-ptc-8',
    });
    const emit = spyOn(
      notificationModule.eventNotificationService,
      'emitCustomEvent'
    ).mockImplementation((() => {}) as never) as unknown as {
      mock: { calls: unknown[][] };
      mockRestore: () => void;
    };
    spies.push(emit);

    const outcome = await applyToolPermissionGate({
      toolCall,
      args,
      subcallApprovalWait: true,
      deps: makeDeps(),
    });

    const call = authorize.mock.calls[0]![1] as {
      context: { metadata?: Record<string, unknown> };
    };
    expect(call.context.metadata?.ptcSubcall).toBe(true);
    expect(outcome.result).toMatchObject({
      result: { pendingApproval: true, inboxId: 'inbox-ptc-8' },
      metadata: { pendingApproval: true, ptcSubcall: true },
    });
    expect(emit.mock.calls.length).toBe(0);
  });
});
