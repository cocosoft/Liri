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

  it('非法 token 值（负值/NaN/Infinity）被钳制，不污染预算统计', () => {
    const tracker = createTokenTracker(100);
    try {
      tracker.recordUsage('tt-invalid', -50, -10, -5);
      expect(tracker.getUsage('tt-invalid')).toEqual({
        total: 0,
        input: 0,
        output: 0,
        budgetRemaining: 100,
      });

      tracker.recordUsage('tt-invalid', Number.NaN, Infinity, -5);
      expect(tracker.getUsage('tt-invalid')).toEqual({
        total: 0,
        input: 0,
        output: 0,
        budgetRemaining: 100,
      });
      expect(tracker.isOverBudget('tt-invalid')).toBe(false);
    } finally {
      tracker.stopTracking();
      tracker.resetSession('tt-invalid');
    }

    const costTracker = createTokenTracker(100);
    try {
      costTracker.subscribeToCostEvents();
      globalEventBus.publish(SystemEvents.COST_RECORDED, {
        model: 'm',
        inputTokens: -10,
        outputTokens: 5,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        costUSD: 0,
        timestamp: Date.now(),
        sessionId: 'tt-invalid-cost',
      });
      expect(costTracker.getUsage('tt-invalid-cost')).toEqual({
        total: 5,
        input: 0,
        output: 5,
        budgetRemaining: 95,
      });
    } finally {
      costTracker.stopTracking();
      costTracker.resetSession('tt-invalid-cost');
    }
  });

  it('非法预算配置回退默认预算，预算控制仍生效', () => {
    for (const budget of [Number.NaN, -1, Infinity]) {
      const tracker = createTokenTracker(budget);
      try {
        tracker.recordUsage('tt-budget', 1);
        expect(tracker.getUsage('tt-budget').budgetRemaining).toBe(99_999);
        expect(tracker.isOverBudget('tt-budget')).toBe(false);
      } finally {
        tracker.resetSession('tt-budget');
      }
    }

    const bounded = createTokenTracker(10);
    try {
      bounded.recordUsage('tt-budget-bounded', 10);
      expect(bounded.isOverBudget('tt-budget-bounded')).toBe(true);
    } finally {
      bounded.resetSession('tt-budget-bounded');
    }
  });
});
