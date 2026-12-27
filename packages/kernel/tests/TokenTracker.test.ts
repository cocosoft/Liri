import { describe, expect, it } from 'bun:test';

import {
  globalEventBus,
  SystemEvents,
  type CostRecordedEvent,
} from '../src/core/events/EventBus';
import { createTokenTracker } from '../src/core/events/TokenTracker';

describe('TokenTracker 追踪生命周期', () => {
  it('stopTracking 后 startTracking 恢复 COST_RECORDED 订阅并继续累计', () => {
    const tracker = createTokenTracker();
    const base: CostRecordedEvent = {
      model: 'm',
      inputTokens: 10,
      outputTokens: 5,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      costUSD: 0,
      timestamp: Date.now(),
      sessionId: 'tt-resume',
    };

    try {
      tracker.startTracking();
      tracker.subscribeToCostEvents();
      globalEventBus.publish(SystemEvents.COST_RECORDED, base);
      expect(tracker.getUsage('tt-resume').total).toBe(15);

      tracker.stopTracking();
      tracker.startTracking();
      globalEventBus.publish(SystemEvents.COST_RECORDED, {
        ...base,
        inputTokens: 20,
        outputTokens: 5,
      });
      expect(tracker.getUsage('tt-resume').total).toBe(40);
    } finally {
      tracker.stopTracking();
      tracker.resetSession('tt-resume');
    }
  });
});
