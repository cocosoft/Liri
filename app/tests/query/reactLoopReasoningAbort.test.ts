import { describe, expect, it } from 'bun:test';
import { addLogHandler } from '@openliri/infra/monitoring';
import {
  ReActLoop,
  createSystemAbortReason,
} from '@modules/query/ReActLoop';
import type {
  ActResult,
  ReasonResult,
} from '@modules/query/ReActLoop';

interface Outcome {
  reason: string;
  phase: string;
}

class AbortReasoningLoop extends ReActLoop<
  { prompt: string },
  undefined,
  Outcome
> {
  constructor() {
    super({ maxIterations: 3 });
  }

  protected async *reason(): AsyncGenerator<never, ReasonResult<undefined>> {
    throw createSystemAbortReason();
  }

  protected async *act(): AsyncGenerator<never, ActResult> {
    return { results: [], allSucceeded: true, anyAborted: false };
  }

  protected shouldContinue(): boolean {
    return false;
  }

  protected finalize(state: {
    phase: string;
    abortSource?: string;
  }): Outcome {
    return { reason: this.getTerminationReason(), phase: state.phase };
  }
}

describe('#2740 预期中止不记为 reasoning_error', () => {
  it('reasoning 抛 liri:system-abort ⇒ 无 reasoning_error 日志，按 aborted/system_aborted 收尾', async () => {
    const logs: Array<{ message?: unknown }> = [];
    const remove = addLogHandler((entry) => {
      logs.push(entry as { message?: unknown });
    });
    try {
      const loop = new AbortReasoningLoop();
      const events: unknown[] = [];
      const iter = loop.run({ prompt: 'x' });
      let step = await iter.next();
      while (!step.done) {
        events.push(step.value);
        step = await iter.next();
      }
      const outcome = step.value as Outcome;
      expect(outcome.phase).toBe('aborted');
      expect(['system_aborted', 'aborted']).toContain(outcome.reason);
      expect(
        logs.some(
          (entry) => entry.message === 'reActLoop:reasoning_error'
        )
      ).toBe(false);
      expect(events.some((event) => (event as { type?: string }).type === 'aborted')).toBe(true);
      expect(
        events.some((event) => (event as { type?: string }).type === 'error')
      ).toBe(false);
    } finally {
      remove();
    }
  });
});
