/**
 * Issue #1688：schemaValidator 必填空白字符串判缺失。
 */
import { describe, expect, it } from 'bun:test';
import {
  validateEntitySchema,
  validateRecordSchema,
} from '@openliri/knowledge/schema/schemaValidator';

describe('schemaValidator 必填空白字符串', () => {
  it('空白必填字符串判缺失；正常校验不回归', () => {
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
    const bad = validateRecordSchema(recordSchema as never, {
      id: '  ',
      name: '   ',
    });
    expect(bad.valid).toBe(false);
    expect(bad.errors.some((e) => e.includes('contract.id'))).toBe(true);
    expect(bad.errors.some((e) => e.includes('contract.name'))).toBe(true);

    const entityMap = new Map([
      [
        'person',
        {
          kind: 'person',
          displayName: '人物',
          description: '',
          fields: {
            name: {
              type: 'string' as const,
              required: true,
              description: '',
            },
          },
        },
      ],
    ]);
    const badEntity = validateEntitySchema(
      'person',
      { name: '   ' },
      entityMap as never
    );
    expect(badEntity.valid).toBe(false);
    expect(badEntity.errors.some((e) => e.includes('person.name'))).toBe(true);

    expect(
      validateRecordSchema(recordSchema as never, { id: 'r1', name: 'N' }).valid
    ).toBe(true);
    expect(
      validateEntitySchema('person', { name: 'Alice' }, entityMap as never)
        .valid
    ).toBe(true);
  });
});
