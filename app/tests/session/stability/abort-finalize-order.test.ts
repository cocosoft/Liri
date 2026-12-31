/**
 * 会话稳定性硬门槛（#2750）：流式收尾必须先用事件收口，再释放会话锁/治理名额。
 *
 * 反证：修复前 `releaseStreamOwnership` 位于 `request/end` / `turn/end` 落盘之前，
 * 下一轮可以在旧轮终态事件落盘前抢到锁并写 `turn/start`，导致事件顺序错乱。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { getResourceGovernor } from '@modules/resourceGovernor';
import { finalizeStreamFlow } from '../../../src/chat/orchestrator/streamMessageFinalize.js';
import { __resetTurnEndRegistry } from '../../../src/chat/turnEndRegistry.js';

const gov = getResourceGovernor() as unknown as {
  release: (sessionId: string) => void;
};
const originalRelease = gov.release;
let released: string[] = [];

beforeEach(() => {
  __resetTurnEndRegistry();
  released = [];
  gov.release = (sessionId: string) => {
    released.push(sessionId);
  };
});

afterEach(() => {
  gov.release = originalRelease;
});

function makeParams(overrides: {
  emitEvent: (
    event: { type: string },
    onFailure?: unknown
  ) => Promise<{
    ok: boolean;
    tailSeq: number;
  }>;
  order: string[];
  releaseCalls: number[];
}) {
  const session = {
    id: 'stability-finalize',
    messages: [],
    metadata: {},
    state: {},
  };
  const streamAbortController = new AbortController();
  const controllers = new Map<string, AbortController>([
    [session.id, streamAbortController],
  ]);
  const host = {
    toolRoundCount: 0,
    sessionAbortControllers: controllers,
    appendStreamEvent: async (_sid: string, event: { type: string }) => {
      overrides.order.push(`append:${event.type}`);
      return { ok: true, tailSeq: 1 };
    },
  };
  const mutex = {
    release: () => {
      overrides.order.push('release:mutex');
      overrides.releaseCalls.push(1);
    },
  };
  const interactionTracing = {
    endInteractionSpan: () => {
      overrides.order.push('end:interaction');
    },
  };
  const plainTextCheckpoint = {
    save: async () => null,
  };
  const streamSpan = {
    end: () => {
      overrides.order.push('end:span');
    },
    spanContext: () => ({ spanId: 'stability-finalize-span' }),
  };
  return {
    host,
    session,
    mutex,
    ownership: {
      mutexHeld: true,
      governorAdmitted: true,
      attempt: {
        open: true,
        settled: false,
        threw: false,
        requestId: 11,
        turn: 3,
      },
    },
    turnTrace: { started: true, turnNo: 3, ended: false },
    emitEvent: overrides.emitEvent,
    streamSpan,
    streamAbortController,
    plainTextCheckpoint,
    interactionTracing,
  } as never;
}

describe('#2750 finalizeStreamFlow 收尾顺序', () => {
  it('request/end → turn/end 落盘完成后才释放 mutex/governor（唯一一次）', async () => {
    const order: string[] = [];
    const releaseCalls: number[] = [];
    let resolveEmit!: () => void;
    let markEmitStarted!: () => void;
    const emitStarted = new Promise<void>((resolve) => {
      markEmitStarted = resolve;
    });
    const deferredEmit = new Promise<void>((resolve) => {
      resolveEmit = resolve;
    });

    const params = makeParams({
      order,
      releaseCalls,
      emitEvent: async (event) => {
        order.push(`emit:${event.type}`);
        markEmitStarted();
        await deferredEmit;
        return { ok: true, tailSeq: 2 };
      },
    });

    let finalized = false;
    const promise = finalizeStreamFlow(params).then(() => {
      finalized = true;
    });

    await emitStarted;
    expect(finalized).toBe(false);
    expect(order).toContain('append:request/end');
    expect(order).toContain('emit:turn/end');
    expect(order.some((x) => x.startsWith('release:'))).toBe(false);
    expect(releaseCalls).toEqual([]);

    resolveEmit();
    await promise;

    expect(releaseCalls).toHaveLength(1);
    expect(released).toEqual(['stability-finalize']);
    const requestEndIndex = order.indexOf('append:request/end');
    const turnEndIndex = order.indexOf('emit:turn/end');
    const releaseIndex = order.indexOf('release:mutex');
    expect(requestEndIndex).toBeGreaterThanOrEqual(0);
    expect(turnEndIndex).toBeGreaterThan(requestEndIndex);
    expect(releaseIndex).toBeGreaterThan(turnEndIndex);
  });

  it('turn/end 写入抛错仍释放锁与治理名额', async () => {
    const order: string[] = [];
    const releaseCalls: number[] = [];
    const params = makeParams({
      order,
      releaseCalls,
      emitEvent: async () => {
        order.push('emit:turn/end');
        throw new Error('append failed');
      },
    });

    await finalizeStreamFlow(params);

    expect(releaseCalls).toHaveLength(1);
    expect(released).toEqual(['stability-finalize']);
    expect(order.indexOf('release:mutex')).toBeGreaterThan(
      order.indexOf('emit:turn/end')
    );
  });

  it('未开始 turn 的早退路径也释放锁', async () => {
    const order: string[] = [];
    const releaseCalls: number[] = [];
    const params = makeParams({
      order,
      releaseCalls,
      emitEvent: async () => ({ ok: true, tailSeq: 1 }),
    }) as {
      turnTrace: { started: boolean };
      ownership: { attempt: { open: boolean } };
    };
    params.turnTrace.started = false;
    params.ownership.attempt.open = false;

    await finalizeStreamFlow(params as never);

    expect(releaseCalls).toHaveLength(1);
    expect(released).toEqual(['stability-finalize']);
  });

  it('收尾事件落盘期间保持 controller 注册，释放锁后才清理（isSessionStreaming 与锁同源）', async () => {
    const order: string[] = [];
    const releaseCalls: number[] = [];
    let resolveEmit!: () => void;
    let markEmitStarted!: () => void;
    const emitStarted = new Promise<void>((resolve) => {
      markEmitStarted = resolve;
    });
    const deferredEmit = new Promise<void>((resolve) => {
      resolveEmit = resolve;
    });
    const params = makeParams({
      order,
      releaseCalls,
      emitEvent: async (event) => {
        order.push(`emit:${event.type}`);
        markEmitStarted();
        await deferredEmit;
        return { ok: true, tailSeq: 2 };
      },
    }) as unknown as {
      host: { sessionAbortControllers: Map<string, AbortController> };
      session: { id: string };
      streamAbortController: AbortController;
    };
    const promise = finalizeStreamFlow(params as never);
    await emitStarted;
    expect(params.host.sessionAbortControllers.get(params.session.id)).toBe(
      params.streamAbortController
    );
    expect(params.host.sessionAbortControllers.has(params.session.id)).toBe(
      true
    );
    expect(order.some((x) => x.startsWith('release:'))).toBe(false);

    resolveEmit();
    await promise;
    expect(params.host.sessionAbortControllers.has(params.session.id)).toBe(
      false
    );
  });
});
