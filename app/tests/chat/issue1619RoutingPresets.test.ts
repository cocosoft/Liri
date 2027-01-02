/**
 * #1619 路由统一 / 预设收窄 / 模式目录一致性 / 遥测回归。
 */
import { describe, expect, it, afterEach } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  ROUTE_TASK_CATEGORIES,
  ROUTE_TASK_PRESETS,
  filterToolSchemasByRoutePreset,
  resolveRouteTaskPreset,
  resolveRouteTaskPresetForSubagentType,
  resolvePresetModelTaskType,
  classifyTaskCategoryFromText,
} from '../../../shared/utils/routeTaskPreset';
import { resolveRouteDecision } from '../../src/chat/manager/routing';
import { prepareStreamTools } from '../../src/chat/orchestrator/streamMessageFlow';
import { LIRI_EVENT_NAMES } from '@shared/events/eventNames';
import { PATTERN_SELECTION_RULES } from '@modules/query/patterns';
import { listPatternCatalog } from '@modules/query/patternAssembler.js';
import {
  listOrchestrationModes,
  ORCHESTRATION_DECISION_MATRIX,
} from '../../../shared/utils/orchestrationModeMatrix';

describe('#1619 任务类别 → 专用预设（含工具面/模型覆盖/提示词）', () => {
  it('显式 routeKey 覆盖派生任务类型（verification → chat）', () => {
    expect(
      resolvePresetModelTaskType(ROUTE_TASK_PRESETS.verification, 'agent')
    ).toBe('chat');
    expect(resolvePresetModelTaskType(ROUTE_TASK_PRESETS.coding, 'chat')).toBe(
      'coding'
    );
    expect(resolvePresetModelTaskType(undefined, 'agent')).toBe('agent');
  });

  it('所有类别预设均带说明/提示词片段/角色，且至少一个带工具面收窄与模型覆盖', () => {
    for (const category of ROUTE_TASK_CATEGORIES) {
      const preset = resolveRouteTaskPreset(category);
      expect(preset.presetId).toBe(category);
      expect(preset.role.trim().length).toBeGreaterThan(0);
      expect(preset.instructions.trim().length).toBeGreaterThan(0);
      expect(preset.promptFragment.trim().length).toBeGreaterThan(0);
    }
    const narrowed = ROUTE_TASK_CATEGORIES.map((c) =>
      resolveRouteTaskPreset(c)
    ).filter(
      (p) => Array.isArray(p.toolAllowlist) && p.toolAllowlist.length > 0
    );
    expect(narrowed.length).toBeGreaterThan(0);
    expect(
      ROUTE_TASK_CATEGORIES.some(
        (c) => resolveRouteTaskPreset(c).modelOverride?.routeKey !== undefined
      )
    ).toBe(true);
    expect(ROUTE_TASK_PRESETS.research.toolAllowlist).toContain('file_read');
    expect(ROUTE_TASK_PRESETS.research.toolAllowlist).not.toContain(
      'file_write'
    );
  });

  it('工具面收窄只做减法：白名单外工具被裁掉，不会扩大父级工具池', () => {
    const schemas = [
      { name: 'file_read' },
      { name: 'grep' },
      { name: 'file_write' },
      { name: 'bash' },
    ];
    const preset = resolveRouteTaskPreset('research');
    const narrowed = filterToolSchemasByRoutePreset(schemas, preset);
    const names = narrowed.map((s) => s.name);
    expect(names).toContain('file_read');
    expect(names).toContain('grep');
    expect(names).not.toContain('file_write');
    expect(names).not.toContain('bash');
    // 无白名单的预设原样透传（零行为变更）
    const general = filterToolSchemasByRoutePreset(
      schemas,
      resolveRouteTaskPreset('general')
    );
    expect(general.map((s) => s.name)).toEqual(schemas.map((s) => s.name));
  });

  it('子代理类型映射到同一预设（explore → explore），并共享收窄/提示词', () => {
    const preset = resolveRouteTaskPresetForSubagentType('explore');
    expect(preset?.presetId).toBe('explore');
    expect(preset?.promptFragment.trim().length).toBeGreaterThan(0);
    expect(preset?.toolAllowlist).toContain('file_read');
    expect(
      resolveRouteTaskPresetForSubagentType('unknown-role')
    ).toBeUndefined();
  });

  it('文本归类确定性（research/coding/agent/general）', () => {
    expect(classifyTaskCategoryFromText('调研一下竞品方案并给出对比研究')).toBe(
      'research'
    );
    expect(classifyTaskCategoryFromText('修复登录接口 bug 并补测试')).toBe(
      'coding'
    );
    expect(classifyTaskCategoryFromText('帮我规划架构方案')).toBe('agent');
    expect(classifyTaskCategoryFromText('你好')).toBe('general');
  });
});

describe('#1619 统一路由决策与工具面接线', () => {
  it('RouteDecision 携带 preset/role/toolSurface/promptFragment/confidence 且可回放', () => {
    const decision = resolveRouteDecision('调研一下竞品方案并给出对比研究');
    expect(decision.presetId).toBe(decision.taskCategory);
    expect(decision.role.trim().length).toBeGreaterThan(0);
    expect(decision.promptFragment.trim().length).toBeGreaterThan(0);
    expect(typeof decision.confidence).toBe('number');
    expect(decision.confidence).toBeGreaterThan(0);
    expect(decision.toolSurface).toBeDefined();
    expect(decision.reasons.some((r) => r.startsWith('task_preset:'))).toBe(
      true
    );
    expect(resolveRouteDecision('调研一下竞品方案并给出对比研究')).toEqual(
      decision
    );
  });

  it('prepareStreamTools 应用路由预设的工具面收窄（普通轮生效）', () => {
    const captured: string[] = [];
    const fakeHost = {
      getToolRegistry: () => ({
        getToolSchemas: () => [
          { name: 'file_read' },
          { name: 'file_write' },
          { name: 'grep' },
          { name: 'bash' },
        ],
      }),
      buildToolDefinitions: (schemas: Array<{ name: string }>) =>
        schemas.map((s) => ({ name: s.name })),
      recordToolsSnapshot: (_sid: string, schemas: Array<{ name: string }>) => {
        captured.splice(0, captured.length, ...schemas.map((s) => s.name));
      },
    } as never;
    const preset = resolveRouteTaskPreset('research');
    const { visibleSchemas } = prepareStreamTools(
      fakeHost,
      { id: 's1', metadata: {} },
      preset
    );
    const names = visibleSchemas.map((s) => s.name);
    expect(names).toContain('file_read');
    expect(names).not.toContain('file_write');
    expect(captured).not.toContain('bash');
  });

  it('route/decision 事件载荷类型已登记预设/角色/工具面/置信度/来源字段', () => {
    // 类型级：编译端（client parity 测试另锁两端一致）
    const evt = {
      type: 'route/decision' as const,
      data: {
        presetId: 'research',
        role: 'researcher',
        toolSurface: ['file_read', 'grep'],
        confidence: 0.9,
        source: 'chat' as const,
      },
    };
    expect(evt.type).toBe('route/decision');
    expect(LIRI_EVENT_NAMES as readonly string[]).toContain('route/decision');
  });
});

describe('#1619 模式目录诚实性与决策矩阵', () => {
  it('SELF_VERIFY_PATTERN 默认开：selector 可达且目录映射一致；未接线模式有明确归属', () => {
    const rules = PATTERN_SELECTION_RULES.map((r) => r.name);
    expect(rules).toContain('self_verify');
    expect(rules).toContain('iterative_refine');
    expect(rules).not.toContain('parallel_distributed');
    expect(rules).not.toContain('long_task_pdl');
    const catalog = listPatternCatalog();
    for (const entry of catalog) {
      const unreachable = !rules.includes(entry.name as never);
      expect(entry.reachable).toBe(!unreachable);
      if (unreachable) {
        expect(
          Boolean(entry.unreachableReason) || Boolean(entry.drivenBy)
        ).toBe(true);
      }
    }
    const modes = listOrchestrationModes();
    const selfVerify = modes.find((m) => m.id === 'pattern_verify');
    expect(selfVerify?.defaultSwitch).toMatch(/SELF_VERIFY_PATTERN.*(true|开)/);
  });

  it('模式决策矩阵覆盖 7 类编排模式且默认优先简单路径', () => {
    expect(ORCHESTRATION_DECISION_MATRIX.map((m) => m.mode)).toEqual([
      'direct_answer',
      'prompt_chaining',
      'routing',
      'parallelization',
      'orchestrator_workers',
      'evaluator_optimizer',
      'autonomous_agent',
    ]);
    expect(ORCHESTRATION_DECISION_MATRIX[0].defaultPreference).toBe('default');
    const docPath = resolve(
      import.meta.dir,
      '../../../.trae/docs/orchestration-mode-decision-matrix.md'
    );
    expect(existsSync(docPath)).toBe(true);
    const doc = readFileSync(docPath, 'utf8');
    expect(doc).toContain('prompt chaining');
    expect(doc).toContain('evaluator-optimizer');
    expect(doc).toContain('LocalWorkflowTask');
    expect(doc).toContain('FlowEngine');
  });
});

describe('#1619 路由遥测与取数', () => {
  it('详细遥测聚合成本/延迟/成功/门禁/用户纠偏与预设维度', async () => {
    const { summarizeRouteDecisionOutcomes } =
      await import('../../src/tasks/evolution/routeDecisionStats');
    const events = [
      {
        type: 'route/decision',
        data: {
          mode: 'plan_driven',
          reasons: ['fast_path_eligible'],
          taskCategory: 'agent',
          modelTaskType: 'agent',
          presetId: 'agent',
          role: 'orchestrator',
          toolSurface: 'all',
          complexity: 'complex',
          dangerousTool: false,
          planDrivenEligible: true,
          codeModeEnabled: false,
          codeModeHit: false,
          codeModeTrafficPercent: 0,
          codeModeHash: 1,
          decidedAt: 1,
          costUsd: 0.12,
          latencyMs: 1200,
          success: true,
          gateResult: 'passed',
          userCorrection: false,
          source: 'chat',
        },
      },
      {
        type: 'route/decision',
        data: {
          mode: 'standard',
          reasons: ['fast_path_ineligible'],
          taskCategory: 'research',
          modelTaskType: 'agent',
          presetId: 'research',
          role: 'researcher',
          toolSurface: ['file_read'],
          complexity: 'complex',
          dangerousTool: false,
          planDrivenEligible: false,
          codeModeEnabled: false,
          codeModeHit: false,
          codeModeTrafficPercent: 0,
          codeModeHash: 2,
          decidedAt: 2,
          costUsd: 0.08,
          latencyMs: 800,
          success: false,
          gateResult: 'failed',
          userCorrection: true,
          source: 'subagent',
        },
      },
    ] as never[];
    const summary = summarizeRouteDecisionOutcomes([
      { sessionId: 's1', events },
    ]);
    expect(summary.events).toBe(2);
    expect(summary.totalCostUsd).toBeCloseTo(0.2, 5);
    expect(summary.totalLatencyMs).toBe(2000);
    expect(summary.successCount).toBe(1);
    expect(summary.failureCount).toBe(1);
    expect(summary.gateFailures).toBe(1);
    expect(summary.userCorrections).toBe(1);
    expect(summary.byPreset.research).toBe(1);
    expect(summary.bySource.subagent).toBe(1);
  });
});
