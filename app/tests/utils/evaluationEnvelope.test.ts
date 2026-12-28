import { describe, expect, it } from 'bun:test';
import {
  extractFirstJsonObject,
  parseEvaluationEnvelope,
} from '../../../shared/utils/evaluationEnvelope';

describe('评价输出结构化信封解析（统一 evaluator seam）', () => {
  it('纯 JSON / 代码围栏 / 前后说明均可解析', () => {
    expect(parseEvaluationEnvelope('{"verdict":"APPROVE"}')).toEqual({
      ok: true,
      value: { verdict: 'APPROVE' },
    });
    expect(
      parseEvaluationEnvelope(
        '结论如下：\n```json\n{"achieved":"yes","reason":"ok"}\n```\n完'
      )
    ).toEqual({
      ok: true,
      value: { achieved: 'yes', reason: 'ok' },
    });
    expect(
      parseEvaluationEnvelope('说明 {"verdict":"REJECT","confidence":0.2} 结束')
    ).toEqual({
      ok: true,
      value: { verdict: 'REJECT', confidence: 0.2 },
    });
  });

  it('无 JSON / 坏 JSON / 非对象有稳定 reason', () => {
    expect(parseEvaluationEnvelope('全部完成！')).toEqual({
      ok: false,
      reason: 'no-json',
    });
    expect(parseEvaluationEnvelope('{"achieved":}')).toEqual({
      ok: false,
      reason: 'invalid-json',
    });
    expect(parseEvaluationEnvelope('[1,2]')).toEqual({
      ok: false,
      reason: 'no-json',
    });
    expect(parseEvaluationEnvelope('```json\n[1,2]\n```')).toEqual({
      ok: false,
      reason: 'not-object',
    });
  });

  it('extractFirstJsonObject 容忍字符串内的花括号与转义引号', () => {
    expect(extractFirstJsonObject('prefix {"a":"}{","b":1} suffix')).toBe(
      '{"a":"}{","b":1}'
    );
  });
});
