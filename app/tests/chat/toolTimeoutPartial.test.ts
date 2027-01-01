/**
 * 2026-12-06（R2-5）：Agent 长工具超时返回**部分进度**（不再只有空失败）。
 *
 * 真机 `session_mxaxhbevc6e723c708`：`agent` 工具 300s 超时只返回
 * `result:null, error:'工具执行超时'`，子代理已完成的步骤全部丢失。
 */
import { describe, expect, it } from 'bun:test';

import {
  buildAgentProgressPartial,
  withToolTimeout,
} from '../../src/chat/services/ToolTimeoutWrapper';

describe('buildAgentProgressPartial：把进度事件转成部分结果', () => {
  it('空事件 ⇒ null（不编造部分结果）', () => {
    expect(buildAgentProgressPartial([])).toBeNull();
    expect(buildAgentProgressPartial([{ data: {} }])).toBeNull();
  });

  it('有进度 ⇒ 带子代理名与消息，并标注非最终结果', () => {
    const partial = buildAgentProgressPartial([
      {
        data: {
          agentName: 'explore',
          message: '调用工具: file_read',
          action: 'tool_use',
        },
      },
      {
        data: {
          agentName: 'explore',
          message: '子代理执行第 3/200 轮',
          action: 'thinking',
        },
      },
    ]);

    expect(partial).not.toBeNull();
    expect(partial!.eventCount).toBe(2);
    expect(partial!.output).toContain('非最终结果');
    expect(partial!.output).toContain('[explore] 调用工具: file_read');
    expect(partial!.output).toContain('[explore] 子代理执行第 3/200 轮');
  });
});

describe('withToolTimeout：超时回传部分进度', () => {
  it('提供 getPartial ⇒ 结果携带部分进度 + metadata.partial', async () => {
    const result = await withToolTimeout(
      () => new Promise(() => {}),
      { id: 't1', name: 'agent', arguments: {} },
      30,
      () => ({ output: '【部分】已完成 2 步', eventCount: 2 })
    );

    expect(result.error).toContain('部分进度');
    expect(result.result).toBe('【部分】已完成 2 步');
    expect(result.failureKind).toBe('tool_error');
    expect(result.metadata?.partial).toBe(true);
    expect(result.metadata?.partialEventCount).toBe(2);
    expect(result.metadata?.retryable).toBe(false);
    // #2935：外层包装器超时与引擎超时在归因上可区分
    expect(result.metadata?.timeoutSource).toBe('agent_tool_wrapper');
  });

  it('无 getPartial ⇒ 保持原超时结果（result=null，不伪造部分结果）', async () => {
    const result = await withToolTimeout(
      () => new Promise(() => {}),
      { id: 't2', name: 'bash', arguments: {} },
      30
    );

    expect(result.result).toBeNull();
    expect(result.error).toContain('超时');
    expect(result.metadata?.partial).toBeUndefined();
  });
});
