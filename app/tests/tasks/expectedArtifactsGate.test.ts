// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * P0-1（2026-12-08）：计划声明产物必须真实落盘，才允许标记步骤完成。
 *
 * 真机 `session_mxene16h360a2fef4b`：步骤 3 声称产出 `output/factual_findings.md`，
 * 磁盘上从未出现该文件，但步骤仍被标记完成、最终汇总报 4/4 完成。
 * 本用例锁定三处：
 *   ① Planner 输出的 `expectedArtifacts` 字段校验；
 *   ② 完成门的存在性判据（纯函数）；
 *   ③ 执行器接线（缺产物 ⇒ `[ARTIFACT_MISSING]` 失败，不落 completed）。
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  parsePlanDraft,
  SUBMIT_PLAN_TOOL_NAME,
} from '../../src/tasks/planOutputParser.js';
import { findMissingExpectedArtifacts } from '../../src/tasks/lro/stepArtifacts.js';

describe('parsePlanDraft — expectedArtifacts 字段（P0-1）', () => {
  it('接受与 steps 等长的字符串数组', () => {
    const parsed = parsePlanDraft(
      JSON.stringify({
        steps: ['写快照', '写报告'],
        acceptanceCriteria: ['存在', '存在'],
        expectedArtifacts: [['output/a.md'], ['output/b.md', 'output/c.md']],
      })
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.draft.expectedArtifacts).toEqual([
      ['output/a.md'],
      ['output/b.md', 'output/c.md'],
    ]);
  });

  it('无产物步骤用空数组表示', () => {
    const parsed = parsePlanDraft(
      JSON.stringify({
        steps: ['只读检查'],
        expectedArtifacts: [[]],
      })
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.draft.expectedArtifacts).toEqual([[]]);
  });

  it('缺省 ⇒ undefined（旧计划保持原口径，不误伤）', () => {
    const parsed = parsePlanDraft(JSON.stringify({ steps: ['a'] }));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.draft.expectedArtifacts).toBeUndefined();
  });

  it('非法形态 ⇒ 解析失败（不猜测、不静默丢弃）', () => {
    for (const bad of [
      { steps: ['a'], expectedArtifacts: 'output/a.md' },
      { steps: ['a'], expectedArtifacts: [1] },
      { steps: ['a'], expectedArtifacts: [['']] },
      { steps: ['a'], expectedArtifacts: [[1]] },
    ]) {
      expect(parsePlanDraft(JSON.stringify(bad)).ok).toBe(false);
    }
  });
});

describe('findMissingExpectedArtifacts — 完成门存在性判据', () => {
  it('全部存在 ⇒ 空数组', () => {
    const ws = mkdtempSync(join(tmpdir(), 'lro-artifacts-'));
    writeFileSync(join(ws, 'a.md'), 'x', 'utf8');
    expect(findMissingExpectedArtifacts(['a.md'], ws)).toEqual([]);
  });

  it('缺失项按声明顺序返回（不静默通过）', () => {
    const ws = mkdtempSync(join(tmpdir(), 'lro-artifacts-'));
    writeFileSync(join(ws, 'a.md'), 'x', 'utf8');
    expect(findMissingExpectedArtifacts(['a.md', 'missing.md'], ws)).toEqual([
      'missing.md',
    ]);
  });

  it('未声明 / 空数组 ⇒ 不校验（旧计划零行为变化）', () => {
    expect(findMissingExpectedArtifacts(undefined, 'C:\\none')).toEqual([]);
    expect(findMissingExpectedArtifacts([], 'C:\\none')).toEqual([]);
  });
});

describe('stepExecution — 完成门接线', () => {
  const src = readFileSync(
    join(__dirname, '..', '..', 'src', 'tasks', 'lro', 'stepExecution.ts'),
    'utf-8'
  );

  it('标记完成前校验计划声明产物', () => {
    expect(src).toContain('findMissingExpectedArtifacts(');
    expect(src).toContain('step.expectedArtifacts');
  });

  it('缺失即失败（而不是 completed）', () => {
    const missingAt = src.indexOf('[ARTIFACT_MISSING]');
    const completedAt = src.indexOf('taskOrchestrator.markStepCompleted');
    expect(missingAt).toBeGreaterThan(-1);
    expect(completedAt).toBeGreaterThan(missingAt);
  });
});

describe('planPhase — 结构化工具与提示词声明产物', () => {
  const src = readFileSync(
    join(__dirname, '..', '..', 'src', 'tasks', 'lro', 'planPhase.ts'),
    'utf-8'
  );

  it('submit_plan schema 含 expectedArtifacts', () => {
    expect(src).toContain('expectedArtifacts:');
  });

  it('提示词要求与 steps 等长并声明"不产出填 []"', () => {
    expect(src).toContain('expectedArtifacts');
    expect(src).toContain('不产出文件的步骤填 []');
  });

  it('createPlan 透传 expectedArtifacts', () => {
    const callAt = src.indexOf('deps.createPlan(');
    expect(callAt).toBeGreaterThan(-1);
    expect(src.indexOf('expectedArtifacts', callAt)).toBeGreaterThan(callAt);
  });
});

// 防止工具名/字段名漂移（与 planStructuredOutput 共用同一常量）
it('submit_plan 工具名仍为唯一出口', () => {
  expect(SUBMIT_PLAN_TOOL_NAME).toBe('submit_plan');
});
