/**
 * extractWorkflowStepUsage totalTokens=0 明细回退回归（issue #2515）。
 */
import { describe, expect, it } from 'bun:test';
import { extractWorkflowStepUsage } from '../../src/workspace/WorkflowTemplateProvider';

describe('extractWorkflowStepUsage total=0（issue #2515）', () => {
  it('totalTokens=0 且带 input/output 明细时使用明细之和', () => {
    expect(
      extractWorkflowStepUsage({
        usage: { total_tokens: 0, prompt_tokens: 10, completion_tokens: 5 },
      })
    ).toEqual({ inputTokens: 10, outputTokens: 5, totalTokens: 15 });

    expect(
      extractWorkflowStepUsage({
        tokenUsage: { totalTokens: 0, inputTokens: 7, outputTokens: 3 },
      })
    ).toEqual({ inputTokens: 7, outputTokens: 3, totalTokens: 10 });
  });

  it('正数 total 优先；仅 total=0 返回 0；无字段返回 undefined', () => {
    expect(
      extractWorkflowStepUsage({
        usage: { total_tokens: 9, prompt_tokens: 10, completion_tokens: 5 },
      })
    ).toEqual({ inputTokens: 10, outputTokens: 5, totalTokens: 9 });

    expect(extractWorkflowStepUsage({ usage: { total_tokens: 0 } })).toEqual({
      totalTokens: 0,
    });
    expect(extractWorkflowStepUsage({})).toBeUndefined();
  });
});
