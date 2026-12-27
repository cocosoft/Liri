/**
 * Phase 0.5：项目更新 expectedUpdatedAt 乐观并发冲突纯函数。
 */
import { describe, expect, it } from 'bun:test';
import { hasProjectUpdatedAtConflict } from '../../src/infrastructure/http/handlers/project-handlers';

describe('hasProjectUpdatedAtConflict', () => {
  it('携带 expectedUpdatedAt 且与当前不一致 ⇒ 冲突', () => {
    expect(
      hasProjectUpdatedAtConflict(
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:01.000Z'
      )
    ).toBe(true);
  });

  it('一致/未携带/当前缺失 ⇒ 不冲突', () => {
    const now = '2026-01-01T00:00:00.000Z';
    expect(hasProjectUpdatedAtConflict(now, now)).toBe(false);
    expect(hasProjectUpdatedAtConflict(now, undefined)).toBe(false);
    expect(hasProjectUpdatedAtConflict(undefined, now)).toBe(false);
  });
});
