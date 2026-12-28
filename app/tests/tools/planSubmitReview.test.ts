import { afterEach, describe, expect, it } from 'bun:test';
import { PlanTool } from '@openliri/tool-task';
import {
  PlanToolOutputJsonSchema,
  PlanToolOutputSchema,
} from '@openliri/tool-task/PlanTool/schemas';
import { checkPlanModeToolAccess } from '@openliri/infra/permission';
import {
  registerPlanReviewHandler,
  type PlanArtifact,
} from '@openliri/infra/utils/contracts/planArtifact';

const artifact: PlanArtifact = {
  id: 'plan_1',
  markdown: '# Plan\n\n## 目标\n1. do it\n## 范围\n- all\n## 关键决策与假设\n- none\n## 接口或数据变化\n- none\n## 测试与验收\n- test\n## 风险\n- none',
  revision: 1,
  status: 'pending_review',
  submittedAt: 123,
};

const planContext = {
  sessionId: 'sess-plan',
  policyContext: { workMode: 'plan' },
} as never;

describe('PlanTool action=submit（计划审阅）', () => {
  afterEach(() => {
    registerPlanReviewHandler(undefined);
  });

  it('Plan 模式下是只读动作并通过 Plan Mode 门禁', () => {
    const tool = new PlanTool();
    expect(tool.isReadOnly({ action: 'submit' })).toBe(true);
    expect(tool.riskClassFor({ action: 'submit' })).toBe('read');
    expect(
      checkPlanModeToolAccess({
        workMode: 'plan',
        toolName: 'plan',
        args: { action: 'submit' },
        tool,
      }).allowed
    ).toBe(true);
  });

  it('Plan 模式提交 ⇒ 调用审阅处理器并返回 plan_artifact', async () => {
    const calls: unknown[] = [];
    registerPlanReviewHandler({
      submitPlan: async (input) => {
        calls.push(input);
        return { ...artifact, markdown: input.markdown };
      },
      getPlanArtifact: () => artifact,
    });
    const tool = new PlanTool();
    const validPlan = artifact.markdown;
    const result = await tool.execute(
      { action: 'submit', plan: validPlan },
      planContext
    );
    expect(result.success).not.toBe(false);
    expect((result.data as { plan_artifact?: PlanArtifact }).plan_artifact).toEqual(
      artifact
    );
    expect(calls).toEqual([
      { sessionId: 'sess-plan', markdown: validPlan },
    ]);
  });

  it('非 Plan 模式提交 ⇒ tool_error 且不调用处理器', async () => {
    let called = 0;
    registerPlanReviewHandler({
      submitPlan: async () => {
        called++;
        return artifact;
      },
      getPlanArtifact: () => undefined,
    });
    const tool = new PlanTool();
    const result = await tool.execute(
      { action: 'submit', plan: artifact.markdown },
      { sessionId: 'sess-do', policyContext: { workMode: 'do' } } as never
    );
    expect(result.success).toBe(false);
    expect(result.failureKind).toBe('tool_error');
    expect(String(result.error)).toContain('Plan 模式');
    expect(called).toBe(0);
  });

  it('非法 Markdown（不以 # 开头）⇒ 校验失败且不调用处理器', async () => {
    let called = 0;
    registerPlanReviewHandler({
      submitPlan: async () => {
        called++;
        return artifact;
      },
      getPlanArtifact: () => undefined,
    });
    const tool = new PlanTool();
    const result = await tool.execute(
      { action: 'submit', plan: 'plain text plan' },
      planContext
    );
    expect(result.success).toBe(false);
    expect(result.failureKind).toBe('tool_error');
    expect(String(result.error)).toContain('#');
    expect(called).toBe(0);
  });

  it('缺少决策完备章节 ⇒ 校验失败并列出缺失章节', async () => {
    let called = 0;
    registerPlanReviewHandler({
      submitPlan: async () => {
        called++;
        return artifact;
      },
      getPlanArtifact: () => undefined,
    });
    const tool = new PlanTool();
    const result = await tool.execute(
      { action: 'submit', plan: '# Plan\n\n## 目标\n- only goal' },
      planContext
    );
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain('范围');
    expect(called).toBe(0);
  });

  it('审阅处理器未接线 ⇒ 结构化失败', async () => {
    registerPlanReviewHandler(undefined);
    const tool = new PlanTool();
    const result = await tool.execute(
      { action: 'submit', plan: artifact.markdown },
      planContext
    );
    expect(result.success).toBe(false);
    expect(result.failureKind).toBe('tool_error');
    expect(String(result.error)).toContain('处理器');
  });

  it('模型可见/运行期出参 schema 包含 plan_artifact', () => {
    expect(
      (PlanToolOutputJsonSchema.properties as Record<string, unknown>)
        .plan_artifact
    ).toBeDefined();
    expect(
      PlanToolOutputSchema.safeParse({
        success: true,
        message: 'ok',
        plan_artifact: artifact,
      }).success
    ).toBe(true);
  });
});
