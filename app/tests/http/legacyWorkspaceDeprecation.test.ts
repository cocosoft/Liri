/**
 * Phase 0.6：旧 /v1/workspaces/* 路由标记废弃（迁移期兼容，后继 /v1/projects）。
 */
import { describe, expect, it } from 'bun:test';
import { markLegacyWorkspacesDeprecation } from '../../src/infrastructure/http/handlers/routes/legacyWorkspaceDeprecation';

function fakeRes() {
  const headers = new Map<string, string>();
  return {
    headers,
    setHeader: (key: string, value: string) => headers.set(key, value),
  } as never;
}

describe('markLegacyWorkspacesDeprecation', () => {
  it('旧 /v1/workspaces 路由设置 Deprecation 与后继 Link', () => {
    const res = fakeRes();
    markLegacyWorkspacesDeprecation(res, '/v1/workspaces/proj_1/items');
    const headers = (res as unknown as { headers: Map<string, string> })
      .headers;
    expect(headers.get('Deprecation')).toBe('true');
    expect(headers.get('Link')).toContain('/v1/projects');
  });

  it('新 /v1/projects 路由不设置废弃头', () => {
    const res = fakeRes();
    markLegacyWorkspacesDeprecation(res, '/v1/projects');
    const headers = (res as unknown as { headers: Map<string, string> })
      .headers;
    expect(headers.size).toBe(0);
  });
});
