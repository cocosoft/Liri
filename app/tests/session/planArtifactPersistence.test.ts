import { afterEach, describe, expect, it } from 'bun:test';
import {
  applyPlanArtifactApproval,
  getPlanReviewHandler,
  nextPlanArtifactSubmission,
  registerPlanReviewHandler,
  rejectPlanArtifact,
  requestPlanArtifactRevision,
  resolvePlanArtifactFromMetadata,
  validatePlanArtifactMarkdown,
  type PlanArtifact,
  type PlanReviewHandler,
} from '@openliri/infra/utils/contracts/planArtifact';
import { SessionTitling } from '../../../packages/service/src/runtime/api/sessionTitling';

function createTitlingHarness(planArtifact?: PlanArtifact) {
  const memory: any = {
    id: 's-meta',
    title: 't',
    metadata: {
      title: 't',
      tags: [],
      mode: 'default',
      metadataRevision: 1,
      ...(planArtifact ? { planArtifact } : {}),
    },
    updatedAt: new Date(0),
  };
  const stored: any = {
    id: 's-meta',
    title: 't',
    metadata: { ...memory.metadata },
  };
  const chatManager = {
    getSessions: () => [memory],
    getSessionGateway: () => ({
      getSession: async () => stored,
      updateSession: async (next: any) => {
        Object.assign(stored, JSON.parse(JSON.stringify(next)));
      },
    }),
  };
  const titling = new SessionTitling({
    getChatManager: () => chatManager as never,
  });
  return { titling, memory, stored };
}

describe('plan artifact contract', () => {
  afterEach(() => {
    registerPlanReviewHandler(undefined);
  });

  it('validatePlanArtifactMarkdown：要求标题与决策完备章节；缺章节列出明细', () => {
    const complete = [
      '# 登录改造计划',
      '',
      '## 目标',
      '- 支持新登录流程',
      '## 范围',
      '- 仅登录接口',
      '## 关键决策与假设',
      '- 复用现有 OAuth',
      '## 接口或数据变化',
      '- 新增 /v1/auth/login',
      '## 测试与验收',
      '- 单测与手工回归',
      '## 风险',
      '- 兼容旧 token',
    ].join('\n');
    expect(validatePlanArtifactMarkdown(complete)).toEqual({
      ok: true,
      missing: [],
      message: '',
    });
    const missing = validatePlanArtifactMarkdown('# 计划\n\n## 目标\n- x');
    expect(missing.ok).toBe(false);
    expect(missing.missing.length).toBeGreaterThan(0);
    expect(missing.message).toContain('范围');
    const noHeading = validatePlanArtifactMarkdown('plain text');
    expect(noHeading.ok).toBe(false);
    expect(noHeading.message).toContain('#');
  });

  it('nextPlanArtifactSubmission：首次 revision=1，重提递增并复用 id、清 approvedAt', () => {
    const first = nextPlanArtifactSubmission(
      undefined,
      { markdown: '# Plan A', title: 'A' },
      1000
    );
    expect(first.status).toBe('pending_review');
    expect(first.revision).toBe(1);
    expect(first.title).toBe('A');
    expect(first.submittedAt).toBe(1000);
    expect(first.id).toBeTruthy();

    const second = nextPlanArtifactSubmission(
      {
        id: 'plan_fixed',
        markdown: '# old',
        title: 'Old',
        revision: 2,
        status: 'approved',
        submittedAt: 1,
        approvedAt: 2,
      },
      { markdown: '# Plan B' },
      2000
    );
    expect(second.id).toBe('plan_fixed');
    expect(second.revision).toBe(3);
    expect(second.title).toBe('Old');
    expect(second.status).toBe('pending_review');
    expect(second.submittedAt).toBe(2000);
    expect(second.approvedAt).toBeUndefined();
    expect(second.history).toHaveLength(1);
    expect(second.history?.[0]).toMatchObject({
      revision: 2,
      status: 'approved',
      approvedAt: 2,
      markdown: '# old',
      title: 'Old',
    });
  });

  it('requestPlanArtifactRevision：写反馈并置 revision_requested；已批准/空反馈不覆盖', () => {
    const metadata: Record<string, unknown> = {
      planArtifact: {
        id: 'p-rev',
        markdown: '# P',
        revision: 1,
        status: 'pending_review',
        submittedAt: 1,
      },
    };
    expect(
      requestPlanArtifactRevision(metadata, '  请补充回滚步骤  ', 3000)
    ).toBe(true);
    const requested = resolvePlanArtifactFromMetadata(metadata);
    expect(requested?.status).toBe('revision_requested');
    expect(requested?.feedback).toBe('请补充回滚步骤');
    expect(requested?.feedbackAt).toBe(3000);

    expect(requestPlanArtifactRevision(metadata, '   ', 4000)).toBe(false);
    metadata.planArtifact = {
      ...requested!,
      status: 'approved',
      approvedAt: 5000,
    };
    expect(requestPlanArtifactRevision(metadata, '改一下', 6000)).toBe(false);
    expect(resolvePlanArtifactFromMetadata(metadata)?.status).toBe('approved');
  });

  it('rejectPlanArtifact：明确拒绝并写原因；已批准/已拒绝不被覆盖', () => {
    const metadata: Record<string, unknown> = {
      planArtifact: {
        id: 'p-rej',
        markdown: '# P',
        revision: 1,
        status: 'pending_review',
        submittedAt: 1,
      },
    };
    expect(rejectPlanArtifact(metadata, '  不需要这个方案  ', 4000)).toBe(true);
    const rejected = resolvePlanArtifactFromMetadata(metadata);
    expect(rejected?.status).toBe('rejected');
    expect(rejected?.rejectionReason).toBe('不需要这个方案');
    expect(rejected?.rejectedAt).toBe(4000);
    expect(rejectPlanArtifact(metadata, '再次拒绝', 5000)).toBe(false);
    metadata.planArtifact = {
      ...rejected!,
      status: 'approved',
      approvedAt: 6000,
    };
    expect(rejectPlanArtifact(metadata, '迟到拒绝', 7000)).toBe(false);
    expect(resolvePlanArtifactFromMetadata(metadata)?.status).toBe('approved');
  });

  it('resolvePlanArtifactFromMetadata：校验 history 形状（非法 history fail-closed）', () => {
    const valid = resolvePlanArtifactFromMetadata({
      planArtifact: {
        id: 'p-h',
        markdown: '# New',
        revision: 2,
        status: 'pending_review',
        submittedAt: 20,
        history: [
          {
            markdown: '# Old',
            revision: 1,
            status: 'revision_requested',
            submittedAt: 10,
            feedback: '补充测试',
            feedbackAt: 15,
          },
        ],
      },
    });
    expect(valid?.history).toHaveLength(1);
    expect(valid?.history?.[0].feedback).toBe('补充测试');
    expect(
      resolvePlanArtifactFromMetadata({
        planArtifact: {
          id: 'p-h',
          markdown: '# New',
          revision: 2,
          status: 'pending_review',
          submittedAt: 20,
          history: [{ revision: 'bad' }],
        },
      })
    ).toBeUndefined();
  });

  it('applyPlanArtifactApproval 幂等且不改已批准产物', () => {
    const metadata: Record<string, unknown> = {
      planArtifact: {
        id: 'p1',
        markdown: '# P',
        revision: 1,
        status: 'pending_review',
        submittedAt: 1,
      },
    };
    expect(applyPlanArtifactApproval(metadata, 5000)).toBe(true);
    const approved = resolvePlanArtifactFromMetadata(metadata);
    expect(approved?.status).toBe('approved');
    expect(approved?.approvedAt).toBe(5000);

    expect(applyPlanArtifactApproval(metadata, 9999)).toBe(false);
    expect(resolvePlanArtifactFromMetadata(metadata)?.approvedAt).toBe(5000);
  });

  it('resolvePlanArtifactFromMetadata：非法形状 fail-closed 返回 undefined', () => {
    expect(resolvePlanArtifactFromMetadata(null)).toBeUndefined();
    expect(
      resolvePlanArtifactFromMetadata({ planArtifact: 'bad' })
    ).toBeUndefined();
    expect(
      resolvePlanArtifactFromMetadata({
        planArtifact: { id: 'p', revision: 0 },
      })
    ).toBeUndefined();
    expect(
      resolvePlanArtifactFromMetadata({
        planArtifact: {
          id: 'p',
          markdown: '# P',
          revision: 1,
          status: 'pending_review',
          submittedAt: 1,
        },
      })?.id
    ).toBe('p');
  });

  it('plan review handler 可注册/查询/注销', () => {
    expect(getPlanReviewHandler()).toBeUndefined();
    const handler: PlanReviewHandler = {
      submitPlan: async () => {
        throw new Error('unused');
      },
      getPlanArtifact: () => undefined,
    };
    registerPlanReviewHandler(handler);
    expect(getPlanReviewHandler()).toBe(handler);
  });
});

describe('SessionTitling workMode→do 批准计划产物', () => {
  const pending: PlanArtifact = {
    id: 'p1',
    markdown: '# Plan',
    revision: 1,
    status: 'pending_review',
    submittedAt: 100,
  };

  it('updateSessionMeta 切到 do ⇒ 内存与持久层均标记 approved', async () => {
    const { titling, memory, stored } = createTitlingHarness(pending);
    await titling.updateSessionMeta('s-meta', { workMode: 'do' });
    expect(memory.metadata.workMode).toBe('do');
    expect(memory.metadata.planArtifact.status).toBe('approved');
    expect(typeof memory.metadata.planArtifact.approvedAt).toBe('number');
    expect(stored.metadata.planArtifact.status).toBe('approved');
    expect(typeof stored.metadata.planArtifact.approvedAt).toBe('number');
    expect(memory.metadata.metadataRevision).toBe(2);
  });

  it('updateSessionMeta planRevisionFeedback ⇒ 内存与持久层写 revision_requested/feedback', async () => {
    const { titling, memory, stored } = createTitlingHarness(pending);
    await titling.updateSessionMeta('s-meta', {
      planRevisionFeedback: '补充回滚步骤',
    });
    for (const target of [memory, stored]) {
      expect(target.metadata.planArtifact.status).toBe('revision_requested');
      expect(target.metadata.planArtifact.feedback).toBe('补充回滚步骤');
      expect(typeof target.metadata.planArtifact.feedbackAt).toBe('number');
    }
    expect(memory.metadata.metadataRevision).toBe(2);
  });

  it('updateSessionMeta planRejectionReason ⇒ 内存与持久层写 rejected/rejectionReason', async () => {
    const { titling, memory, stored } = createTitlingHarness(pending);
    await titling.updateSessionMeta('s-meta', {
      planRejectionReason: '方案不可行',
    });
    for (const target of [memory, stored]) {
      expect(target.metadata.planArtifact.status).toBe('rejected');
      expect(target.metadata.planArtifact.rejectionReason).toBe('方案不可行');
      expect(typeof target.metadata.planArtifact.rejectedAt).toBe('number');
    }
    expect(memory.metadata.metadataRevision).toBe(2);
  });

  it('已批准产物不被 planRevisionFeedback 覆盖', async () => {
    const approved: PlanArtifact = {
      ...pending,
      status: 'approved',
      approvedAt: 777,
    };
    const { titling, memory, stored } = createTitlingHarness(approved);
    await titling.updateSessionMeta('s-meta', {
      planRevisionFeedback: '迟到反馈',
    });
    expect(memory.metadata.planArtifact.status).toBe('approved');
    expect(stored.metadata.planArtifact.status).toBe('approved');
    expect(memory.metadata.planArtifact.feedback).toBeUndefined();
  });

  it('已批准产物不被覆盖；无产物时不创建', async () => {
    const approved: PlanArtifact = {
      ...pending,
      status: 'approved',
      approvedAt: 777,
    };
    const withApproved = createTitlingHarness(approved);
    await withApproved.titling.updateSessionMeta('s-meta', { workMode: 'do' });
    expect(withApproved.memory.metadata.planArtifact.approvedAt).toBe(777);
    expect(withApproved.stored.metadata.planArtifact.approvedAt).toBe(777);

    const empty = createTitlingHarness(undefined);
    await empty.titling.updateSessionMeta('s-meta', { workMode: 'do' });
    expect(empty.memory.metadata.planArtifact).toBeUndefined();
  });
});
