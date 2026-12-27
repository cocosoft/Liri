/**
 * Issue #1697：schemaValidator.checkType date 分支严格校验。
 */
import { describe, expect, it } from 'bun:test';
import { checkType } from '@openliri/knowledge/schema/schemaValidator';

describe('schemaValidator date 类型守卫', () => {
  it('拒绝 number/数组/Invalid Date；正常日期不回归', () => {
    expect(checkType(0, 'date')).toBe(false);
    expect(checkType(1, 'date')).toBe(false);
    expect(checkType([2020] as never, 'date')).toBe(false);
    expect(checkType(new Date('bad'), 'date')).toBe(false);

    expect(checkType('2026-01-01', 'date')).toBe(true);
    expect(checkType(new Date(), 'date')).toBe(true);
  });
});
