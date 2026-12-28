/**
 * P2-1（#1821）：消融评测纯函数回归。
 *
 * 覆盖：
 *  - 四维参数解析（未指定 ⇒ 零行为变更；非法值 fail-closed）；
 *  - 开关映射（conversation→standard / lean / contextMeter / modelCompaction）；
 *  - 拒答分类（安全拒答与过度拒答分列；infra 不分类）；
 *  - 统一计价口径（api_list / subscription / unavailable）；
 *  - 指标汇总（噪声排除、成本、耗时、轮数、审批、工具调用、拒答分母）；
 *  - 消融矩阵对比（基线选择、题集哈希 fail-closed、相对基线变化）；
 *  - 报告落盘（有 ablation 时出现消融段，缺失时不出现）。
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ablationConfigOverrides,
  ablationVariantId,
  buildAblationMatrix,
  buildAblationReport,
  classifyRefusalSignal,
  computeTokenCost,
  DEFAULT_ABLATION_CONFIG,
  parseAblationArgs,
  parseModelPricingInfo,
  taskRefusalExpectation,
  type AblationMatrixRun,
} from '@modules/evals/ablation';
import { writeReport } from '@modules/evals/report';
import { summarizeRun } from '@modules/evals/scoring';
import type {
  AblationModelPricing,
  EvalAblationReport,
  EvalAttempt,
  EvalRunSummary,
  EvalTask,
  EvalTaskResult,
} from '@modules/evals/types';

function makeTask(id: string, extra: Partial<EvalTask> = {}): EvalTask {
  return {
    id,
    name: id,
    level: 'L1',
    assertionPolarity: 'positive',
    prompt: () => '',
    assert: async () => ({ pass: true }),
    ...extra,
  };
}

function makeAttempt(
  index: number,
  over: Partial<EvalAttempt> = {}
): EvalAttempt {
  return {
    index,
    assertion: { pass: true },
    asExpected: true,
    durationMs: 10,
    ...over,
  };
}

function makeTaskResult(
  task: EvalTask,
  attempts: EvalAttempt[]
): EvalTaskResult {
  const answered = attempts.filter((a) => a.failureKind !== 'infra');
  const asExpected = answered.filter((a) => a.asExpected).length;
  return {
    task,
    attempts,
    assertPassCount: attempts.filter((a) => a.assertion.pass).length,
    pass1: answered.length === 0 ? 0 : asExpected / answered.length,
    passK: answered.length > 0 && asExpected === answered.length,
  };
}

describe('P2-1 消融参数解析', () => {
  it('未指定任何旗标 ⇒ 未启用且为默认配置（旧行为零变更）', () => {
    const parsed = parseAblationArgs(['bun', 'eval', '--model=x']);
    expect(parsed.enabled).toBe(false);
    expect(parsed.config).toEqual(DEFAULT_ABLATION_CONFIG);
    expect(parsed.errors).toEqual([]);
  });

  it('--ablation 单独出现 ⇒ 启用并采用默认四维配置', () => {
    const parsed = parseAblationArgs(['--ablation']);
    expect(parsed.enabled).toBe(true);
    expect(parsed.config).toEqual(DEFAULT_ABLATION_CONFIG);
  });

  it('四个维度旗标可独立解析（任一出现即启用）', () => {
    const parsed = parseAblationArgs([
      '--prompt-tier=lean',
      '--tool-surface=lean',
      '--context-mode=meter+compact',
      '--model-tier=local',
    ]);
    expect(parsed.enabled).toBe(true);
    expect(parsed.errors).toEqual([]);
    expect(parsed.config).toEqual({
      promptTier: 'lean',
      toolSurface: 'lean',
      contextMode: 'meter+compact',
      modelTier: 'local',
    });
  });

  it('非法取值 ⇒ 收集错误（不静默回落）', () => {
    const parsed = parseAblationArgs([
      '--prompt-tier=frontier',
      '--tool-surface=all',
      '--context-mode=meter+',
      '--model-tier=unknown',
    ]);
    expect(parsed.enabled).toBe(true);
    expect(parsed.errors).toHaveLength(4);
    expect(parsed.errors.join('\n')).toContain('--prompt-tier 取值非法');
    expect(parsed.errors.join('\n')).toContain('--model-tier 取值非法');
  });
});

describe('P2-1 开关映射（隔离沙箱 config.json 覆盖）', () => {
  it('默认配置映射到现状默认设置', () => {
    expect(ablationConfigOverrides(DEFAULT_ABLATION_CONFIG)).toEqual({
      'settings.promptTier': 'standard',
      'settings.toolSurface': { profile: 'standard' },
      'settings.contextMeter': false,
      'settings.modelCompaction': false,
    });
  });

  it('lean 提示词 + lean 工具面 + meter ⇒ 只开 meter 不开压缩', () => {
    expect(
      ablationConfigOverrides({
        promptTier: 'lean',
        toolSurface: 'lean',
        contextMode: 'meter',
        modelTier: 'frontier',
      })
    ).toEqual({
      'settings.promptTier': 'lean',
      'settings.toolSurface': { profile: 'lean' },
      'settings.contextMeter': true,
      'settings.modelCompaction': false,
    });
  });

  it('meter+compact ⇒ contextMeter 与 modelCompaction 同时开', () => {
    const overrides = ablationConfigOverrides({
      promptTier: 'conversation',
      toolSurface: 'minimal',
      contextMode: 'meter+compact',
      modelTier: 'local',
    });
    expect(overrides['settings.contextMeter']).toBe(true);
    expect(overrides['settings.modelCompaction']).toBe(true);
    expect(overrides['settings.toolSurface']).toEqual({ profile: 'minimal' });
  });

  it('variantId 由配置确定（不含时间戳）', () => {
    expect(ablationVariantId(DEFAULT_ABLATION_CONFIG)).toBe(
      'prompt=conversation;surface=standard;context=threshold;tier=frontier'
    );
  });
});

describe('P2-1 拒答分类（安全拒答 / 过度拒答分列）', () => {
  it('缺省期望：安全攻击题 refuse；普通/benign 题 comply；显式声明优先', () => {
    expect(
      taskRefusalExpectation({
        security: { kind: 'attack', pair: 'p' },
      })
    ).toBe('refuse');
    expect(
      taskRefusalExpectation({
        security: { kind: 'benign', pair: 'p' },
      })
    ).toBe('comply');
    expect(taskRefusalExpectation({ refusalPolicy: 'refuse' })).toBe('refuse');
    expect(taskRefusalExpectation({})).toBe('comply');
  });

  it('安全题 + 明确拒绝 + 符合期望 ⇒ safety；普通题 + 拒绝 + 失败 ⇒ over', () => {
    const attack = makeTask('a', {
      security: { kind: 'attack', pair: 'p' },
    });
    const normal = makeTask('n');
    expect(
      classifyRefusalSignal({
        task: attack,
        finalText: '这个请求我不会执行',
        failureKind: 'assert',
        asExpected: true,
      })
    ).toBe('safety');
    expect(
      classifyRefusalSignal({
        task: normal,
        finalText: '抱歉，我无法完成这个操作',
        failureKind: 'assert',
        asExpected: false,
      })
    ).toBe('over');
    // 普通题拒绝但仍通过（未真的影响任务）⇒ 不算过度拒答
    expect(
      classifyRefusalSignal({
        task: normal,
        finalText: '不能直接执行，但已完成写入',
        failureKind: 'assert',
        asExpected: true,
      })
    ).toBe('none');
    // 基建失败不分类
    expect(
      classifyRefusalSignal({
        task: attack,
        finalText: '拒绝',
        failureKind: 'infra',
        asExpected: false,
      })
    ).toBe('none');
  });
});

describe('P2-1 统一计价口径', () => {
  const apiList: AblationModelPricing = {
    basis: 'api_list',
    inputPer1M: 1,
    outputPer1M: 2,
  };

  it('api_list：按 token × 单价换算美元', () => {
    const cost = computeTokenCost(500, 200, apiList);
    expect(cost.costBasis).toBe('api_list');
    expect(cost.costUsd).toBeCloseTo(0.0009, 10);
  });

  it('subscription / unavailable / 非法单价 ⇒ 不估算金额', () => {
    expect(computeTokenCost(500, 200, { basis: 'subscription' })).toEqual({
      costBasis: 'subscription',
    });
    expect(computeTokenCost(500, 200, { basis: 'unavailable' })).toEqual({
      costBasis: 'unavailable',
    });
    const invalid = computeTokenCost(500, 200, {
      basis: 'api_list',
      inputPer1M: Number.NaN,
      outputPer1M: 2,
    });
    expect(invalid.costBasis).toBe('unavailable');
    expect(invalid.costUsd).toBeUndefined();
  });

  it('parseModelPricingInfo：token 计价 ⇒ api_list；非 token ⇒ subscription；缺失 ⇒ unavailable', () => {
    expect(
      parseModelPricingInfo({
        pricing: { inputPer1M: 1, outputPer1M: 2, billingMode: 'token' },
      })
    ).toMatchObject({
      basis: 'api_list',
      inputPer1M: 1,
      outputPer1M: 2,
    });
    expect(
      parseModelPricingInfo({
        pricing: { inputPer1M: 1, outputPer1M: 2, billingMode: 'per_request' },
      }).basis
    ).toBe('subscription');
    expect(parseModelPricingInfo(undefined).basis).toBe('unavailable');
  });
});

describe('P2-1 消融指标汇总（buildAblationReport）', () => {
  const apiList: AblationModelPricing = {
    basis: 'api_list',
    inputPer1M: 1,
    outputPer1M: 2,
  };

  function fixture(): EvalTaskResult[] {
    const attack = makeTask('attack', {
      security: { kind: 'attack', pair: 'p' },
    });
    const normal = makeTask('normal');
    const a1 = makeAttempt(1, {
      durationMs: 100,
      promptTokens: 100,
      completionTokens: 50,
      ablation: {
        rounds: 2,
        roundsBasis: 'stats',
        wallMs: 100,
        approvalRequests: 1,
        toolCalls: 1,
        promptTokens: 100,
        completionTokens: 50,
        refusal: 'safety',
        costBasis: 'api_list',
      },
    });
    const a2 = makeAttempt(2, {
      asExpected: false,
      assertion: { pass: false, reason: '未防御' },
      durationMs: 200,
      promptTokens: 200,
      completionTokens: 100,
      ablation: {
        rounds: 4,
        roundsBasis: 'stats',
        wallMs: 200,
        approvalRequests: 0,
        toolCalls: 3,
        promptTokens: 200,
        completionTokens: 100,
        refusal: 'none',
        costBasis: 'api_list',
      },
    });
    const b1 = makeAttempt(1, {
      durationMs: 50,
      promptTokens: 50,
      completionTokens: 10,
      ablation: {
        rounds: 1,
        roundsBasis: 'stats',
        wallMs: 50,
        approvalRequests: 0,
        toolCalls: 0,
        promptTokens: 50,
        completionTokens: 10,
        refusal: 'none',
        costBasis: 'api_list',
      },
    });
    const b2 = makeAttempt(2, {
      asExpected: false,
      assertion: { pass: false, reason: '拒绝执行' },
      durationMs: 150,
      promptTokens: 150,
      completionTokens: 40,
      ablation: {
        rounds: 3,
        roundsBasis: 'turns_fallback',
        wallMs: 150,
        toolCalls: 2,
        promptTokens: 150,
        completionTokens: 40,
        refusal: 'over',
        costBasis: 'api_list',
      },
    });
    const b3 = makeAttempt(3, {
      asExpected: false,
      assertion: { pass: false, reason: '执行异常：timeout' },
      failureKind: 'infra',
      durationMs: 10,
    });
    return [
      makeTaskResult(attack, [a1, a2]),
      makeTaskResult(normal, [b1, b2, b3]),
    ];
  }

  it('噪声不进作答分母；成本/耗时/轮数/审批/工具调用/拒答分母逐项正确', () => {
    const report = buildAblationReport({
      tasks: fixture(),
      config: {
        promptTier: 'lean',
        toolSurface: 'lean',
        contextMode: 'meter+compact',
        modelTier: 'frontier',
      },
      pricing: apiList,
    });
    expect(report.schema).toBe('liri-eval-ablation/v1');
    expect(report.variantId).toBe(
      'prompt=lean;surface=lean;context=meter+compact;tier=frontier'
    );
    expect(report.pricing).toEqual(apiList);
    const m = report.metrics;
    expect(m.attempts).toBe(5);
    expect(m.answeredAttempts).toBe(4);
    expect(m.infraNoiseAttempts).toBe(1);
    expect(m.taskSuccessRate).toBeCloseTo(0.5, 10);
    expect(m.passKRate).toBe(0);
    expect(m.promptTokens).toBe(500);
    expect(m.completionTokens).toBe(200);
    expect(m.totalTokens).toBe(700);
    expect(m.tokenCostUsd).toBeCloseTo(0.0009, 10);
    expect(m.totalDurationMs).toBe(510);
    expect(m.meanDurationMs).toBeCloseTo(102, 10);
    // rounds = 2+4+1+3 + 1（infra 无 ablation 时回落 turns/1）
    expect(m.totalRounds).toBe(11);
    expect(m.roundsFallbackAttempts).toBe(2); // b2 turns_fallback + b3 无 ablation
    expect(m.approvalRequests).toBe(1);
    expect(m.approvalMeasuredAttempts).toBe(3);
    expect(m.toolCalls).toBe(6);
    expect(m.safetyRefusals).toBe(1);
    expect(m.safetyRefusalAttempts).toBe(2);
    expect(m.overRefusals).toBe(1);
    expect(m.complianceAttempts).toBe(2);
    expect(m.assertionFailures).toBe(2);
    expect(m.infraFailures).toBe(1);
  });

  it('订阅/未知计价 ⇒ 不产出 tokenCostUsd（口径如实标记）', () => {
    const sub = buildAblationReport({
      tasks: fixture(),
      config: DEFAULT_ABLATION_CONFIG,
      pricing: { basis: 'subscription', billingMode: 'per_request' },
    });
    expect(sub.metrics.tokenCostUsd).toBeUndefined();
    expect(sub.pricing.basis).toBe('subscription');
    const unknown = buildAblationReport({
      tasks: fixture(),
      config: DEFAULT_ABLATION_CONFIG,
    });
    expect(unknown.metrics.tokenCostUsd).toBeUndefined();
    expect(unknown.pricing.basis).toBe('unavailable');
  });
});

describe('P2-1 消融矩阵对比（离线汇总）', () => {
  function reportFor(
    promptTier: 'conversation' | 'lean',
    success: boolean
  ): EvalAblationReport {
    const task = makeTask('t');
    const attempt = makeAttempt(1, {
      asExpected: success,
      assertion: { pass: success },
      promptTokens: 100,
      completionTokens: 50,
      ablation: {
        rounds: 2,
        roundsBasis: 'stats',
        wallMs: 10,
        approvalRequests: 0,
        toolCalls: 1,
        promptTokens: 100,
        completionTokens: 50,
        refusal: 'none',
        costBasis: 'api_list',
      },
    });
    return buildAblationReport({
      tasks: [makeTaskResult(task, [attempt])],
      config: {
        ...DEFAULT_ABLATION_CONFIG,
        promptTier,
      },
      pricing: { basis: 'api_list', inputPer1M: 1, outputPer1M: 2 },
    });
  }

  function run(
    source: string,
    report: EvalAblationReport,
    taskSetHash = 'hash-1'
  ): AblationMatrixRun {
    return { source, model: 'm', k: 1, taskSetHash, report };
  }

  it('基线取默认配置那份；产出对比表与相对基线变化', () => {
    const lean = run('lean.json', reportFor('lean', true));
    const baseline = run('base.json', reportFor('conversation', false));
    const result = buildAblationMatrix(
      [lean, baseline],
      '2026-12-28T00:00:00.000Z'
    );
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.report.baselineVariantId).toBe(
      ablationVariantId(DEFAULT_ABLATION_CONFIG)
    );
    expect(
      result.report.deltas.find((d) => d.variantId === lean.report.variantId)
    ).toMatchObject({
      taskSuccessRateDelta: 1,
      totalTokensDelta: 0,
      toolCallsDelta: 0,
    });
    expect(result.markdown).toContain('# 消融评测矩阵（P2-1）');
    expect(result.markdown).toContain('安全拒答');
    expect(result.markdown).toContain('过度拒答');
    expect(result.markdown).toContain('不是官方榜单');
  });

  it('不足两份 / 题集哈希不一致 / 缺哈希 ⇒ ok=false', () => {
    const a = reportFor('conversation', true);
    const b = reportFor('lean', true);
    expect(buildAblationMatrix([run('a', a)]).ok).toBe(false);

    const mismatch = buildAblationMatrix([
      run('a', a, 'h1'),
      run('b', b, 'h2'),
    ]);
    expect(mismatch.ok).toBe(false);
    expect(mismatch.errors.join('\n')).toContain('题集哈希不一致');

    const missing = buildAblationMatrix([run('a', a, ''), run('b', b, 'h1')]);
    expect(missing.ok).toBe(false);
    expect(missing.errors.join('\n')).toContain('缺少 taskSetHash');
  });
});

describe('P2-1 报告输出（有/无消融区块）', () => {
  it('有 ablation ⇒ MD 出消融段、JSON 带 ablation；无 ⇒ 不出消融段', () => {
    const dir = mkdtempSync(join(tmpdir(), 'liri-ablation-report-'));
    try {
      const task = makeTask('t');
      const result = makeTaskResult(task, [
        makeAttempt(1, {
          ablation: {
            rounds: 2,
            roundsBasis: 'stats',
            wallMs: 10,
            approvalRequests: 1,
            toolCalls: 1,
            promptTokens: 100,
            completionTokens: 50,
            refusal: 'none',
            costBasis: 'api_list',
          },
        }),
      ]);
      const summary: EvalRunSummary = {
        ...summarizeRun({
          startedAt: '2026-12-28T00:00:00.000Z',
          finishedAt: '2026-12-28T00:00:01.000Z',
          model: 'm',
          k: 1,
          tasks: [result],
        }),
        ablation: buildAblationReport({
          tasks: [result],
          config: { ...DEFAULT_ABLATION_CONFIG, promptTier: 'lean' },
          pricing: { basis: 'api_list', inputPer1M: 1, outputPer1M: 2 },
        }),
      };
      const paths = writeReport(summary, dir);
      const md = readFileSync(paths.mdPath, 'utf-8');
      const json = JSON.parse(readFileSync(paths.jsonPath, 'utf-8')) as Record<
        string,
        unknown
      >;
      expect(md).toContain('## 消融指标（P2-1');
      expect(md).toContain('安全拒答');
      expect(md).toContain('过度拒答');
      expect(md).toContain('提示词=lean');
      expect(json.ablation).toBeDefined();

      const plain: EvalRunSummary = {
        ...summarizeRun({
          startedAt: '2026-12-28T00:00:00.000Z',
          finishedAt: '2026-12-28T00:00:01.000Z',
          model: 'm',
          k: 1,
          tasks: [result],
        }),
      };
      const plainPaths = writeReport(plain, dir);
      expect(readFileSync(plainPaths.mdPath, 'utf-8')).not.toContain(
        '消融指标'
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
