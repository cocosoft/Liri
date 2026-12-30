/** P2 admin 写路由门禁回归：#2113 #2143 #2171 #2186 */
import { describe, expect, it } from 'bun:test';
import {
  isAdminWriteRoute,
  requiresAdminApi,
} from '../../src/infrastructure/http/adminWriteRoutes';

describe('P2 管理面写路由门禁', () => {
  it('#2113 sandbox integrity repair 需要 admin', () => {
    expect(requiresAdminApi('POST', '/v1/sandbox/integrity/repair')).toBe(true);
  });

  it('#2143 敏感 config key 写入需要 admin，GET 不受限', () => {
    for (const method of ['PUT', 'DELETE']) {
      expect(isAdminWriteRoute(method, '/v1/config/system.dataDirectory')).toBe(
        true
      );
      expect(isAdminWriteRoute(method, '/v1/config/features')).toBe(true);
    }
    expect(isAdminWriteRoute('PUT', '/v1/config/system.dataDirectory/extra')).toBe(
      true
    );
    expect(requiresAdminApi('GET', '/v1/config/system.dataDirectory')).toBe(
      false
    );
  });

  it('#2171 channel plugin 安装/卸载需要 admin', () => {
    expect(requiresAdminApi('POST', '/v1/channels/plugins/install')).toBe(true);
    expect(requiresAdminApi('DELETE', '/v1/channels/plugins/foo')).toBe(true);
    expect(requiresAdminApi('GET', '/v1/channels/plugins')).toBe(false);
  });

  it('#2186 llama 控制写接口需要 admin，GET 保留', () => {
    for (const [method, path] of [
      ['POST', '/v1/llama/force-kill'],
      ['POST', '/v1/llama/force-restart'],
      ['POST', '/v1/llama/restart'],
      ['POST', '/v1/llama/download'],
      ['POST', '/v1/llama/migrate'],
      ['POST', '/v1/llama/migrate/cancel'],
      ['DELETE', '/v1/llama/models/m1'],
    ] as const) {
      expect(requiresAdminApi(method, path)).toBe(true);
    }
    expect(requiresAdminApi('GET', '/v1/llama/status')).toBe(false);
  });
});
