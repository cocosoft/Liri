import { describe, expect, it } from 'bun:test';
import type { Span } from '@opentelemetry/api';

import { DIContainer } from '../src/core/di/DIContainer';
import { globalEventBus } from '../src/core/events/EventBus';
import {
  initEventBusOTelBridge,
  resetOTelBridge,
} from '../src/core/events/EventBusOTelBridge';
import { OrchestrationEventType as E } from '../src/core/orchestrationEvents';
import {
  registerOTelSpi,
  type IOTelTracing,
} from '../src/core/spi/OTelService';

interface FakeSpan {
  name: string;
  attributes?: Record<string, string | number | boolean>;
  events: Array<{ name: string; attrs?: Record<string, unknown> }>;
  ended: boolean;
}

let bridgeInitialized = false;
function ensureBridge(): void {
  if (!bridgeInitialized) {
    initEventBusOTelBridge();
    bridgeInitialized = true;
  }
}

function createFakeTracing(): { tracing: IOTelTracing; spans: FakeSpan[] } {
  const spans: FakeSpan[] = [];
  const makeSpan = (
    name: string,
    attributes?: Record<string, string | number | boolean>
  ): Span => {
    const record: FakeSpan = {
      name,
      attributes: attributes ? { ...attributes } : undefined,
      events: [],
      ended: false,
    };
    const span = {
      addEvent(eventName: string, attrs?: Record<string, unknown>) {
        record.events.push({ name: eventName, attrs });
      },
      setStatus() {
        /* noop */
      },
      end() {
        record.ended = true;
      },
    };
    spans.push(record);
    return span as unknown as Span;
  };
  const tracing: IOTelTracing = {
    getActiveSpan: () => undefined,
    recordError: () => {},
    isSpanCovered: () => false,
    markSpanCovered: () => {},
    startSpan: (name, attrs) => makeSpan(name, attrs),
    endSpan: (span) => {
      (span as unknown as { end?: () => void }).end?.();
    },
    startSpanSafe: (name, attrs) => makeSpan(name, attrs),
    endSpanSafe: (span) => {
      (span as unknown as { end?: () => void })?.end?.();
    },
  };
  return { tracing, spans };
}

describe('EventBusOTelBridge progress 父 span 归属', () => {
  it('task progress 挂在 dag.task，swarm agent status 挂在 swarm.dispatch', async () => {
    const { tracing, spans } = createFakeTracing();
    await registerOTelSpi(new DIContainer(), {
      getTracing: () => tracing,
    });
    ensureBridge();
    resetOTelBridge();
    spans.length = 0;

    globalEventBus.publish(E.ORCH_START, { workItemId: 'w1' });
    globalEventBus.publish(E.ORCH_TASK_START, { taskId: 't1' });
    globalEventBus.publish(E.ORCH_TASK_PROGRESS, {
      taskId: 't1',
      progress: 50,
    });

    const root = spans.find((s) => s.name === 'dag.execute');
    const task = spans.find((s) => s.name === 'dag.task');
    expect(root).toBeDefined();
    expect(task).toBeDefined();
    expect(task!.events.map((e) => e.name)).toEqual([E.ORCH_TASK_PROGRESS]);
    expect(root!.events.map((e) => e.name)).toEqual([]);

    globalEventBus.publish(E.ORCH_TASK_END, { taskId: 't1' });
    globalEventBus.publish(E.ORCH_END, { workItemId: 'w1' });

    globalEventBus.publish(E.SWARM_DISPATCH, { swarmSessionId: 's1' });
    globalEventBus.publish(E.SWARM_AGENT_STATUS, { agentId: 'a1' });

    const swarm = spans.find((s) => s.name === 'swarm.dispatch');
    expect(swarm).toBeDefined();
    expect(swarm!.events.map((e) => e.name)).toEqual([E.SWARM_AGENT_STATUS]);

    globalEventBus.publish(E.SWARM_COMPLETE, { swarmSessionId: 's1' });
    resetOTelBridge();
  });

  it('并发同名 start 事件按关联键独立建 span 与结束，不互相覆盖', async () => {
    const { tracing, spans } = createFakeTracing();
    await registerOTelSpi(new DIContainer(), {
      getTracing: () => tracing,
    });
    ensureBridge();
    resetOTelBridge();
    spans.length = 0;

    globalEventBus.publish(E.ORCH_START, { workItemId: 'w1' });
    globalEventBus.publish(E.ORCH_START, { workItemId: 'w2' });
    globalEventBus.publish(E.ORCH_TASK_START, { taskId: 't1' });
    globalEventBus.publish(E.ORCH_TASK_START, { taskId: 't2' });
    globalEventBus.publish(E.ORCH_TASK_PROGRESS, {
      taskId: 't1',
      progress: 10,
    });

    const roots = spans.filter((s) => s.name === 'dag.execute');
    const tasks = spans.filter((s) => s.name === 'dag.task');
    expect(roots).toHaveLength(2);
    expect(tasks).toHaveLength(2);
    const rootW1 = roots.find((s) => s.attributes?.workItemId === 'w1');
    const rootW2 = roots.find((s) => s.attributes?.workItemId === 'w2');
    const taskT1 = tasks.find((s) => s.attributes?.taskId === 't1');
    const taskT2 = tasks.find((s) => s.attributes?.taskId === 't2');
    expect(rootW1).toBeDefined();
    expect(rootW2).toBeDefined();
    expect(taskT1).toBeDefined();
    expect(taskT2).toBeDefined();
    expect(taskT1!.events.map((e) => e.name)).toEqual([E.ORCH_TASK_PROGRESS]);
    expect(taskT2!.events).toEqual([]);

    globalEventBus.publish(E.ORCH_TASK_END, { taskId: 't1' });
    expect(taskT1!.ended).toBe(true);
    expect(taskT2!.ended).toBe(false);
    globalEventBus.publish(E.ORCH_TASK_END, { taskId: 't2' });
    expect(taskT2!.ended).toBe(true);

    globalEventBus.publish(E.ORCH_END, { workItemId: 'w1' });
    expect(rootW1!.ended).toBe(true);
    expect(rootW2!.ended).toBe(false);
    globalEventBus.publish(E.ORCH_END, { workItemId: 'w2' });
    expect(rootW2!.ended).toBe(true);
    resetOTelBridge();
  });

  it('重复调用 initEventBusOTelBridge 不重复注册监听（幂等）', async () => {
    const { tracing, spans } = createFakeTracing();
    await registerOTelSpi(new DIContainer(), {
      getTracing: () => tracing,
    });
    initEventBusOTelBridge();
    initEventBusOTelBridge();
    resetOTelBridge();
    spans.length = 0;

    globalEventBus.publish(E.ORCH_START, { workItemId: 'dup' });
    globalEventBus.publish(E.ORCH_END, { workItemId: 'dup' });

    const roots = spans.filter((s) => s.name === 'dag.execute');
    expect(roots).toHaveLength(1);
    expect(roots[0]!.ended).toBe(true);
    resetOTelBridge();
  });
});
