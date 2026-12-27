/**
 * GitHub #629：重复 start 不泄漏旧 interval，stop 后不再触发。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { DreamIdleDetector } from '@modules/dream';

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

describe('DreamIdleDetector 重复 start 保护（#629）', () => {
  let detector: DreamIdleDetector | null = null;

  afterEach(() => {
    detector?.stop();
    detector = null;
  });

  it('start 两次后 stop，之后不再触发 onIdle', async () => {
    detector = new DreamIdleDetector(5, 5);
    let fired = 0;
    const onIdle = () => {
      fired += 1;
    };
    detector.start(onIdle);
    detector.start(onIdle);

    await sleep(40);
    detector.stop();
    const atStop = fired;
    expect(atStop).toBeGreaterThan(0);
    await sleep(40);
    expect(fired).toBe(atStop);
  });
});
