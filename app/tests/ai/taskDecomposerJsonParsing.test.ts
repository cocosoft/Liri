// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #678：TaskDecomposer 必须从多 JSON 对象响应中提取含 subTasks 的目标对象，
 * 不得因贪婪正则解析失败而静默降级为单步。
 */
import { describe, expect, it } from 'bun:test';
import { TaskDecomposer } from '../../src/ai/router/TaskDecomposer.js';
import type { AIProvider } from '../../src/ai/providers/AIProvider.js';

function makeDecomposer(content: string): TaskDecomposer {
  const provider = {
    id: 'decomposer-provider',
    displayName: 'Fake Decomposer',
    chat: async () => ({ content, model: 'decomposer-model' }),
  } as unknown as AIProvider;
  return new TaskDecomposer(null, provider);
}

describe('TaskDecomposer JSON 提取（Issue #678）', () => {
  it('目标 JSON 后带示例对象时仍解析出多子任务结果', async () => {
    const decomposer = makeDecomposer(
      'Here: {"mainTier":"complex","reasoning":"plan","subTasks":[{"id":"step-1","description":"do work","tier":"complex","dependsOn":[]}]} Example: {"note":"x"}'
    );
    const result = await decomposer.decompose('原始请求');
    expect(result.mainTier).toBe('complex');
    expect(result.reasoning).toBe('plan');
    expect(result.subTasks).toHaveLength(1);
    expect(result.subTasks[0].id).toBe('step-1');
    expect(result.subTasks[0].description).toBe('do work');
  });

  it('前置其它 JSON 对象时跳过并找到含 subTasks 的对象', async () => {
    const decomposer = makeDecomposer(
      '{"note":"x"} {"mainTier":"simple","reasoning":"r","subTasks":[{"id":"s1","description":"d"}]}'
    );
    const result = await decomposer.decompose('原始请求');
    expect(result.subTasks).toHaveLength(1);
    expect(result.subTasks[0].id).toBe('s1');
    expect(result.subTasks[0].description).toBe('d');
    expect(result.reasoning).toBe('r');
  });

  it('纯 JSON 正常响应保持解析', async () => {
    const decomposer = makeDecomposer(
      '{"mainTier":"medium","reasoning":"ok","subTasks":[{"id":"step-1","description":"single","dependsOn":[]}]}'
    );
    const result = await decomposer.decompose('原始请求');
    expect(result.mainTier).toBe('medium');
    expect(result.subTasks[0].description).toBe('single');
  });
});
