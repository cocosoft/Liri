// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 任务完成总结（2026-12-06）。
 *
 * 背景：编排任务终态回执原本只有「X/Y 步完成」，用户看不到任务做了什么。
 * 本用例锁定：剥离步骤标记、取结论行、按状态生成完成情况要点。
 */
import { describe, expect, it } from 'bun:test';

import {
  buildCompletionSummary,
  stripTaskMarkers,
  summarizeTaskOutput,
} from '../../src/tasks/completionSummary';

describe('stripTaskMarkers', () => {
  it('剥离 STEP_STATUS / STEP_BLOCKED / NON_CONVERGED / DEPENDENCY 标记', () => {
    const text =
      '已实现登录页。\n[STEP_STATUS: step_done]\n[DEPENDENCY_DEGRADED] 前驱未完成\n[NON_CONVERGED:io_loop] 未收敛';
    const cleaned = stripTaskMarkers(text);
    expect(cleaned).toContain('已实现登录页。');
    expect(cleaned).not.toContain('STEP_STATUS');
    expect(cleaned).not.toContain('DEPENDENCY_DEGRADED');
    expect(cleaned).not.toContain('NON_CONVERGED');
  });
});

describe('summarizeTaskOutput', () => {
  it('优先取靠后的结论行，并去掉列表前缀与标记', () => {
    const text = [
      '我先读取文件。',
      '- 已完成登录页，新增 2 个文件。',
      '[STEP_STATUS: step_done]',
    ].join('\n');
    expect(summarizeTaskOutput(text)).toBe('已完成登录页，新增 2 个文件。');
  });

  it('过短的行回退到首行；超长截断且加省略号', () => {
    expect(summarizeTaskOutput('开始\n完成')).toBe('开始');
    const long = 'x'.repeat(300);
    const gist = summarizeTaskOutput(long, 20);
    expect(gist.length).toBe(21);
    expect(gist.endsWith('…')).toBe(true);
  });

  it('空文本 ⇒ 空串（不编造）', () => {
    expect(summarizeTaskOutput(undefined)).toBe('');
    expect(summarizeTaskOutput('   ')).toBe('');
  });
});

describe('buildCompletionSummary', () => {
  it('按状态输出图标与要点，并折叠超出上限的条目', () => {
    const text = buildCompletionSummary(
      [
        { label: '需求分析', status: 'success', detail: '已产出 PRD' },
        { label: '设计', status: 'failure', detail: '类型检查未通过' },
        { label: '交付', status: 'omitted' },
        { label: '验收', status: 'waiting' },
      ],
      2
    );
    expect(text).toContain('完成情况：');
    expect(text).toContain('✅ 需求分析：已产出 PRD');
    expect(text).toContain('⚠️ 设计：类型检查未通过');
    expect(text).toContain('…另有 2 项');
    expect(text).not.toContain('交付');
  });

  it('无有效条目 ⇒ 空串（调用方不追加空标题）', () => {
    expect(buildCompletionSummary([])).toBe('');
    expect(buildCompletionSummary([{ label: '  ', status: 'success' }])).toBe(
      ''
    );
  });
});
