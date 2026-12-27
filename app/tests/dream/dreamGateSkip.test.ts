/**
 * GitHub #91：AutoDream 被门槛跳过不得被记成“尝试过并失败”。
 *
 * 回归点：旧实现分析阶段前先置 `autoDreamAttempted = true` ⇒
 * `skippedByGate` 恒 false、周期仍记 completed、补发 DREAM_FAILED。
 */
import { describe, expect, it } from 'bun:test';

import { resolveDreamCompletion } from '@modules/dream/UnifiedDreamCycle';

describe('resolveDreamCompletion', () => {
  it('analyze 返回 false（门槛跳过）⇒ skipped + DREAM_SKIPPED', () => {
    const result = resolveDreamCompletion({
      status: 'completed',
      autoDreamRan: false,
      autoDreamAttempted: false,
    });

    expect(result.status).toBe('skipped');
    expect(result.skippedByGate).toBe(true);
    expect(result.autoDreamEvent).toBe('skipped');
    expect(result.autoDreamEvent).not.toBe('failed');
  });

  it('analyze 抛错（尝试过但没跑成）⇒ 保持 partial + DREAM_FAILED', () => {
    const result = resolveDreamCompletion({
      status: 'partial',
      autoDreamRan: false,
      autoDreamAttempted: true,
    });

    expect(result.status).toBe('partial');
    expect(result.skippedByGate).toBe(false);
    expect(result.autoDreamEvent).toBe('failed');
  });

  it('AutoDream 真正执行过 ⇒ 周期不补发事件', () => {
    const result = resolveDreamCompletion({
      status: 'completed',
      autoDreamRan: true,
      autoDreamAttempted: true,
    });

    expect(result.status).toBe('completed');
    expect(result.skippedByGate).toBe(false);
    expect(result.autoDreamEvent).toBeNull();
  });

  it('门槛跳过但周期因其他阶段失败 ⇒ 不记成 completed', () => {
    const result = resolveDreamCompletion({
      status: 'partial',
      autoDreamRan: false,
      autoDreamAttempted: false,
    });

    expect(result.status).toBe('partial');
    expect(result.skippedByGate).toBe(true);
    expect(result.autoDreamEvent).toBe('failed');
  });
});
