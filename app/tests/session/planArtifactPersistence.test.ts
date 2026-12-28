import { afterEach, describe, expect, it } from 'bun:test';
import {
  applyPlanArtifactApproval,
  getPlanReviewHandler,
  nextPlanArtifactSubmission,
  registerPlanReviewHandler,
  resolvePlanArtifactFromMetadata,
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
    expect(resolvePlanArtifactFromMetadata({ planArtifact: 'bad' })).toBeUndefined();
    expect(
      resolvePlanArtifactFromMetadata({ planArtifact: { id: 'p', revision: 0 } })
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
