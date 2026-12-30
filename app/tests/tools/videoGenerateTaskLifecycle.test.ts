/**
 * VideoGenerateTool 异步任务取消标记/定时器生命周期回归（issue #2372）。
 */
import { describe, expect, it } from 'bun:test';
import { VideoGenerateTool } from '@openliri/tool-media';

describe('VideoGenerateTool 任务生命周期（issue #2372）', () => {
  it('未知任务取消不无限增长静态集合', () => {
    for (let i = 0; i < 50; i++) {
      VideoGenerateTool.cancelTask(`ghost-${i}`);
    }
    expect(VideoGenerateTool.getCancelledTaskCountForTest()).toBe(0);
  });

  it('取消活跃任务立即清理定时器，任务结束后清理取消标记', async () => {
    const tool = new VideoGenerateTool();
    let resolveRun!: (v: unknown) => void;
    const pending = new Promise((resolve) => {
      resolveRun = resolve;
    });
    (
      tool as unknown as { runVideoGeneration: () => Promise<unknown> }
    ).runVideoGeneration = () => pending;
    const executed = (
      tool as unknown as {
        executeAsync: (p: unknown) => { data: { taskId: string } };
      }
    ).executeAsync({ prompt: 'cat', async: true });
    const taskId = executed.data.taskId;
    expect(taskId).toBeTruthy();

    VideoGenerateTool.cancelTask(taskId);
    const timers = (
      VideoGenerateTool as unknown as {
        activeTimers: Map<string, unknown>;
      }
    ).activeTimers;
    expect(timers.has(taskId)).toBe(false);

    resolveRun({ success: false, error: 'cancelled' });
    await new Promise((r) => setTimeout(r, 0));
    expect(VideoGenerateTool.getCancelledTaskCountForTest()).toBe(0);
  });
});
