/**
 * parseEvaluationEnvelope 多候选扫描回归（issue #2447 / #2366）。
 */
import { describe, expect, it } from 'bun:test';
import { parseEvaluationEnvelope } from '../../../shared/utils/evaluationEnvelope';

describe('parseEvaluationEnvelope 多候选（issue #2447 / #2366）', () => {
  it('跳过非法/数组/基本类型候选，继续寻找后续合法对象', () => {
    expect(
      parseEvaluationEnvelope(
        '说明 {not json}，结论 {"verdict":"APPROVE","confidence":0.9}'
      )
    ).toEqual({
      ok: true,
      value: { verdict: 'APPROVE', confidence: 0.9 },
    });

    expect(
      parseEvaluationEnvelope(
        '```\n[1, 2]\n```\n{"verdict":"APPROVE","confidence":0.9,"feedback":"ok"}'
      )
    ).toEqual({
      ok: true,
      value: { verdict: 'APPROVE', confidence: 0.9, feedback: 'ok' },
    });

    expect(parseEvaluationEnvelope('123 {"verdict":"REJECT"}')).toEqual({
      ok: true,
      value: { verdict: 'REJECT' },
    });
  });

  it('无有效对象时返回稳定失败原因', () => {
    expect(parseEvaluationEnvelope('')).toEqual({
      ok: false,
      reason: 'no-json',
    });
    expect(parseEvaluationEnvelope('```json\n[1,2]\n```')).toEqual({
      ok: false,
      reason: 'not-object',
    });
    expect(parseEvaluationEnvelope('{"bad":} {"still":}')).toEqual({
      ok: false,
      reason: 'invalid-json',
    });
  });
});
