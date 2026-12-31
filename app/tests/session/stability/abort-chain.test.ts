/**
 * 会话稳定性硬门槛（#2745）：中止后下一条消息不得等满 30s 才抛底层 SimpleMutex，
 * 且消费方关闭流时必须等待内层收尾（finally/锁释放）有界完成。
 */
import { describe, expect, it } from 'bun:test';
import { SimpleMutex } from '@openliri/kernel';
import { ChatOrchestrator } from '../../../src/chat/orchestrator/ChatOrchestrator.js';
import {
  createTestHost,
  createTestSession,
  sleep,
} from '../../chat/orchestrator/helpers.js';
import type { Message } from '@modules/session/types/message.js';
import type { LiriEvent } from '@modules/session/types/events.js';

function prepareResult(
  sessionId: string,
  mutex: unknown,
  abortController: AbortController = new AbortController()
) {
  return {
    content: 'hi',
    session: createTestSession({ id: sessionId }),
    streamAbortController: abortController,
    streamingCheckpoint: {
      onToolCompleted: async () => {},
      restore: async () => null,
      restoreStepIndex: () => {},
    },
    mutex,
    userMessage: { id: 'u1', content: 'hi' } as Message,
    streamSpan: {
      addEvent: () => {},
      end: () => {},
      recordException: () => {},
      setAttribute: () => {},
      setStatus: () => {},
    },
  };
}

describe('#2745 中止链与互斥锁有界等待', () => {
  it('消费方 return 时等待内层流收尾，锁已释放后才返回', async () => {
    const sessionId = 'stability-close';
    const session = createTestSession({ id: sessionId });
    const mutex = new SimpleMutex();
    const events: LiriEvent[] = [];
    let releaseCount = 0;
    const originalRelease = mutex.release.bind(mutex);
    mutex.release = () => {
      releaseCount++;
      originalRelease();
    };
    let releaseDelayed = false;

    const host = createTestHost({
      session,
      llmChunks: [{ content: 'hello' }],
      appendStreamEvent: async (_sid, event) => {
        events.push(event);
        if (event.type === 'request/end') {
          releaseDelayed = true;
          await sleep(120);
        }
        return { ok: true, tailSeq: events.length };
      },
      _prepareStreamSession: async () =>
        prepareResult(sessionId, mutex) as never,
    });
    const orch = new ChatOrchestrator({ host });

    const gen = orch.streamMessage('hi', { sessionId });
    for (let i = 0; i < 100; i++) {
      if (events.some((e) => e.type === 'turn/start')) break;
      const step = await gen.next();
      if (step.done) break;
    }
    expect(events.some((e) => e.type === 'turn/start')).toBe(true);
    expect(mutex.isLocked()).toBe(true);

    await gen.return(undefined as never);

    // 修复前 finally 是 fire-and-forget：这里立刻返回，内层 finalize 仍在延迟中 ⇒ 断言失败
    expect(releaseCount).toBe(1);
    expect(mutex.isLocked()).toBe(false);
    expect(releaseDelayed).toBe(true);
  });

  it('互斥锁被占用时快速给出可读提示，不等到底层 acquire 超时', async () => {
    const sessionId = 'stability-busy';
    const order: string[] = [];
    let acquireCalled = false;
    const mutex = {
      isLocked: () => true,
      getHeldDurationMs: () => 5000,
      acquire: () => {
        acquireCalled = true;
        order.push('acquire-called');
        return new Promise<void>((_, reject) => {
          setTimeout(
            () =>
              reject(new Error('SimpleMutex: acquire timeout after 30000ms')),
            1000
          );
        });
      },
      release: () => {},
    };
    const session = createTestSession({ id: sessionId });
    const controller = new AbortController();
    const host = createTestHost({
      session,
      llmChunks: [{ content: 'hello' }],
      _prepareStreamSession: async () =>
        prepareResult(sessionId, mutex, controller) as never,
    });
    host.sessionAbortControllers.set(sessionId, controller);

    const { runStreamMessage } =
      await import('../../../src/chat/orchestrator/streamMessageFlow.js');
    const { getMetricsService } = await import('@openliri/infra/monitoring');
    const mutexWaitCountBefore =
      getMetricsService().getMetric('session_mutex_wait_ms')?.get()?.count ?? 0;
    const startedAt = Date.now();
    let caught: unknown;
    try {
      for await (const _chunk of runStreamMessage(host, 'hi', { sessionId })) {
        void _chunk;
      }
    } catch (err) {
      caught = err;
    }
    const elapsed = Date.now() - startedAt;

    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain('上一条回复仍在生成中');
    expect(message).not.toContain('SimpleMutex');
    expect(elapsed).toBeLessThan(1500);
    expect(acquireCalled).toBe(false);
    expect(
      getMetricsService().getMetric('session_mutex_wait_ms')?.get()?.count ?? 0
    ).toBe(mutexWaitCountBefore + 1);
    // #2745：互斥锁获取失败也必须清理本次 controller，不能留下幽灵 streaming=true
    expect(host.sessionAbortControllers.has(sessionId)).toBe(false);
  });
});
