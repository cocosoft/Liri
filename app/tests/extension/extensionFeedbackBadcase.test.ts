import { describe, expect, it } from 'bun:test';

import { buildFeedbackBadcaseCandidate } from '../../src/extension/ExtensionFeedbackBadcase';

describe('ExtensionFeedbackBadcase（W6）', () => {
  it('把脱敏反馈 JSON 转为 user_feedback 学习候选草稿', () => {
    const result = buildFeedbackBadcaseCandidate(
      'ef_123',
      JSON.stringify({
        note: '语音识别失败',
        eventCount: 2,
        events: [
          { type: 'user/message', payload: { content: '请总结这段音频' } },
        ],
      })
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.candidate).toMatchObject({
      id: 'extension-feedback-ef_123',
      sessionId: 'extension-feedback:ef_123',
      turnNumber: 0,
      category: 'user_feedback',
      score: 0,
      summary: '扩展反馈：语音识别失败',
      input: '请总结这段音频',
    });
    expect(result.candidate.evidence).toContain('feedbackId=ef_123');
    expect(result.candidate.evidence).toContain('eventCount=2');
  });

  it('非法反馈 ID / JSON / 非对象 JSON 返回结构化错误', () => {
    expect(buildFeedbackBadcaseCandidate('../bad', '{}').ok).toBe(false);
    expect(buildFeedbackBadcaseCandidate('ef_1', 'not-json').ok).toBe(false);
    expect(buildFeedbackBadcaseCandidate('ef_1', '[]').ok).toBe(false);
  });
});
