/**
 * 用户工作流模板 → seam Provider 测试（P1-19 ②，2026-10-08）
 *
 * 规格：`.trae/specs/workflow-template-execution-binding.md` §7「裁定后实施清单」——
 * 端到端断言 = 用户模板 → 装配 → **真实 `WorkflowEngine.execute`** → 步骤调用断言。
 *
 * 锁六条：
 *  1. 只有**显式带 tool** 的模板进入 seam 目录（内建/缺 tool 模板不产出）；
 *  2. 经引擎执行 ⇒ 逐步按**拓扑序**调用注入的执行器，返回 `completedSteps`；
 *  3. 步骤参数与运行时参数**合并**（运行时覆盖步骤）；
 *  4. 首个失败步骤即终止 ⇒ `stopReason:'error'` 且 `completedSteps` 只含此前成功者；
 *  5. 步骤边界响应中止 ⇒ `stopReason:'cancelled'`；
 *  6. **③ 权限策略**：仅非破坏性工具（`sideEffect==='none'`）；越界/未声明 ⇒ **执行前拒绝**。
 */
import { describe, expect, it } from 'bun:test';
import { WorkflowEngine, type WorkflowRunEndInfo } from '@openliri/workflow';
import {
  WorkflowTemplateProvider,
  WORKFLOW_TEMPLATE_PROVIDER_ID,
} from '../../src/workspace/WorkflowTemplateProvider';
import { templateWorkflowName } from '../../src/workspace/workflowTemplateAssembly';
import type { WorkflowTemplate, WorkflowStep } from '../../src/workspace/types';

/** 测试用副作用解析器：全部视为非破坏性（③ 另有专测） */
const allPure = () => 'none' as const;

function step(
  id: string,
  tool?: string,
  extra: Partial<WorkflowStep> = {}
): WorkflowStep {
  return {
    id,
    name: id,
    description: `步骤 ${id}`,
    type: 'auto',
    ...(tool ? { tool } : {}),
    ...extra,
  };
}

function template(id: string, steps: WorkflowStep[]): WorkflowTemplate {
  return {
    id,
    name: id,
    description: `模板 ${id}`,
    category: 'custom',
    steps,
    author: 'user',
    isPublic: false,
    usageCount: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

/** 记录调用并按工具名决定成败的执行器桩 */
function makeExecutor(failOn?: string) {
  const calls: Array<{ tool: string; params: Record<string, unknown> }> = [];
  const exec = async (tool: string, params: Record<string, unknown>) => {
    calls.push({ tool, params });
    if (failOn && tool === failOn) throw new Error(`stub failure: ${tool}`);
    return { ok: true };
  };
  return { calls, exec };
}

describe('WorkflowTemplateProvider：目录', () => {
  it('只有显式带 tool 的模板进入 seam；缺 tool 者不产出（内建 4 模板行为不变）', () => {
    const provider = new WorkflowTemplateProvider(
      () => [
        template('ok', [step('a', 'x:y')]),
        template('no-tool', [step('a')]),
        template('partially', [step('a', 'x:y'), step('b')]),
      ],
      async () => ({ ok: true }),
      allPure
    );

    const names = provider.listWorkflows().map((d) => d.name);
    expect(names).toEqual([templateWorkflowName('ok')]);
    expect(provider.providerId).toBe(WORKFLOW_TEMPLATE_PROVIDER_ID);
  });
});

describe('WorkflowTemplateProvider：#1620 步骤 token usage 上报', () => {
  it('从工具结果 tokenUsage/usage（含 data/metadata 嵌套）提取并回传', async () => {
    const provider = new WorkflowTemplateProvider(
      () => [template('usage', [step('a', 'x:y')])],
      async () => ({
        ok: true,
        data: {
          tokenUsage: {
            promptTokens: 12,
            completionTokens: 8,
            totalTokens: 20,
          },
        },
      }),
      allPure
    );
    const definition = provider.listWorkflows()[0];
    const result = await provider.invokeStep(definition.steps[0], {
      runId: 'r1',
      params: {},
      outputs: {},
    });
    expect(result.usage).toEqual({
      inputTokens: 12,
      outputTokens: 8,
      totalTokens: 20,
    });
  });

  it('原始 prompt_tokens/completion_tokens 无 total 时由分项求和；无字段不编造', async () => {
    const provider = new WorkflowTemplateProvider(
      () => [template('usage2', [step('a', 'x:y'), step('b', 'x:y')])],
      async (_tool, params) =>
        params['which'] === 'raw'
          ? { usage: { prompt_tokens: 3, completion_tokens: 4 } }
          : { ok: true },
      allPure
    );
    const definition = provider.listWorkflows()[0];
    const raw = await provider.invokeStep(
      { ...definition.steps[0], params: { which: 'raw' } },
      { runId: 'r1', params: {}, outputs: {} }
    );
    expect(raw.usage).toEqual({
      inputTokens: 3,
      outputTokens: 4,
      totalTokens: 7,
    });
    const none = await provider.invokeStep(definition.steps[1], {
      runId: 'r1',
      params: {},
      outputs: {},
    });
    expect(none.usage).toBeUndefined();
  });
});

describe('WorkflowTemplateProvider：经真实 WorkflowEngine 执行', () => {
  it('用户模板 → 装配 → engine.execute ⇒ 逐步按拓扑序调用 + completedSteps', async () => {
    const engine = new WorkflowEngine();
    const { calls, exec } = makeExecutor();
    const provider = new WorkflowTemplateProvider(
      () => [
        template('flow', [
          step('build', 'bash:run'),
          step('publish', 'release:publish', { dependsOn: ['build'] }),
        ]),
      ],
      exec,
      allPure
    );
    engine.registerProvider(provider);

    const result = await engine.execute(templateWorkflowName('flow'), {});

    expect(result.stopReason).toBe('completed');
    expect(result.completedSteps).toEqual(['build', 'publish']);
    expect(calls.map((c) => c.tool)).toEqual(['bash:run', 'release:publish']);
  });

  it('步骤参数与运行时参数合并（运行时覆盖步骤）', async () => {
    const provider = new WorkflowTemplateProvider(
      () => [template('merge', [step('a', 'x:y')])],
      async (tool, params) => {
        expect(tool).toBe('x:y');
        expect(params).toEqual({ fromStep: 1, shared: 'runtime' });
        return { ok: true };
      },
      allPure
    );
    // 直接调用 Provider（步骤参数只能存在于装配产物中 ⇒ 手工注入以锁定合并语义）
    const definition = provider.listWorkflows()[0];
    definition.steps[0] = {
      ...definition.steps[0],
      params: { fromStep: 1, shared: 'step' },
    };
    const result = await provider.execute(definition, { shared: 'runtime' });
    expect(result.stopReason).toBe('completed');
  });

  it('首个失败步骤即终止 ⇒ error，completedSteps 只含此前成功者', async () => {
    const engine = new WorkflowEngine();
    const { calls, exec } = makeExecutor('bad:tool');
    engine.registerProvider(
      new WorkflowTemplateProvider(
        () => [
          template('flow', [
            step('ok', 'good:tool'),
            step('bad', 'bad:tool', { dependsOn: ['ok'] }),
            step('never', 'good:tool', { dependsOn: ['bad'] }),
          ]),
        ],
        exec,
        allPure
      )
    );

    const result = await engine.execute(templateWorkflowName('flow'), {});

    expect(result.stopReason).toBe('error');
    expect(result.completedSteps).toEqual(['ok']);
    expect(result.error).toContain('bad:tool');
    expect(calls.map((c) => c.tool)).toEqual(['good:tool', 'bad:tool']); // 第三步未执行
  });

  it('步骤边界响应中止 ⇒ 不执行任何步骤', async () => {
    const engine = new WorkflowEngine();
    const { calls, exec } = makeExecutor();
    engine.registerProvider(
      new WorkflowTemplateProvider(
        () => [
          template('flow', [
            step('a', 'x:y'),
            step('b', 'x:z', { dependsOn: ['a'] }),
          ]),
        ],
        exec,
        allPure
      )
    );

    const controller = new AbortController();
    controller.abort();
    const result = await engine.execute(
      templateWorkflowName('flow'),
      {},
      {
        signal: controller.signal,
        gracePeriodMs: 0,
      }
    );

    expect(result.completedSteps).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('请求不在目录内的既有工作流名 ⇒ 引擎报"未知工作流"（前缀命名不影响既有查找）', async () => {
    const engine = new WorkflowEngine();
    engine.registerProvider(
      new WorkflowTemplateProvider(
        () => [template('flow', [step('a', 'x:y')])],
        async () => ({ ok: true }),
        allPure
      )
    );

    const result = await engine.execute('send-report', {});
    expect(result.stopReason).toBe('error');
    expect(result.error).toContain('未知工作流');
  });

  it('引擎目录含 `template:` 前缀名（与既有工作流名不撞名）', () => {
    const engine = new WorkflowEngine();
    engine.registerProvider(
      new WorkflowTemplateProvider(
        () => [template('flow', [step('a', 'x:y')])],
        async () => ({ ok: true }),
        allPure
      )
    );
    expect(engine.listWorkflows().map((w) => w.name)).toEqual([
      templateWorkflowName('flow'),
    ]);
  });
});

describe('WorkflowTemplateProvider：③ 权限策略（仅非破坏性工具）', () => {
  /** 按声明的副作用表解析（模拟 `resolveToolEffect`） */
  const effects: Record<string, 'none' | 'local' | 'external'> = {
    'read:only': 'none',
    'write:local': 'local',
    'bash:run': 'external',
  };
  const resolve = (tool: string) =>
    effects[tool] as 'none' | 'local' | 'external' | undefined;

  it('全部为 `none` 副作用 ⇒ 正常执行', async () => {
    const { calls, exec } = makeExecutor();
    const provider = new WorkflowTemplateProvider(
      () => [template('pure', [step('a', 'read:only')])],
      exec,
      resolve
    );

    const result = await provider.execute(provider.listWorkflows()[0], {});

    expect(result.stopReason).toBe('completed');
    expect(calls.map((c) => c.tool)).toEqual(['read:only']);
  });

  it('含 `local` / `external` 工具 ⇒ **执行前**拒绝，且一个步骤都不跑', async () => {
    const { calls, exec } = makeExecutor();
    const provider = new WorkflowTemplateProvider(
      () => [
        template('mixed', [
          step('a', 'read:only'),
          step('b', 'write:local', { dependsOn: ['a'] }),
          step('c', 'bash:run', { dependsOn: ['b'] }),
        ]),
      ],
      exec,
      resolve
    );

    const result = await provider.execute(provider.listWorkflows()[0], {});

    expect(result.stopReason).toBe('error');
    expect(result.completedSteps).toEqual([]);
    expect(result.error).toContain('write:local');
    expect(result.error).toContain('bash:run');
    expect(calls).toHaveLength(0); // 连第一个只读步骤也不执行（整模板拒绝）
  });

  it('**未声明**工具（MCP / 插件）⇒ fail-closed 拒绝', async () => {
    const { calls, exec } = makeExecutor();
    const provider = new WorkflowTemplateProvider(
      () => [template('mcp', [step('a', 'mcp__fs__write_file')])],
      exec,
      resolve
    );

    const result = await provider.execute(provider.listWorkflows()[0], {});

    expect(result.stopReason).toBe('error');
    expect(result.completedSteps).toEqual([]);
    expect(result.error).toContain('mcp__fs__write_file');
    expect(calls).toHaveLength(0);
  });

  it('`else` 分支的副作用工具同样在执行前整模板拒绝', async () => {
    const { calls, exec } = makeExecutor();
    const provider = new WorkflowTemplateProvider(
      () => [
        template('else-write', [
          step('check', 'read:only'),
          step('branch', 'read:only', {
            dependsOn: ['check'],
            when: {
              ref: 'steps.check.output.ok',
              op: 'equals',
              value: false,
            },
            else: { tool: 'write:local' },
          }),
        ]),
      ],
      exec,
      resolve
    );

    const result = await provider.execute(provider.listWorkflows()[0], {});

    expect(result.stopReason).toBe('error');
    expect(result.completedSteps).toEqual([]);
    expect(result.error).toContain('write:local');
    expect(result.error).toContain('allowSideEffects=none');
    expect(calls).toHaveLength(0);
  });

  it('`else.kind=agent` 按有效工具 `agent` 纳入权限预检', async () => {
    const { calls, exec } = makeExecutor();
    const provider = new WorkflowTemplateProvider(
      () => [
        template('else-agent', [
          step('check', 'read:only'),
          step('branch', 'read:only', {
            dependsOn: ['check'],
            when: {
              ref: 'steps.check.output.ok',
              op: 'equals',
              value: false,
            },
            else: { tool: 'agent', kind: 'agent' },
          }),
        ]),
      ],
      exec,
      (tool) =>
        tool === 'read:only'
          ? 'none'
          : tool === 'agent'
            ? 'external'
            : undefined
    );

    const result = await provider.execute(provider.listWorkflows()[0], {});

    expect(result.stopReason).toBe('error');
    expect(result.completedSteps).toEqual([]);
    expect(result.error).toContain('agent');
    expect(calls).toHaveLength(0);
  });

  it('评估器 kind 映射后的有效工具同样纳入权限预检', async () => {
    const effects: Record<string, 'none' | 'local' | 'external'> = {
      'read:only': 'none',
      agent: 'external',
      kanban: 'local',
    };
    const resolveWithKind = (tool: string) => effects[tool];
    for (const spec of [
      {
        name: 'evaluate-kind',
        extra: {
          evaluate: { tool: 'read:only', kind: 'agent' as const },
        },
      },
      {
        name: 'loop-kind',
        extra: {
          loop: {
            maxIterations: 2,
            criteria: ['x'],
            evaluator: { tool: 'read:only', kind: 'team_task' as const },
          },
        },
      },
    ]) {
      const { calls, exec } = makeExecutor();
      const provider = new WorkflowTemplateProvider(
        () => [template(spec.name, [step('a', 'read:only', spec.extra)])],
        exec,
        resolveWithKind
      );
      const engine = new WorkflowEngine();
      engine.registerProvider(provider);

      const result = await engine.execute(templateWorkflowName(spec.name), {});

      expect(result.stopReason).toBe('error');
      expect(result.completedSteps).toEqual([]);
      expect(result.error).toContain(
        spec.name === 'evaluate-kind' ? 'agent' : 'kanban'
      );
      expect(calls).toHaveLength(0);
    }
  });

  it('运行前权限预检拒绝不被归因到首个步骤', async () => {
    const { calls, exec } = makeExecutor();
    const provider = new WorkflowTemplateProvider(
      () => [template('deny-attribution', [step('a', 'write:local')])],
      exec,
      resolve
    );
    const engine = new WorkflowEngine();
    engine.registerProvider(provider);
    const seen: WorkflowRunEndInfo[] = [];

    const result = await engine.execute(
      templateWorkflowName('deny-attribution'),
      {},
      { observer: { onRunEnd: (info) => seen.push(info) } }
    );

    expect(result.stopReason).toBe('error');
    expect(result.completedSteps).toEqual([]);
    expect(result.failedSteps).toEqual([]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.failedStep).toBeUndefined();
    expect(seen[0]?.rootCauseCandidates).toBeUndefined();
    expect(calls).toHaveLength(0);
  });
});

describe('WorkflowTemplateProvider：数据流与用量计数（2026-12-26）', () => {
  it('模板步骤 params 独立生效并合并（运行时覆盖）；步骤输出可被 $ref 引用', async () => {
    const calls: Array<{ tool: string; params: Record<string, unknown> }> = [];
    const provider = new WorkflowTemplateProvider(
      () => [
        template('flow', [
          step('search', 'grep', { params: { pattern: 'target' } }),
          step('write', 'file_write', {
            dependsOn: ['search'],
            params: {
              content: { $ref: 'steps.search.output.text' },
              path: 'out.md',
              shared: 'step',
            },
          }),
        ]),
      ],
      async (tool, params) => {
        calls.push({ tool, params });
        return tool === 'grep' ? { text: 'found' } : { ok: true };
      },
      allPure
    );
    const engine = new WorkflowEngine();
    engine.registerProvider(provider);

    const result = await engine.execute(templateWorkflowName('flow'), {
      shared: 'runtime',
    });

    expect(result.stopReason).toBe('completed');
    expect(calls).toEqual([
      { tool: 'grep', params: { pattern: 'target', shared: 'runtime' } },
      {
        tool: 'file_write',
        params: { content: 'found', path: 'out.md', shared: 'runtime' },
      },
    ]);
    expect(result.value).toEqual({
      steps: ['search', 'write'],
      outputs: { search: { text: 'found' }, write: { ok: true } },
    });
  });

  it('$ref 引用未产出步骤/不存在路径 ⇒ 该步失败、工具不执行（不静默降级）', async () => {
    const calls: string[] = [];
    const provider = new WorkflowTemplateProvider(
      () => [
        template('bad', [
          step('a', 'grep', { params: { q: { $ref: 'steps.a.output.x' } } }),
          step('b', 'grep', { dependsOn: ['a'] }),
        ]),
      ],
      async (tool) => {
        calls.push(tool);
        return { ok: true };
      },
      allPure
    );

    const result = await provider.execute(provider.listWorkflows()[0], {});

    expect(result.stopReason).toBe('error');
    expect(result.completedSteps).toEqual([]);
    expect(result.error).toContain('参数解析失败');
    expect(calls).toEqual([]);
  });

  it('工具返回 success:false（需审批/拒绝/工具失败）⇒ 步骤失败，不当作成功输出', async () => {
    const provider = new WorkflowTemplateProvider(
      () => [
        template('denied', [
          step('a', 'read:only'),
          step('b', 'read:only', { dependsOn: ['a'] }),
        ]),
      ],
      async () => ({
        success: false,
        error: '工具 read:only 需要人工审批：等待批准（请批准后重试）',
        metadata: { reason: 'permission_ask' },
      }),
      allPure
    );

    const engine = new WorkflowEngine();
    engine.registerProvider(provider);

    const result = await engine.execute(templateWorkflowName('denied'), {});

    expect(result.stopReason).toBe('error');
    expect(result.completedSteps).toEqual([]);
    expect(result.failedSteps).toContain('a');
    expect(result.error).toContain('需要人工审批');
    expect(result.error).toContain('permission_ask');
    expect(result.error).toContain('当前运行未创建审批卡');
  });

  it('permission_ask 已提交审批卡 ⇒ 错误带 inboxId 与批准后重跑指引', async () => {
    const provider = new WorkflowTemplateProvider(
      () => [
        {
          ...template('pending', [step('a', 'write:local')]),
          policy: { allowSideEffects: 'local' },
        },
      ],
      async () => ({
        success: false,
        error: '工具 write:local 需要人工审批：已提交审批卡',
        metadata: {
          reason: 'permission_ask',
          pendingApproval: true,
          inboxId: 'inbox-xyz',
        },
      }),
      () => 'local'
    );
    const engine = new WorkflowEngine();
    engine.registerProvider(provider);

    const result = await engine.execute(
      templateWorkflowName('pending'),
      {},
      { stepContext: { sessionId: 's-1' } }
    );

    expect(result.stopReason).toBe('error');
    expect(result.error).toContain('inboxId=inbox-xyz');
    expect(result.error).toContain('批准后重新运行该工作流');
    expect(result.error).toContain('不支持同一 run 自动续跑');
  });

  it('同 run 审批等待：批准后重试同一步并成功（卡片带 ptcSubcall 抑制续跑）', async () => {
    const calls: Array<{ tool: string; stepContext: unknown }> = [];
    const seenInbox: string[] = [];
    const provider = new WorkflowTemplateProvider(
      () => [
        {
          ...template('wait-approve', [step('a', 'write:local')]),
          policy: { allowSideEffects: 'local' },
        },
      ],
      async (tool, _params, stepContext) => {
        calls.push({ tool, stepContext });
        if (calls.length === 1) {
          return {
            success: false,
            error: '需要人工审批：已提交审批卡',
            metadata: {
              reason: 'permission_ask',
              pendingApproval: true,
              inboxId: 'inbox-wait',
            },
          };
        }
        return { ok: true };
      },
      () => 'local',
      undefined,
      {
        waitForResolution: async (inboxId) => {
          seenInbox.push(inboxId);
          return 'approved';
        },
      }
    );
    const engine = new WorkflowEngine();
    engine.registerProvider(provider);

    const result = await engine.execute(
      templateWorkflowName('wait-approve'),
      {},
      { stepContext: { sessionId: 's-1' } }
    );

    expect(result.stopReason).toBe('completed');
    expect(calls).toHaveLength(2);
    expect(seenInbox).toEqual(['inbox-wait']);
    expect(calls[1]!.stepContext).toMatchObject({
      sessionId: 's-1',
      metadata: { ptcSubcall: true },
    });
  });

  it('同 run 审批等待：拒绝/过期/取消不重试，如实失败', async () => {
    for (const resolution of ['denied', 'expired', 'cancelled'] as const) {
      let calls = 0;
      const provider = new WorkflowTemplateProvider(
        () => [
          {
            ...template('wait-deny', [step('a', 'write:local')]),
            policy: { allowSideEffects: 'local' },
          },
        ],
        async () => {
          calls += 1;
          return {
            success: false,
            error: '需要人工审批',
            metadata: {
              reason: 'permission_ask',
              pendingApproval: true,
              inboxId: 'inbox-deny',
            },
          };
        },
        () => 'local',
        undefined,
        { waitForResolution: async () => resolution }
      );
      const engine = new WorkflowEngine();
      engine.registerProvider(provider);
      const result = await engine.execute(
        templateWorkflowName('wait-deny'),
        {},
        { stepContext: { sessionId: 's-1' } }
      );
      expect(result.stopReason).toBe('error');
      expect(calls).toBe(1);
      expect(result.error).toContain('inboxId=inbox-deny');
      expect(result.error).toMatch(/审批被拒绝|审批已过期|等待审批被取消/);
    }
  });

  it('内层步骤不继承外层 policyContext.permissionAuthorized（保留其余上下文）', async () => {
    const seen: unknown[] = [];
    const provider = new WorkflowTemplateProvider(
      () => [
        {
          ...template('inner-auth', [step('a', 'write:local')]),
          policy: { allowSideEffects: 'local' },
        },
      ],
      async (_tool, _params, stepContext) => {
        seen.push(stepContext);
        return { ok: true };
      },
      () => 'local'
    );
    const engine = new WorkflowEngine();
    engine.registerProvider(provider);

    const result = await engine.execute(
      templateWorkflowName('inner-auth'),
      {},
      {
        stepContext: {
          sessionId: 's-1',
          policyContext: {
            permissionAuthorized: true,
            autoApproved: true,
            permissionMode: 'bypass',
          },
        },
      }
    );

    expect(result.stopReason).toBe('completed');
    expect(seen).toEqual([
      {
        sessionId: 's-1',
        policyContext: { permissionMode: 'bypass' },
      },
    ]);
  });

  it('权限预检通过后计一次用量；权限拒绝不计数', async () => {
    const counted: string[] = [];
    const okProvider = new WorkflowTemplateProvider(
      () => [template('flow', [step('a', 'read:only')])],
      async () => ({ ok: true }),
      allPure,
      (id) => {
        counted.push(id);
      }
    );
    await okProvider.execute(okProvider.listWorkflows()[0], {});
    expect(counted).toEqual(['flow']);

    const rejectedProvider = new WorkflowTemplateProvider(
      () => [template('bad', [step('a', 'write:local')])],
      async () => ({ ok: true }),
      (tool) => (tool === 'write:local' ? 'local' : 'none'),
      (id) => {
        counted.push(id);
      }
    );
    await rejectedProvider.execute(rejectedProvider.listWorkflows()[0], {});
    expect(counted).toEqual(['flow']);
  });

  it('policy.allowSideEffects=local 显式放行 local 工具；缺省拒绝并给出可行动提示', async () => {
    const seenContexts: unknown[] = [];
    const resolve = (tool: string): 'none' | 'local' =>
      tool === 'write:local' ? 'local' : 'none';
    const provider = new WorkflowTemplateProvider(
      () => [
        {
          ...template('flow', [step('a', 'write:local')]),
          policy: { allowSideEffects: 'local' },
        },
      ],
      async (_tool, _params, stepContext) => {
        seenContexts.push(stepContext);
        return { ok: true };
      },
      resolve
    );
    const engine = new WorkflowEngine();
    engine.registerProvider(provider);
    const ok = await engine.execute(
      templateWorkflowName('flow'),
      {},
      {
        stepContext: { sessionId: 's-1' },
      }
    );
    expect(ok.stopReason).toBe('completed');
    expect(seenContexts).toEqual([{ sessionId: 's-1' }]);

    const strictProvider = new WorkflowTemplateProvider(
      () => [template('strict', [step('a', 'write:local')])],
      async () => ({ ok: true }),
      resolve
    );
    const rejected = await strictProvider.execute(
      strictProvider.listWorkflows()[0],
      {}
    );
    expect(rejected.stopReason).toBe('error');
    expect(rejected.error).toContain('allowSideEffects=none');
    expect(rejected.error).toContain('policy.allowSideEffects');
  });
});
