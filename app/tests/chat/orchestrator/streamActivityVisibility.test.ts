/**
 * P1（#2975）：哪些流式 chunk 算“用户可见输出”。
 *
 * 工具轮的 execution_phase 只驱动浮动进度栏；若把它算作可见输出，顶层心跳会被
 * 每 5s 的进度块不断复位，长工具轮永远不发出“仍在运行”。
 */
import { describe, expect, it } from 'bun:test';
import { isUserVisibleStreamActivity } from '../../../src/chat/orchestrator/streamActivityVisibility.js';

describe('P1 #2975 流式活动可见性', () => {
  it('真实文本/工具事件算可见', () => {
    expect(isUserVisibleStreamActivity('hello')).toBe(true);
    expect(isUserVisibleStreamActivity({ type: 'text', content: 'hi' })).toBe(
      true
    );
    expect(
      isUserVisibleStreamActivity({ type: 'tool_call', content: '' })
    ).toBe(true);
  });

  it('execution_phase 与瞬态状态不算可见输出', () => {
    expect(
      isUserVisibleStreamActivity({
        type: 'execution_phase',
        content: '正在处理',
      })
    ).toBe(false);
    expect(
      isUserVisibleStreamActivity({
        type: 'status',
        content: '思考中',
        statusType: 'ai_thinking',
      })
    ).toBe(false);
    expect(
      isUserVisibleStreamActivity({
        type: 'status',
        content: '工具执行中 50%',
        statusType: 'tool_progress',
      })
    ).toBe(true);
  });

  it('空文本/未知类型按 fail-visible 与无输出区分', () => {
    expect(isUserVisibleStreamActivity('')).toBe(false);
    expect(isUserVisibleStreamActivity({ type: 'text', content: '   ' })).toBe(
      false
    );
    expect(
      isUserVisibleStreamActivity({ type: 'future_type', content: 'x' })
    ).toBe(true);
  });
});
