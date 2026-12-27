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
  events: Array<{ name: string; attrs?: Record<string, unknown> }>;
  ended: boolean;
}

function createFakeTracing(): { tracing: IOTelTracing; spans: FakeSpan[] } {
  const spans: FakeSpan[] = [];
  const makeSpan = (name: string): Span => {
    const record: FakeSpan = { name, events: [], ended: false };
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
      record: undefined as unknown,
    };
    spans.push(record);
    return span as unknown as Span;
  };
  const tracing: IOTelTracing = {
    getActiveSpan: () => undefined,
    recordError: () => {},
    isSpanCovered: () => false,
    markSpanCovered: () => {},
    startSpan: (name) => makeSpan(name),
    endSpan: (span) => {
      (span as unknown as { end?: () => void }).end?.();
    },
    startSpanSafe: (name) => makeSpan(name),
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
    initEventBusOTelBridge();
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
});
