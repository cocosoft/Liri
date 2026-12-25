/**
 * PTC 子调用执行端口（ToolExecutionService.executeSubToolCall，Phase 0）
 *
 * 目标：子调用走完整权限管线；命中 ask 不建审批卡 ⇒ APPROVAL_REQUIRED。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { ToolExecutionService } from '../../src/chat/services/ToolExecutionService';
import * as notificationModule from '../../src/chat/services/EventNotificationService';
import {
  clearDeniedToolCalls,
  markToolCallDenied,
} from '@openliri/infra/permission';

function makeService(options: {
  toolExists?: boolean;
  permissionOutcome?: Record<string, unknown>;
  onPermissionCheck?: () => void;
  isCommandApproved?: () => Promise<boolean>;
  onExecute?: (params: unknown, ctx: unknown) => Promise<unknown>;
  workspacePath?: () => string | null;
  workspaceRoots?: () => string[];
  imageContextService?: unknown;
}) {
  let approvalSubmissions = 0;
  let permissionCalls = 0;
  const service = new ToolExecutionService({
    getToolRegistry: () => ({
      getTool: (name: string) =>
        options.toolExists === false
          ? undefined
          : {
              name,
              description: 'mock tool',
              params: [],
              sandboxLevel: 'file-io',
              getInfo: () => ({ name, concurrencySafe: true }),
            },
      executeTool: async (params: unknown, ctx: unknown) => {
        if (options.onExecute) return options.onExecute(params, ctx);
        return { success: true, data: { echoed: true } };
      },
    }),
    getToolIntegration: () => null,
    getPermissionManager: () => {
      permissionCalls += 1;
      return {
        checkPermissionForTool: async () => {
          options.onPermissionCheck?.();
          return options.permissionOutcome ?? { allowed: true };
        },
      };
    },
    imageContextService: options.imageContextService ?? {
      extractImagePathsFromResult: () => [],
      updateImageContext: () => undefined,
      confirmedPaths: { addDirectoryListing: () => undefined },
    },
    rollbackIntegrations: new Map(),
    sessionGateway: { getSession: async () => null },
    chatSessions: new Map(),
    currentSessionId: 'sess-subcall',
    enableErrorHandler: false,
    submitToolApproval: async () => {
      approvalSubmissions += 1;
      return 'inbox-should-not-exist';
    },
    getSessionWorkspacePath: () =>
      options.workspacePath ? options.workspacePath() : null,
    getSessionWorkspaceId: () => undefined,
    isCommandApproved: options.isCommandApproved ?? (async () => false),
    getSessionWorkspaceRoots: () =>
      options.workspaceRoots ? options.workspaceRoots() : [],
    getSessionSandboxPermissionLevel: () => undefined,
    getSessionPermissionMode: () => undefined,
    getSessionApprovalMode: () => 'ask',
    getSessionAutonomy: () => 'interactive',
    getCurrentTurn: () => undefined,
    resolveNonIdempotentRetryReason: () => undefined,
    resolveIntentText: () => undefined,
    workspaceRootsHint: () => '',
  } as never);
  return {
    service,
    state: () => ({ approvalSubmissions, permissionCalls }),
  };
}

const parentContext = {
  toolUseId: 'parent-1',
  sessionId: 'sess-subcall',
  visibleToolNames: ['file_read'],
  abortController: new AbortController(),
} as never;

const originalApprovalWait = process.env['FEATURE_CODE_MODE_PTC_APPROVAL_WAIT'];
afterEach(() => {
  if (originalApprovalWait === undefined) {
    delete process.env['FEATURE_CODE_MODE_PTC_APPROVAL_WAIT'];
  } else {
    process.env['FEATURE_CODE_MODE_PTC_APPROVAL_WAIT'] = originalApprovalWait;
  }
  clearDeniedToolCalls('sess-subcall');
});

describe('ToolExecutionService.executeSubToolCall（PTC 子调用）', () => {
  it('未知工具 ⇒ UNKNOWN_TOOL，且不进入权限链', async () => {
    const { service, state } = makeService({ toolExists: false });
    const out = await service.executeSubToolCall({
      parentToolCallId: 'parent-1',
      parentContext,
      toolName: 'missing_tool',
      args: {},
      sessionId: 'sess-subcall',
      toolCallId: 'parent-1:ptc:1',
    });
    expect(out.ok).toBe(false);
    expect(out.errorCode).toBe('UNKNOWN_TOOL');
    expect(state().permissionCalls).toBe(0);
  });

  it('权限 allow ⇒ 执行并返回 data', async () => {
    const { service } = makeService({});
    const out = await service.executeSubToolCall({
      parentToolCallId: 'parent-1',
      parentContext,
      toolName: 'file_read',
      args: { file_path: '/ws/a.txt' },
      sessionId: 'sess-subcall',
      toolCallId: 'parent-1:ptc:1',
    });
    expect(out.ok).toBe(true);
    expect(out.result).toEqual({ echoed: true });
  });

  it('子调用图像结果：只登记上下文/受管路径，不广播顶层媒体事件', async () => {
    let extracted = 0;
    let updated = 0;
    const { service } = makeService({
      imageContextService: {
        extractImagePathsFromResult: () => {
          extracted += 1;
          return ['/tmp/generated.png'];
        },
        registerImagePaths: () => undefined,
        updateImageContext: () => {
          updated += 1;
        },
        confirmedPaths: { addDirectoryListing: () => undefined },
      },
      onExecute: async () => ({
        success: true,
        data: { images: [{ path: '/tmp/generated.png' }] },
      }),
    });
    const emit = spyOn(
      notificationModule.eventNotificationService,
      'emitCustomEvent'
    ).mockImplementation((() => {}) as never);
    try {
      const out = await service.executeSubToolCall({
        parentToolCallId: 'parent-1',
        parentContext,
        toolName: 'image_generate',
        args: { prompt: 'cat' },
        sessionId: 'sess-subcall',
        toolCallId: 'parent-1:ptc:3',
      });
      expect(out.ok).toBe(true);
      expect(extracted).toBe(1);
      expect(updated).toBe(1);
      expect(emit.mock.calls.length).toBe(0);
    } finally {
      emit.mockRestore();
    }
  });

  it('命中 ask ⇒ APPROVAL_REQUIRED，且不提交审批卡', async () => {
    const { service, state } = makeService({
      permissionOutcome: {
        allowed: false,
        decision: { behavior: 'ask', reason: 'need approval' },
        reason: 'need approval',
        submittedToInbox: false,
      },
    });
    const out = await service.executeSubToolCall({
      parentToolCallId: 'parent-1',
      parentContext,
      toolName: 'file_write',
      args: { path: '/ws/a.txt', content: 'x' },
      sessionId: 'sess-subcall',
      toolCallId: 'parent-1:ptc:2',
    });
    expect(out.ok).toBe(false);
    expect(out.errorCode).toBe('APPROVAL_REQUIRED');
    expect(String(out.error)).toContain('原生工具');
    expect(state().approvalSubmissions).toBe(0);
  });

  it('权限 deny ⇒ PERMISSION_DENIED 原样透出', async () => {
    const { service } = makeService({
      permissionOutcome: {
        allowed: false,
        decision: { behavior: 'deny', reason: 'denied by rule' },
        reason: 'denied by rule',
      },
    });
    const out = await service.executeSubToolCall({
      parentToolCallId: 'parent-1',
      parentContext,
      toolName: 'file_write',
      args: { path: '/ws/a.txt', content: 'x' },
      sessionId: 'sess-subcall',
      toolCallId: 'parent-1:ptc:3',
    });
    expect(out.ok).toBe(false);
    expect(out.errorCode).toBe('PERMISSION_DENIED');
  });

  it('工作区切换（workspaceSnapshot 与当前会话根不一致）⇒ WORKSPACE_CHANGED，且不进入权限链', async () => {
    const { service, state } = makeService({
      workspacePath: () => '/ws-new',
      workspaceRoots: () => ['/ws-new'],
    });
    const out = await service.executeSubToolCall({
      parentToolCallId: 'parent-1',
      parentContext: {
        ...(parentContext as Record<string, unknown>),
        workspaceSnapshot: {
          workspacePath: '/ws-old',
          workspaceRoots: ['/ws-old'],
        },
      } as never,
      toolName: 'file_read',
      args: { file_path: '/ws-new/a.txt' },
      sessionId: 'sess-subcall',
      toolCallId: 'parent-1:ptc:5',
    });
    expect(out.ok).toBe(false);
    expect(out.errorCode).toBe('WORKSPACE_CHANGED');
    expect(String(out.error)).toContain('WORKSPACE_CHANGED');
    expect(state().permissionCalls).toBe(0);
  });

  it('工作区未切换（path/roots 一致）⇒ 正常执行', async () => {
    const { service } = makeService({
      workspacePath: () => '/ws-same',
      workspaceRoots: () => ['/ws-same'],
    });
    const out = await service.executeSubToolCall({
      parentToolCallId: 'parent-1',
      parentContext: {
        ...(parentContext as Record<string, unknown>),
        workspaceSnapshot: {
          workspacePath: '/ws-same',
          workspaceRoots: ['/ws-same'],
        },
      } as never,
      toolName: 'file_read',
      args: { file_path: '/ws-same/a.txt' },
      sessionId: 'sess-subcall',
      toolCallId: 'parent-1:ptc:6',
    });
    expect(out.ok).toBe(true);
  });

  it('CODE_MODE_PTC_APPROVAL_WAIT：ask 建卡后等待批准；缓存命中后继续执行', async () => {
    process.env['FEATURE_CODE_MODE_PTC_APPROVAL_WAIT'] = 'true';
    let checks = 0;
    const { service } = makeService({
      permissionOutcome: {
        allowed: false,
        decision: { behavior: 'ask', reason: 'need approval' },
        reason: 'need approval',
        submittedToInbox: true,
        inboxItemId: 'inbox-ptc-1',
      },
      isCommandApproved: async () => {
        checks += 1;
        return checks > 1;
      },
    });
    const out = await service.executeSubToolCall({
      parentToolCallId: 'parent-1',
      parentContext,
      toolName: 'file_write',
      args: { path: '/ws/a.txt', content: 'x' },
      sessionId: 'sess-subcall',
      toolCallId: 'parent-1:ptc:7',
      approvalWaitTimeoutMs: 1000,
    });
    expect(out.ok).toBe(true);
    expect(out.result).toEqual({ echoed: true });
    expect(checks).toBeGreaterThanOrEqual(2);
  });

  it('CODE_MODE_PTC_APPROVAL_WAIT：等待期间用户拒绝 ⇒ PERMISSION_DENIED', async () => {
    process.env['FEATURE_CODE_MODE_PTC_APPROVAL_WAIT'] = 'true';
    const { service } = makeService({
      permissionOutcome: {
        allowed: false,
        decision: { behavior: 'ask', reason: 'need approval' },
        reason: 'need approval',
        submittedToInbox: true,
        inboxItemId: 'inbox-ptc-2',
      },
      onPermissionCheck: () => {
        markToolCallDenied('sess-subcall', 'parent-1:ptc:8');
      },
    });
    const out = await service.executeSubToolCall({
      parentToolCallId: 'parent-1',
      parentContext,
      toolName: 'file_write',
      args: { path: '/ws/a.txt', content: 'x' },
      sessionId: 'sess-subcall',
      toolCallId: 'parent-1:ptc:8',
      approvalWaitTimeoutMs: 1000,
    });
    expect(out.ok).toBe(false);
    expect(out.errorCode).toBe('PERMISSION_DENIED');
    expect(String(out.error)).toContain('用户拒绝');
  });

  it('CODE_MODE_PTC_APPROVAL_WAIT：等待期间父取消 ⇒ ABORTED（不挂死）', async () => {
    process.env['FEATURE_CODE_MODE_PTC_APPROVAL_WAIT'] = 'true';
    const controller = new AbortController();
    const { service } = makeService({
      permissionOutcome: {
        allowed: false,
        decision: { behavior: 'ask', reason: 'need approval' },
        reason: 'need approval',
        submittedToInbox: true,
        inboxItemId: 'inbox-ptc-abort',
      },
    });
    setTimeout(() => controller.abort(), 20);
    const startedAt = Date.now();
    const out = await service.executeSubToolCall({
      parentToolCallId: 'parent-1',
      parentContext: {
        ...(parentContext as Record<string, unknown>),
        abortController: controller,
      } as never,
      toolName: 'file_write',
      args: { path: '/ws/a.txt', content: 'x' },
      sessionId: 'sess-subcall',
      toolCallId: 'parent-1:ptc:10',
      approvalWaitTimeoutMs: 1000,
    });
    expect(out.ok).toBe(false);
    expect(out.errorCode).toBe('ABORTED');
    expect(Date.now() - startedAt).toBeLessThan(2000);
  });

  it('CODE_MODE_PTC_APPROVAL_WAIT：等待期间工作区切换 ⇒ 批准后仍 WORKSPACE_CHANGED', async () => {
    process.env['FEATURE_CODE_MODE_PTC_APPROVAL_WAIT'] = 'true';
    let currentPath = '/ws-a';
    let checks = 0;
    const { service } = makeService({
      permissionOutcome: {
        allowed: false,
        decision: { behavior: 'ask', reason: 'need approval' },
        reason: 'need approval',
        submittedToInbox: true,
        inboxItemId: 'inbox-ptc-ws',
      },
      isCommandApproved: async () => {
        checks += 1;
        if (checks > 1) {
          currentPath = '/ws-b';
          return true;
        }
        return false;
      },
      workspacePath: () => currentPath,
    });
    const out = await service.executeSubToolCall({
      parentToolCallId: 'parent-1',
      parentContext: {
        ...(parentContext as Record<string, unknown>),
        workspaceSnapshot: {
          workspacePath: '/ws-a',
          workspaceRoots: [],
        },
      } as never,
      toolName: 'file_write',
      args: { path: '/ws-a.txt', content: 'x' },
      sessionId: 'sess-subcall',
      toolCallId: 'parent-1:ptc:11',
      approvalWaitTimeoutMs: 1000,
    });
    expect(out.ok).toBe(false);
    expect(out.errorCode).toBe('WORKSPACE_CHANGED');
  });

  it('CODE_MODE_PTC_APPROVAL_WAIT：取消与批准同时发生 ⇒ 取消优先 ABORTED', async () => {
    process.env['FEATURE_CODE_MODE_PTC_APPROVAL_WAIT'] = 'true';
    const controller = new AbortController();
    let checks = 0;
    const { service } = makeService({
      permissionOutcome: {
        allowed: false,
        decision: { behavior: 'ask', reason: 'need approval' },
        reason: 'need approval',
        submittedToInbox: true,
        inboxItemId: 'inbox-ptc-abort-racer',
      },
      isCommandApproved: async () => {
        checks += 1;
        if (checks === 1) return false;
        controller.abort();
        return true;
      },
    });
    const out = await service.executeSubToolCall({
      parentToolCallId: 'parent-1',
      parentContext: {
        ...(parentContext as Record<string, unknown>),
        abortController: controller,
      } as never,
      toolName: 'file_write',
      args: { path: '/ws/a.txt', content: 'x' },
      sessionId: 'sess-subcall',
      toolCallId: 'parent-1:ptc:12',
      approvalWaitTimeoutMs: 1000,
    });
    expect(out.ok).toBe(false);
    expect(out.errorCode).toBe('ABORTED');
  });

  it('CODE_MODE_PTC_APPROVAL_WAIT：等待超时 ⇒ APPROVAL_REQUIRED（不挂死）', async () => {
    process.env['FEATURE_CODE_MODE_PTC_APPROVAL_WAIT'] = 'true';
    const { service } = makeService({
      permissionOutcome: {
        allowed: false,
        decision: { behavior: 'ask', reason: 'need approval' },
        reason: 'need approval',
        submittedToInbox: true,
        inboxItemId: 'inbox-ptc-3',
      },
    });
    const startedAt = Date.now();
    const out = await service.executeSubToolCall({
      parentToolCallId: 'parent-1',
      parentContext,
      toolName: 'file_write',
      args: { path: '/ws/a.txt', content: 'x' },
      sessionId: 'sess-subcall',
      toolCallId: 'parent-1:ptc:9',
      approvalWaitTimeoutMs: 40,
    });
    expect(out.ok).toBe(false);
    expect(out.errorCode).toBe('APPROVAL_REQUIRED');
    expect(String(out.error)).toContain('超时');
    expect(Date.now() - startedAt).toBeLessThan(2000);
  });

  it('子调用 context 透传 parentContext.visibleToolNames', async () => {
    let seenContext: Record<string, unknown> | undefined;
    const { service } = makeService({
      onExecute: async (_params, ctx) => {
        seenContext = ctx as Record<string, unknown>;
        return { success: true, data: { ok: true } };
      },
    });
    await service.executeSubToolCall({
      parentToolCallId: 'parent-1',
      parentContext,
      toolName: 'file_read',
      args: { file_path: '/ws/a.txt' },
      sessionId: 'sess-subcall',
      toolCallId: 'parent-1:ptc:4',
    });
    expect(seenContext?.visibleToolNames).toEqual(['file_read']);
    expect(seenContext?.toolUseId).toBe('parent-1:ptc:4');
  });
});
