/**
 * Issue #1404：TaskQueue 非法并发数归一为合法并发，任务不被跳过。
 */
import { describe, expect, it } from 'bun:test';
import { TaskQueue } from '@openliri/knowledge/TaskQueue';

describe('TaskQueue 并发数收敛', () => {
  it('concurrency 0/-1/NaN 回退为 1 并执行任务；正常并发不回归', async () => {
    for (const concurrency of [0, -1, Number.NaN]) {
      const queue = new TaskQueue({ concurrency });
      let ran = false;
      queue.enqueue('t1', 'test', async () => {
        ran = true;
      });
      const state = await queue.run();
      expect(ran).toBe(true);
      expect(state.total).toBe(1);
      expect(state.done).toBe(1);
      expect(state.pending).toBe(0);
      expect(state.failed).toBe(0);
    }

    const queue2 = new TaskQueue({ concurrency: 2 });
    let count = 0;
    queue2.enqueue('a', 'a', async () => {
      count++;
    });
    queue2.enqueue('b', 'b', async () => {
      count++;
    });
    const state2 = await queue2.run();
    expect(count).toBe(2);
    expect(state2.done).toBe(2);
  });
});
