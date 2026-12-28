import { describe, expect, it } from 'bun:test';
import {
  PLAN_MODE_READ_ONLY_CODE,
  type ToolPermissionPort,
} from '@openliri/infra/permission';
import {
  registerSessionWorkModeResolver,
  resolveWorkModeFromContext,
} from '@openliri/infra/utils/contracts/workMode';
import { getSessionWorkMode } from '../../src/chat/manager/sessionAccessors';
import {
  applyToolPermissionGate,
  type ToolPermissionGateDeps,
} from '../../src/chat/services/permissionGate';
import { ToolManager } from '../../src/tools/ToolManager';
import { ToolRegistry } from '../../src/tools/ToolRegistry';
import type { Tool } from '../../src/tools/types/Tool';

function fakeTool(name: string, readOnly: boolean): Tool {
  return {
    name,
    description: `${name} probe`,
    params: [],
    isReadOnly: () => readOnly,
  } as unknown as Tool;
}

function gateDeps(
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

describe('resolveWorkModeFromContext', () => {
  it('优先读取 policyContext.workMode，其次顶层 workMode，非法值返回 undefined', () => {
    expect(
      resolveWorkModeFromContext({
        workMode: 'do',
        policyContext: { workMode: 'plan' },
      })
    ).toBe('plan');
    expect(resolveWorkModeFromContext({ workMode: 'plan' })).toBe('plan');
    expect(resolveWorkModeFromContext({ workMode: 'bogus' })).toBeUndefined();
    expect(resolveWorkModeFromContext(undefined)).toBeUndefined();
  });
});

describe('getSessionWorkMode', () => {
  const sessions = {
    get: (id: string) => {
      if (id === 'plan') return { metadata: { workMode: 'plan' } };
      if (id === 'do') return { metadata: { workMode: 'do' } };
      if (id === 'bad') return { metadata: { workMode: 'execute' } };
      return undefined;
    },
  } as unknown as Parameters<typeof getSessionWorkMode>[0];

  it('读取合法 workMode，脏值/缺省返回 undefined', () => {
    expect(getSessionWorkMode(sessions, 'plan')).toBe('plan');
    expect(getSessionWorkMode(sessions, 'do')).toBe('do');
    expect(getSessionWorkMode(sessions, 'bad')).toBeUndefined();
    expect(getSessionWorkMode(sessions, 'missing')).toBeUndefined();
    expect(getSessionWorkMode(sessions, undefined)).toBeUndefined();
  });
});

describe('applyToolPermissionGate 接入会话 workMode', () => {
  it('plan + 变更工具 ⇒ 权限拒绝并带 PLAN_MODE_READ_ONLY 归因，不调用权限端口', async () => {
    let portCalls = 0;
    const outcome = await applyToolPermissionGate({
      toolCall: { id: 'c-plan-write', name: 'file_write', sessionId: 's1' },
      args: { path: '/ws/a.txt' },
      deps: gateDeps({
        getSessionWorkMode: () => 'plan',
        resolveRegisteredTool: () => fakeTool('file_write', false),
        getPermissionManager: () =>
          ({
            checkPermissionForTool: async () => {
              portCalls += 1;
              return { allowed: true };
            },
          }) as ToolPermissionPort,
      }),
    });

    expect(portCalls).toBe(0);
    expect(outcome.result).not.toBeNull();
    expect(outcome.result?.failureKind).toBe('permission_denied');
    expect(
      (outcome.result?.metadata as { permissionDeny?: { code?: string } })
        ?.permissionDeny?.code
    ).toBe(PLAN_MODE_READ_ONLY_CODE);
  });

  it('plan + 只读工具 ⇒ 走既有权限端口并放行', async () => {
    let portCalls = 0;
    const outcome = await applyToolPermissionGate({
      toolCall: { id: 'c-plan-read', name: 'file_read', sessionId: 's1' },
      args: { path: '/ws/a.txt' },
      deps: gateDeps({
        getSessionWorkMode: () => 'plan',
        resolveRegisteredTool: () => fakeTool('file_read', true),
        getPermissionManager: () =>
          ({
            checkPermissionForTool: async () => {
              portCalls += 1;
              return { allowed: true };
            },
          }) as ToolPermissionPort,
      }),
    });

    expect(portCalls).toBe(1);
    expect(outcome.result).toBeNull();
  });

  it('do + 变更工具 ⇒ 不得误拦', async () => {
    let portCalls = 0;
    const outcome = await applyToolPermissionGate({
      toolCall: { id: 'c-do-write', name: 'file_write', sessionId: 's1' },
      args: { path: '/ws/a.txt' },
      deps: gateDeps({
        getSessionWorkMode: () => 'do',
        resolveRegisteredTool: () => fakeTool('file_write', false),
        getPermissionManager: () =>
          ({
            checkPermissionForTool: async () => {
              portCalls += 1;
              return { allowed: true };
            },
          }) as ToolPermissionPort,
      }),
    });

    expect(portCalls).toBe(1);
    expect(outcome.result).toBeNull();
  });
});

describe('ToolManager 从 policyContext.workMode 透传 Plan Mode', () => {
  function writeProbe() {
    const calls = { count: 0 };
    const tool = {
      name: 'plan_probe_tool',
      description: 'probe',
      params: [],
      isReadOnly: () => false,
      execute: async () => {
        calls.count += 1;
        return { success: true, data: { ok: true } };
      },
      getInfo: () => ({
        name: 'plan_probe_tool',
        description: 'probe',
        params: [],
      }),
    } as unknown as Tool;
    const manager = new ToolManager({
      loadBuiltinTools: false,
      registry: new ToolRegistry(),
    });
    manager.registerTool(tool);
    return { manager, calls };
  }

  it('plan 模式下变更工具被拒绝且不执行', async () => {
    const { manager, calls } = writeProbe();

    const result = (await manager.executeTool(
      'plan_probe_tool',
      {},
      {
        sessionId: 's-plan',
        policyContext: { userRole: 'owner', workMode: 'plan' },
      } as never
    )) as {
      success?: boolean;
      failureKind?: string;
      metadata?: { permissionDeny?: { code?: string } };
    };

    expect(calls.count).toBe(0);
    expect(result.success).toBe(false);
    expect(result.failureKind).toBe('permission_denied');
    expect(result.metadata?.permissionDeny?.code).toBe(
      PLAN_MODE_READ_ONLY_CODE
    );
  });

  it('仅 sessionId 时通过会话解析器生效，且 permissionAuthorized 不可绕过', async () => {
    registerSessionWorkModeResolver((sid) =>
      sid === 's-plan' ? 'plan' : undefined
    );
    try {
      const { manager, calls } = writeProbe();

      const plain = (await manager.executeTool(
        'plan_probe_tool',
        {},
        { sessionId: 's-plan' } as never
      )) as { success?: boolean };
      expect(plain.success).toBe(false);
      expect(calls.count).toBe(0);

      const preAuthorized = (await manager.executeTool(
        'plan_probe_tool',
        {},
        {
          sessionId: 's-plan',
          policyContext: { permissionAuthorized: true },
        } as never
      )) as { success?: boolean };
      expect(preAuthorized.success).toBe(false);
      expect(calls.count).toBe(0);
    } finally {
      registerSessionWorkModeResolver(null);
    }
  });
});
