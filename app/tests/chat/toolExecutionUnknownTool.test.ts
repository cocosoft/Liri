/**
 * 真机 session_my00p24cd8447b8152：模型误调不存在的 `edit_failure_note`，
 * 第一次返回 not_found；同参数重试因非幂等重试规则被送进审批链，用户批准后才再次
 * 返回 not_found —— 发了一张注定失败的白卡。
 *
 * 未知工具必须在权限/审批链之前直接 fail-fast 为 not_found，不得触发权限判定或审批卡。
 */
import { describe, expect, it } from 'bun:test';
import { ToolExecutionService } from '../../src/chat/services/ToolExecutionService';

function makeService() {
  let permissionTouched = false;
  let approvalSubmissions = 0;
  const service = new ToolExecutionService({
    getToolRegistry: () => ({
      getTool: (_name: string) => undefined,
    }),
    getToolIntegration: () => null,
    getPermissionManager: () => {
      permissionTouched = true;
      return null;
    },
    imageContextService: {},
    rollbackIntegrations: new Map(),
    sessionGateway: { getSession: async () => null },
    chatSessions: new Map(),
    currentSessionId: 'sess-unknown-tool',
    enableErrorHandler: false,
    submitToolApproval: async () => {
      approvalSubmissions += 1;
      return 'inbox-should-not-exist';
    },
    getSessionWorkspacePath: () => null,
    getSessionWorkspaceId: () => undefined,
    isCommandApproved: async () => false,
    getSessionWorkspaceRoots: () => [],
    getSessionSandboxPermissionLevel: () => undefined,
    getSessionPermissionMode: () => undefined,
    getSessionApprovalMode: () => 'ask',
    getSessionAutonomy: () => 'interactive',
    getCurrentTurn: () => undefined,
    resolveNonIdempotentRetryReason: () => 'non-idempotent retry',
    resolveIntentText: () => undefined,
    workspaceRootsHint: () => '',
  } as never);
  return {
    service,
    state: () => ({ permissionTouched, approvalSubmissions }),
  };
}

describe('ToolExecutionService 未知工具 fail-fast', () => {
  it('未知工具不进入权限/审批链，直接返回 not_found', async () => {
    const { service, state } = makeService();
    const result = await service.execute(
      {
        id: 'call-unknown-1',
        name: 'edit_failure_note',
        arguments: {},
        sessionId: 'sess-unknown-tool',
      } as never,
      { useErrorHandler: false }
    );

    expect(result.failureKind).toBe('not_found');
    expect(String(result.error)).toContain('Tool edit_failure_note not found');
    expect(state().permissionTouched).toBe(false);
    expect(state().approvalSubmissions).toBe(0);
  });
});
