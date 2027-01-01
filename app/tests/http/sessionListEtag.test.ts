import { describe, expect, test } from 'bun:test';
import {
  buildSessionListEtag,
  isSessionListNotModified,
} from '../../src/infrastructure/http/handlers/sessionPagination';

describe('lite 会话列表 ETag/revision', () => {
  test('同内容稳定、变更内容失效；If-None-Match 命中 304 条件', () => {
    const bodyA = JSON.stringify([{ id: 'a', updatedAt: 1 }]);
    const bodyB = JSON.stringify([{ id: 'a', updatedAt: 2 }]);
    const etagA = buildSessionListEtag(bodyA);
    expect(etagA).toBe(buildSessionListEtag(bodyA));
    expect(etagA).not.toBe(buildSessionListEtag(bodyB));
    expect(isSessionListNotModified(etagA, etagA)).toBe(true);
    expect(isSessionListNotModified(`W/${etagA}`, etagA)).toBe(true);
    expect(isSessionListNotModified(`"other", ${etagA}`, etagA)).toBe(true);
    expect(isSessionListNotModified(etagA, buildSessionListEtag(bodyB))).toBe(
      false
    );
    expect(isSessionListNotModified(undefined, etagA)).toBe(false);
  });
});
