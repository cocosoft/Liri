/**
 * 2026-12-02：工具进度**执行期实时透传**（真机缺陷回归）。
 *
 * 缺陷现场（会话 `session_mx57342r47e6be92c5`）：PowerShell 工具已显示
 * `✅ 已执行命令`，其下仍残留一条 `工具执行中 10%`，刷新后仍在（已随消息块落盘）。
 *
 * 根因：进度在 `onProgress` 里只收集到 `number[]`，等 `await executeTool` 结束后才
 * 批量 `yield tool_progress` ⇒ ① 执行期间用户看不到进度；② 进度排到结果之后；
 * ③ 前端 500ms 节流后只剩最早一条（10%）永久残留。
 *
 * 不变量：
 * 1. 工具仍在执行时，进度已经能到达消费方（不是"结束后补发"）；
 * 2. 工具结束后，晚到的进度被丢弃（不产生结果之后的 10%）；
 * 3. `tool_progress` 映射的 status chunk 带结构化 `statusType` + `toolCallId`
 *    （前端据此清理，不靠文案匹配）。
 */
import { describe, expect, it } from 'bun:test';

import {
  ToolResultPostProcess,
  buildToolRunHeartbeatStatus,
  createToolProgressQueue,
} from '../../src/chat/toolResultPostProcess.js';
import type {
  ToolProgressQueue,
  ToolResultPostProcessDeps,
} from '../../src/chat/toolResultPostProcess.js';
import { reactEventsToChunks } from '../../src/chat/reactEventsToChunks.js';
import type { ReActEvent } from '@modules/query';

type PumpProbe = {
  _pumpProgress: <T>(
    run: Promise<T>,
    queue: ToolProgressQueue
  ) => AsyncGenerator<ReActEvent, T>;
};

function makeProbe(): PumpProbe {
  const deps = {
    getCtx: () => ({ session: { id: 's-progress' } }),
  } as unknown as ToolResultPostProcessDeps;
  return new ToolResultPostProcess(deps) as unknown as PumpProbe;
}

describe('工具进度：执行期实时产出', () => {
  it('工具仍在执行时进度即可到达消费方（非结束后补发）', async () => {
    const probe = makeProbe();
    const queue = createToolProgressQueue();
    let release!: (value: string) => void;
    const run = new Promise<string>((resolve) => {
      release = resolve;
    });
    const gen = probe._pumpProgress(run, queue);

    queue.push('call_1', 10);
    const first = await gen.next();
    expect(first.done).toBe(false);
    expect(first.value).toEqual({
      type: 'tool_progress',
      callId: 'call_1',
      progress: 10,
    });

    // run 尚未 resolve ⇒ 上一步拿到的进度确实是"执行期间"到达的
    const next = gen.next();
    release('ok');
    const last = await next;
    expect(last.done).toBe(true);
    expect(last.value).toBe('ok');
  });

  it('工具结束后晚到的进度被丢弃（不再补发 10%）', async () => {
    const probe = makeProbe();
    const queue = createToolProgressQueue();
    let release!: (value: string) => void;
    const run = new Promise<string>((resolve) => {
      release = resolve;
    });
    const gen = probe._pumpProgress(run, queue);
    const pending = gen.next();

    release('done');
    queue.push('call_1', 99); // 结束后才到达的进度
    const result = await pending;

    expect(result.done).toBe(true);
    expect(result.value).toBe('done');
  });
});

describe('tool_progress → status chunk：结构化标记', () => {
  it('携带 statusType=tool_progress 与 toolCallId', () => {
    const chunks = reactEventsToChunks(
      { type: 'tool_progress', callId: 'call_progress_1', progress: 42 },
      's-progress'
    );
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({
      type: 'status',
      content: '工具执行中 42%',
      statusType: 'tool_progress',
      toolCallId: 'call_progress_1',
    });
  });
});

describe('工具执行期心跳（2026-12-12 真机 session_mxj8qy66e02e6b018f）', () => {
  it('正文含运行中的工具名与已耗时，statusType 取内部过渡值（不新增 UI 噪音）', () => {
    expect(
      buildToolRunHeartbeatStatus({
        running: ['grep', 'file_read'],
        elapsedMs: 93_500,
      })
    ).toEqual({
      content: '⏳ 正在执行 grep、file_read…（已 94 秒）',
      statusType: 'tool_running',
    });
  });

  it('工具名缺失时给出兜底标签（不产出空正文）', () => {
    expect(
      buildToolRunHeartbeatStatus({ running: [], elapsedMs: 15_000 }).content
    ).toBe('⏳ 正在执行 工具…（已 15 秒）');
  });
});
