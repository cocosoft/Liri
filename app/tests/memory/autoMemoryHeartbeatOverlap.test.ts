/**
 * GitHub #506：AutoMemoryHeartbeat.beat 单飞守护，慢心跳不会并发重入。
 */
import { describe, expect, it } from 'bun:test';
import { AutoMemoryHeartbeat } from '@openliri/infra/memory/AutoMemoryHeartbeat';

type BeatAccess = { beat(): Promise<void> };

describe('AutoMemoryHeartbeat 重入保护（#506）', () => {
  it('进行中再次 beat 被跳过；放行后完成，后续 beat 恢复可用', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const hb = new AutoMemoryHeartbeat(async () => {
      calls += 1;
      await gate;
      return true;
    });
    const beat = (hb as unknown as BeatAccess).beat.bind(hb);

    const p1 = beat();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const p2 = beat();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBe(1);
    release();
    await Promise.all([p1, p2]);
    expect(calls).toBe(2);

    await beat();
    expect(calls).toBe(4);
  });
});
