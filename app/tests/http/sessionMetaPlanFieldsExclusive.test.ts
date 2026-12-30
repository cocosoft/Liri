/**
 * PATCH session meta 计划修订/拒绝字段互斥回归（issue #2367）。
 */
import { describe, expect, it } from 'bun:test';
import { parsePlanReviewFields } from '../../src/infrastructure/http/handlers/sessionMetadataHandlers';

describe('parsePlanReviewFields 互斥（issue #2367）', () => {
  it('revision feedback 与 rejection reason 同时传入返回 400 错误', () => {
    const both = parsePlanReviewFields({
      plan_revision_feedback: '补充回滚步骤',
      plan_rejection_reason: '方案不可行',
    });
    expect(both.ok).toBe(false);
    if (!both.ok) {
      expect(both.message).toContain('cannot be combined');
    }

    const onlyFeedback = parsePlanReviewFields({
      plan_revision_feedback: '补充回滚步骤',
    });
    expect(onlyFeedback.ok).toBe(true);
    const onlyRejection = parsePlanReviewFields({
      plan_rejection_reason: '方案不可行',
    });
    expect(onlyRejection.ok).toBe(true);
  });
});
