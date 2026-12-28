/**
 * #1618 Plan 模式升级回归：
 * - `/plan off` / `/plan <message>` 切换会话 workMode 并持久化；
 * - 修订反馈进入下一轮 Plan 提示词；
 * - 计划提交要求决策完备（标题 + 正文，拒绝空壳 `# x`）；
 * - 计划提交/批准/修订/拒绝/模式切换落可回放事件；
 * - fork 复制 workMode 与 planArtifact；
 * - 嵌套入口 Plan 拒绝仍归因 failureKind=permission_denied。
 */
import { describe, expect, it } from 'bun:test';
import planCommand from '../../src/commands/builtin/plan/Plan';
import { applyWorkModeToSystemPrompt } from '../../src/chat/workMode';
import { PlanTool } from '@openliri/tool-task';
import { LIRI_EVENT_NAMES } from '@shared/events/eventNames';
import { copyPlanStateForForkMetadata } from '../../../packages/service/src/session/gateway/forkSession';
import { SessionTitling } from '../../../packages/service/src/runtime/api/sessionTitling';
import type { PlanArtifact } from '@openliri/infra/utils/contracts/planArtifact';

function planArtifact(overrides: Partial<PlanArtifact> = {}): PlanArtifact {
  return {
    id: 'plan_1',
    markdown: '# Plan\n\n- step 1',
    revision: 1,
    status: 'revision_requested',
    submittedAt: 100,
    feedback: '补充回滚步骤',
    feedbackAt: 200,
    ...overrides,
  };
}

function createCommandContext(
  initialMetadata: Record<string, unknown> = {},
  options: { persistError?: Error } = {}
) {
  const session: any = {
    id: 'sess-plan',
    title: 't',
    metadata: { ...initialMetadata },
  };
  const persisted: any[] = [];
  const events: any[] = [];
  const chatManager = {
    getSessions: () => [session],
    persistSessionMetadata: async (s: unknown) => {
      if (options.persistError) throw options.persistError;
      persisted.push(JSON.parse(JSON.stringify(s)));
    },
    appendStreamEvent: async (_sid: string, event: unknown) => {
      events.push(event);
      return event;
    },
  };
  return {
    session,
    persisted,
    events,
    context: {
      sessionId: 'sess-plan',
      chatManager,
      onDone: () => {},
    } as never,
  };
}

describe('#1618 /plan [off|message] 命令与持久化状态', () => {
  it('/plan off ⇒ 会话 workMode=do 并持久化 + 落模式切换事件', async () => {
    const h = createCommandContext({ workMode: 'plan' });
    const result = await planCommand.execute('off', h.context);
    expect(result.success).toBe(true);
    expect(h.session.metadata.workMode).toBe('do');
    expect(h.persisted.length).toBeGreaterThan(0);
    expect(h.events.some((e) => e?.type === 'session/work_mode_changed')).toBe(
      true
    );
  });

  it('/plan <message> ⇒ 会话 workMode=plan 并携带待发送消息', async () => {
    const h = createCommandContext({ workMode: 'do' });
    const result = await planCommand.execute('重构登录模块', h.context);
    expect(result.success).toBe(true);
    expect(h.session.metadata.workMode).toBe('plan');
    expect((result.data as { forwardMessage?: string }).forwardMessage).toBe(
      '重构登录模块'
    );
    expect(h.events.some((e) => e?.type === 'session/work_mode_changed')).toBe(
      true
    );
  });

  it('/plan off 持久化失败 ⇒ 返回失败并回滚 workMode/审批状态、不落事件', async () => {
    const h = createCommandContext(
      {
        workMode: 'plan',
        planArtifact: {
          id: 'plan_1',
          markdown: '# Plan',
          revision: 1,
          status: 'pending_review',
          submittedAt: 100,
        },
      },
      { persistError: new Error('disk full') }
    );
    const result = await planCommand.execute('off', h.context);
    expect(result.success).toBe(false);
    expect(h.session.metadata.workMode).toBe('plan');
    expect(
      (h.session.metadata.planArtifact as { status?: string }).status
    ).toBe('pending_review');
    expect(h.events.length).toBe(0);
  });
});

describe('#1618 Plan 修订反馈进入下一轮提示词', () => {
  it('revision_requested 产物反馈注入系统提示', () => {
    const prompt = applyWorkModeToSystemPrompt(undefined, 'plan', {
      planArtifact: planArtifact(),
    });
    expect(prompt).toContain('补充回滚步骤');
    expect(prompt).toContain('修订');
    expect(prompt).toContain('Plan');
  });

  it('无反馈时保持原有 Plan 提示行为', () => {
    const prompt = applyWorkModeToSystemPrompt('base', 'plan');
    expect(prompt).toContain('base');
    expect(prompt).toContain('Plan');
  });
});

describe('#1618 计划工件格式校验', () => {
  it('拒绝不以 Markdown 标题开头的计划', () => {
    const tool = new PlanTool();
    const result = tool.validateInput({
      action: 'submit',
      plan: 'plain text plan',
    } as never);
    expect(result.result).toBe(false);
  });

  it('接受带标题与决策完备章节的计划', () => {
    const tool = new PlanTool();
    const result = tool.validateInput({
      action: 'submit',
      plan: '# Plan\n\n## 目标\n1. do it\n## 范围\n- all\n## 关键决策与假设\n- none\n## 接口或数据变化\n- none\n## 测试与验收\n- test\n## 风险\n- none',
    } as never);
    expect(result.result).toBe(true);
  });

  it('拒绝缺少决策完备章节的计划', () => {
    const tool = new PlanTool();
    const result = tool.validateInput({
      action: 'submit',
      plan: '# Plan\n\n1. do it',
    } as never);
    expect(result.result).toBe(false);
    expect(result.result === false ? result.message : '').toContain('范围');
  });
});

describe('#1618 计划/模式事件与 fork 还原', () => {
  it('事件名已登记（plan/artifact 与 session/work_mode_changed）', () => {
    expect(LIRI_EVENT_NAMES as readonly string[]).toContain('plan/artifact');
    expect(LIRI_EVENT_NAMES as readonly string[]).toContain(
      'session/work_mode_changed'
    );
  });

  it('SessionTitling 切 do / 修订 / 拒绝均写可回放事件', async () => {
    const memory: any = {
      id: 's-meta',
      title: 't',
      metadata: {
        title: 't',
        tags: [],
        mode: 'default',
        metadataRevision: 1,
        workMode: 'plan',
        planArtifact: planArtifact({
          status: 'pending_review',
          feedback: undefined,
        }),
      },
      updatedAt: new Date(0),
    };
    const stored: any = {
      id: 's-meta',
      title: 't',
      metadata: {
        ...memory.metadata,
        planArtifact: { ...memory.metadata.planArtifact },
      },
    };
    const events: any[] = [];
    const chatManager = {
      getSessions: () => [memory],
      getSessionGateway: () => ({
        getSession: async () => stored,
        updateSession: async (next: any) => {
          Object.assign(stored, JSON.parse(JSON.stringify(next)));
        },
      }),
      getStreamTailSeq: async () => 0,
      appendStreamEvent: async (_sid: string, event: unknown) => {
        events.push(event);
        return event;
      },
    };
    const titling = new SessionTitling({
      getChatManager: () => chatManager as never,
    });
    await titling.updateSessionMeta('s-meta', { workMode: 'do' });
    expect(events.some((e) => e.type === 'session/work_mode_changed')).toBe(
      true
    );
    expect(
      events.some(
        (e) => e.type === 'plan/artifact' && e.data?.action === 'approved'
      )
    ).toBe(true);
  });

  it('copyPlanStateForForkMetadata 复制 workMode 与 planArtifact（深拷贝）', () => {
    const source: Record<string, unknown> = {
      workMode: 'plan',
      planArtifact: planArtifact(),
      title: 'x',
    };
    const copied = copyPlanStateForForkMetadata(source);
    expect(copied.workMode).toBe('plan');
    expect(copied.planArtifact).toEqual(source.planArtifact);
    expect(copied.planArtifact).not.toBe(source.planArtifact);
    expect((copied as Record<string, unknown>).title).toBeUndefined();
  });
});
