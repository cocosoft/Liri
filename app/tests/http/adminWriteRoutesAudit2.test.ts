/** 新审计 admin 写路由门禁回归：#2461 #2449 #2433 #2419 #2414 */
import { describe, expect, it } from 'bun:test';
import { requiresAdminApi } from '../../src/infrastructure/http/adminWriteRoutes';

describe('新审计管理面写路由门禁', () => {
  it('#2461 providers/models 管理写需 admin', () => {
    expect(requiresAdminApi('PUT', '/v1/providers/github')).toBe(true);
    expect(requiresAdminApi('POST', '/v1/models')).toBe(true);
    expect(requiresAdminApi('DELETE', '/v1/models/m1')).toBe(true);
  });
  it('#2449 router config 写需 admin', () => {
    expect(requiresAdminApi('PUT', '/v1/router/config')).toBe(true);
  });
  it('#2433 agent-roles 写需 admin', () => {
    expect(requiresAdminApi('POST', '/v1/agent-roles')).toBe(true);
    expect(requiresAdminApi('PUT', '/v1/agent-roles/r1')).toBe(true);
    expect(requiresAdminApi('DELETE', '/v1/agent-roles/r1')).toBe(true);
  });
  it('#2419 channels 写需 admin', () => {
    expect(requiresAdminApi('PUT', '/v1/channels/telegram')).toBe(true);
    expect(requiresAdminApi('DELETE', '/v1/channels/telegram')).toBe(true);
    expect(requiresAdminApi('POST', '/v1/channels/telegram/toggle')).toBe(true);
  });
  it('#2414 daily-budget 写需 admin', () => {
    expect(requiresAdminApi('PUT', '/v1/cost/daily-budget')).toBe(true);
    expect(requiresAdminApi('POST', '/v1/cost/daily-budget/reset')).toBe(true);
  });
});
