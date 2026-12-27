// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * LRO 工具授权归类（2026-11-09）
 *
 * 背景：用户真机会话权限选「全自动」仍弹命令审批。根因之一是长程任务步骤工具
 * **完全绕过权限层**（直接 `tool.execute()`）⇒ 会话 `permission_mode` 从未接线。
 * 本用例钉住新接线（`authorizeToolCall`）的三态归类：
 * - allow + autoApproved ⇒ 放宽档自动放行（工具可跳过 ask 级安全闸）；
 * - allow 无 autoApproved ⇒ 用户逐条批准（**不得**跳过安全闸 ask）；
 * - ask ⇒ 调用方不得执行；deny ⇒ 一律拒绝。
 */

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  spyOn,
} from 'bun:test';
import * as permissionModule from '@openliri/infra/permission';
import type { AuthorizeOutcome } from '@openliri/infra/permission';
import {
  authorizeLroToolCall,
  classifyAuthOutcome,
} from '../../src/tasks/lro/toolAuthorization.js';
import { setTaskSessionPolicyPort } from '../../src/tasks/lro/taskSessionPolicyPort.js';

describe('classifyAuthOutcome：权限层结论 → LRO 三态', () => {
  it('allow + autoApproved ⇒ 放宽档自动放行（透传权限模式）', () => {
    expect(
      classifyAuthOutcome(
        {
          allowed: true,
          reason: 'bypass mode',
          autoApproved: true,
          approvalSource: 'permission-mode:bypass',
        },
        'bypass'
      )
    ).toEqual({ kind: 'allow', autoApproved: true, permissionMode: 'bypass' });
  });

  it('allow 无 autoApproved ⇒ 不跳过安全闸 ask', () => {
    expect(classifyAuthOutcome({ allowed: true })).toEqual({
      kind: 'allow',
      autoApproved: false,
    });
  });

  it('ask ⇒ ask（调用方不得执行），保留原因与权限模式', () => {
    expect(
      classifyAuthOutcome(
        {
          allowed: false,
          kind: 'ask',
          reason: 'needs approval',
          submittedToInbox: true,
        },
        'default'
      )
    ).toEqual({
      kind: 'ask',
      permissionMode: 'default',
      reason: 'needs approval',
    });
  });

  it('deny ⇒ deny（带原因）', () => {
    expect(
      classifyAuthOutcome({ allowed: false, kind: 'deny', reason: 'blocked' })
    ).toEqual({ kind: 'deny', reason: 'blocked' });
  });

  it('deny 无原因 ⇒ 仍为 deny（不落成 allow）', () => {
    expect(
      classifyAuthOutcome({ allowed: false, kind: 'deny', reason: '' })
    ).toEqual({ kind: 'deny' });
  });
});

describe('authorizeLroToolCall：权限层故障 fail-closed（P1-6）', () => {
  it('授权层抛错 ⇒ deny（不再返回 undefined 直接执行）', async () => {
    const spy = spyOn(permissionModule, 'authorizeToolCall').mockImplementation(
      async () => {
        throw new Error('permission layer down');
      }
    );
    try {
      const decision = await authorizeLroToolCall({
        taskId: 'task-1',
        toolName: 'bash',
        args: { command: 'echo hi' },
      });

      expect(decision.kind).toBe('deny');
      if (decision.kind !== 'deny') return;
      expect(decision.reason).toContain('permission layer down');
    } finally {
      spy.mockRestore();
    }
  });
});

/**
 * 2026-12-13：LRO/PDCA 步骤工具的**审批口径与聊天链同源**。
 *
 * 此前只读 `capture().approvalMode`（声明值）⇒ 本地桌面会话缺省的 `auto-local`
 * 在长程任务步骤里永不生效（同一会话在聊天里免问、在 PDCA 步骤里逐条问）。
 * 现优先取端口的 `resolveApprovalMode`（生效值）；端口未实现 ⇒ 回落声明值（行为不变）。
 */
describe('authorizeLroToolCall：审批口径（2026-12-13）', () => {
  const contexts: Array<Record<string, unknown> | undefined> = [];
  let authSpy: { mockRestore: () => void } | undefined;

  beforeEach(() => {
    contexts.length = 0;
    authSpy = spyOn(permissionModule, 'authorizeToolCall').mockImplementation(
      async (
        _port: unknown,
        request: { context?: Record<string, unknown> }
      ): Promise<AuthorizeOutcome> => {
        contexts.push(request.context);
        return { allowed: true };
      }
    );
  });
  afterEach(() => {
    authSpy?.mockRestore();
    authSpy = undefined;
    setTaskSessionPolicyPort(undefined);
  });
  afterAll(() => {
    authSpy?.mockRestore();
  });

  it('端口给出生效值 auto-local ⇒ 透传（即使声明值为空）', async () => {
    setTaskSessionPolicyPort({
      capture: () => ({ workspaceRoots: [] }),
      applyReplay: () => {},
      resolveApprovalMode: () => 'auto-local',
    });

    await authorizeLroToolCall({
      taskId: 'task-auth',
      sessionId: 'sess-auth',
      toolName: 'file_write',
      args: { file_path: 'x.txt' },
    });

    expect(contexts[0]?.approvalMode).toBe('auto-local');
  });

  it('端口未实现 resolveApprovalMode ⇒ 回落声明值（ask 不注入）', async () => {
    setTaskSessionPolicyPort({
      capture: () => ({ approvalMode: 'ask' }),
      applyReplay: () => {},
    });

    await authorizeLroToolCall({
      taskId: 'task-auth',
      sessionId: 'sess-auth',
      toolName: 'file_write',
      args: { file_path: 'x.txt' },
    });

    expect(contexts[0]?.approvalMode).toBeUndefined();
  });

  it('任务工作区作为边界注入（优先于会话根）', async () => {
    setTaskSessionPolicyPort({
      capture: () => ({ approvalMode: 'ask', workspaceRoots: ['/sess-root'] }),
      applyReplay: () => {},
    });

    await authorizeLroToolCall({
      taskId: 'task-auth',
      sessionId: 'sess-auth',
      workspacePath: '/task-ws',
      toolName: 'file_write',
      args: { file_path: 'x.txt' },
    });

    expect(contexts[0]?.workspaceRoots).toEqual(['/task-ws']);
    expect(contexts[0]?.workspacePath).toBe('/task-ws');
  });

  it('端口给出生效 workMode ⇒ 透传（Plan Mode 只读边界）', async () => {
    setTaskSessionPolicyPort({
      capture: () => ({ workspaceRoots: [] }),
      applyReplay: () => {},
      resolveWorkMode: () => 'plan',
    });

    await authorizeLroToolCall({
      taskId: 'task-auth',
      sessionId: 'sess-auth',
      toolName: 'file_write',
      args: { file_path: 'x.txt' },
    });

    expect(contexts[0]?.workMode).toBe('plan');
  });
});

describe('authorizeLroToolCall：Plan Mode 真实边界', () => {
  afterEach(() => {
    setTaskSessionPolicyPort(undefined);
  });

  it('plan 下只读工具放行、写入工具结构化拒绝', async () => {
    setTaskSessionPolicyPort({
      capture: () => ({ permissionMode: 'bypass' }),
      applyReplay: () => {},
      resolveWorkMode: () => 'plan',
    });

    const read = await authorizeLroToolCall({
      taskId: 'task-plan',
      sessionId: 'sess-plan',
      toolName: 'file_read',
      args: {},
      tool: { isReadOnly: () => true },
    });
    expect(read.kind).toBe('allow');

    const write = await authorizeLroToolCall({
      taskId: 'task-plan',
      sessionId: 'sess-plan',
      toolName: 'file_write',
      args: {},
      tool: { isReadOnly: () => false },
    });
    expect(write.kind).toBe('deny');
    if (write.kind === 'deny') {
      expect(write.denyInfo?.code).toBe('PLAN_MODE_READ_ONLY');
    }
  });
});
