// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #980：简单分解必须把已计算的 tier 写入子任务，避免 OrchEngine/SmartRouter 再次调用 Judge。
 */
import { describe, expect, it } from 'bun:test';
import { TaskDecomposer } from '../../src/ai/router/TaskDecomposer.js';
import type { JudgeResult } from '../../src/ai/router/types.js';

describe('TaskDecomposer 简单分解 tier 传递（Issue #980）', () => {
  it('classifyFn 返回的 tier 写入子任务', async () => {
    const decomposer = new TaskDecomposer(
      async (): Promise<JudgeResult> => ({
        tier: 'simple',
        confidence: 0.9,
        reason: 'test',
        source: 'local',
      })
    );
    const result = await decomposer.decompose('hi');
    expect(result.mainTier).toBe('simple');
    expect(result.subTasks[0].tier).toBe('simple');
  });

  it('classifyFn 抛错时回退 medium 并写入子任务', async () => {
    const decomposer = new TaskDecomposer(async (): Promise<JudgeResult> => {
      throw new Error('judge down');
    });
    const result = await decomposer.decompose('hi');
    expect(result.mainTier).toBe('medium');
    expect(result.subTasks[0].tier).toBe('medium');
  });

  it('无 classifyFn 时默认 medium 并写入子任务', async () => {
    const decomposer = new TaskDecomposer(null);
    const result = await decomposer.decompose('hi');
    expect(result.mainTier).toBe('medium');
    expect(result.subTasks[0].tier).toBe('medium');
  });
});
