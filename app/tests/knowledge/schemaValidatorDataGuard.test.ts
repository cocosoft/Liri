/**
 * Issue #1441：schemaValidator 对非对象 data 返回校验错误而非抛 TypeError。
 */
import { describe, expect, it } from 'bun:test';
import {
  validateEntitySchema,
  validateRecordSchema,
} from '@openliri/knowledge/schema/schemaValidator';

describe('schemaValidator data 守卫', () => {
  it('null/数组数据不抛错并报告必填缺失；正常校验不回归', () => {
    const recordSchema = {
      type: 'contract',
      displayName: '合同',
      description: '',
      primaryKey: 'id',
      fields: {
        id: { type: 'string' as const, required: true },
        name: { type: 'string' as const, required: true },
      },
    };
    const r = validateRecordSchema(recordSchema, null as never);
    expect(r.valid).toBe(false);
    expect(r.errors.some((e) => e.includes('contract.id'))).toBe(true);
    expect(r.errors.some((e) => e.includes('contract.name'))).toBe(true);

    const rArr = validateRecordSchema(recordSchema, [] as never);
    expect(rArr.valid).toBe(false);
    expect(
      validateRecordSchema(recordSchema, { id: 'c1', name: 'N' }).valid
    ).toBe(true);

    const entityMap = new Map([
      [
        'person',
        {
          kind: 'person',
          displayName: '人物',
          description: '',
          fields: {
            name: { type: 'string' as const, required: true },
          },
        },
      ],
    ]);
    const e = validateEntitySchema('person', null as never, entityMap);
    expect(e.valid).toBe(false);
    expect(e.errors.some((x) => x.includes('person.name'))).toBe(true);
    expect(
      validateEntitySchema('person', { name: 'Alice' }, entityMap).valid
    ).toBe(true);
    const unknown = validateEntitySchema('unknown', {}, entityMap);
    expect(unknown.valid).toBe(false);
    expect(unknown.errors.some((x) => x.includes('未知'))).toBe(true);
  });
});
