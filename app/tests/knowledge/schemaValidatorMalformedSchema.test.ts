/**
 * SchemaValidator 畸形 schema/null 字段定义守卫回归（issue #2497）。
 */
import { describe, expect, it } from 'bun:test';
import {
  validateEntitySchema,
  validateRecordSchema,
} from '@openliri/knowledge/schema/schemaValidator';

describe('SchemaValidator 畸形 schema（issue #2497）', () => {
  it('null schema / fields 非对象 / null 字段定义返回无效而不抛 TypeError', () => {
    const r1 = validateRecordSchema(null as never, {});
    expect(r1.valid).toBe(false);

    const r2 = validateRecordSchema(
      { type: 't', primaryKey: 'id', fields: null } as never,
      {}
    );
    expect(r2.valid).toBe(false);

    const r3 = validateRecordSchema(
      {
        type: 't',
        primaryKey: 'id',
        fields: { id: { type: 'string' }, bad: null },
      } as never,
      { id: '1' }
    );
    expect(r3.valid).toBe(false);
    expect(r3.errors.some((e) => e.includes('bad'))).toBe(true);

    const map = new Map([['t', { kind: 't', fields: { bad: null } }]]) as never;
    const r4 = validateEntitySchema('t', {}, map);
    expect(r4.valid).toBe(false);
  });
});
