/**
 * Issue #1681：schemaValidator number 类型拒绝非有限值。
 */
import { describe, expect, it } from 'bun:test';
import {
  validateEntitySchema,
  validateRecordSchema,
} from '@openliri/knowledge/schema/schemaValidator';

describe('schemaValidator number 有限校验', () => {
  it('NaN/Infinity 被类型校验拒绝；正常值不回归', () => {
    const entityMap = new Map([
      [
        'person',
        {
          kind: 'person',
          displayName: '人物',
          description: '',
          fields: {
            score: {
              type: 'number' as const,
              required: true,
              description: '',
            },
          },
        },
      ],
    ]);
    const bad = validateEntitySchema(
      'person',
      { score: Number.NaN },
      entityMap as never
    );
    expect(bad.valid).toBe(false);
    expect(bad.errors.some((e) => e.includes('score'))).toBe(true);
    expect(
      validateEntitySchema('person', { score: Infinity }, entityMap as never)
        .valid
    ).toBe(false);
    expect(
      validateEntitySchema('person', { score: 1 }, entityMap as never).valid
    ).toBe(true);

    const recordSchema = {
      type: 'contract',
      displayName: '合同',
      description: '',
      primaryKey: 'id',
      fields: {
        id: { type: 'string' as const, required: true },
        score: { type: 'number' as const, required: true },
      },
    };
    expect(
      validateRecordSchema(recordSchema as never, {
        id: 'r1',
        score: Number.NaN,
      }).valid
    ).toBe(false);
    expect(
      validateRecordSchema(recordSchema as never, { id: 'r1', score: 1 }).valid
    ).toBe(true);
  });
});
