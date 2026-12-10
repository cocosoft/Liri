/**
 * 2026-12-10（真机 `session_mxhlesj1a944eadb81`）：强制收敛的**归因路径 A**回归。
 *
 * 旧实现把 `maxIterations` 收到当前轮 ⇒ 收尾被折叠成 `max_turns`，文案显示被改写后的
 * 假上限 `(23)`，且 `exploration_fatigue` 相位/原因码是死配置。
 * 路径 A：独立标记 + 真实相位 + `onMaxIterations()` 之后写 `lastError`（带上总结）。
 */
import { describe, expect, test } from 'bun:test';
import { ReActLoop } from '@modules/query/ReActLoop';
import type {
  ActResult,
  ReasonResult,
  ReActEvent,
  ReActState,
} from '@modules/query/ReActLoop';

interface TestResult {
  phase: string;
  reason: string;
  lastError?: string;
  iteration: number;
  maxIterations: number;
}

class ConvergeLoop extends ReActLoop<
  { prompt: string },
  undefined,
  TestResult
> {
  private rounds = 0;

  constructor() {
    super({ maxIterations: 10 });
  }

  protected async *reason(): AsyncGenerator<
    ReActEvent,
    ReasonResult<undefined>
  > {
    this.rounds += 1;
    return {
      text: '',
      toolCalls: [
        { id: `c${this.rounds}`, name: 'grep', input: { n: this.rounds } },
      ],
      finishReason: 'tool_calls',
    };
  }

  protected async *act(): AsyncGenerator<ReActEvent, ActResult> {
    // 第一轮工具执行后触发收敛（与探索疲劳守卫同一入口）
    this.requestForceConverge('exploration_fatigue');
    return {
      results: [
        {
          toolCallId: `c${this.rounds}`,
          name: 'grep',
          status: 'success' as const,
        },
      ],
      allSucceeded: true,
      anyAborted: false,
    };
  }

  protected shouldContinue(): boolean {
    return true;
  }

  protected override getMaxIterationsSummary(): string | undefined {
    return 'SUMMARY-CONTENT';
  }

  protected finalize(state: ReActState): TestResult {
    return {
      phase: state.phase,
      reason: this.getTerminationReason(),
      ...(state.lastError ? { lastError: state.lastError } : {}),
      iteration: state.iteration,
      maxIterations: this.config.maxIterations,
    };
  }
}

async function drain(loop: ConvergeLoop) {
  const events: ReActEvent[] = [];
  const iterator = loop.run({ prompt: 'x' });
  let next = await iterator.next();
  while (!next.done) {
    events.push(next.value);
    next = await iterator.next();
  }
  return { events, result: next.value as TestResult };
}

describe('强制收敛归因（路径 A）', () => {
  test('相位/原因码为 exploration_fatigue，且不改写 maxIterations', async () => {
    const { result } = await drain(new ConvergeLoop());
    expect(result.phase).toBe('exploration_fatigue');
    expect(result.reason).toBe('exploration_fatigue');
    // 关键：真实配置上限保持不变（旧实现会被改成当前轮次）
    expect(result.maxIterations).toBe(10);
  });

  test('lastError 非空且带 onMaxIterations 总结（避免空正文丢轮次）', async () => {
    const { result } = await drain(new ConvergeLoop());
    expect(result.lastError ?? '').toContain('收敛策略');
    expect(result.lastError ?? '').toContain('SUMMARY-CONTENT');
  });

  test('仍产出 max_iterations 收尾事件（前端可区分截断）', async () => {
    const { events } = await drain(new ConvergeLoop());
    expect(events.some((event) => event.type === 'max_iterations')).toBe(true);
  });
});
