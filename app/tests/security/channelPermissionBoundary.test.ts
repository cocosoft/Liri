/**
 * PERM-6 领域权限边界回归：ChannelPermission 是 MCP/通道资源策略，
 * 不是工具执行授权内核；未配置时 fail-closed 为 ask_each_time，规则按前缀/名称命中。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  checkChannelResourcePermission,
  checkChannelToolPermission,
  isResourceAccessAllowed,
  isToolAccessAllowed,
  removeChannelPermissionConfig,
  sendChannelPermissionRequest,
  setChannelPermissionConfig,
} from '@openliri/infra/security/policy/ChannelPermission';

const SERVER = 'mcp_domain_boundary_probe';

afterEach(() => {
  removeChannelPermissionConfig(SERVER);
});

describe('ChannelPermission 领域权限边界（PERM-6）', () => {
  test('未配置 server ⇒ fail-closed 为 ask_each_time，布尔辅助不放行 ask', () => {
    expect(checkChannelToolPermission(SERVER, 'any_tool')).toBe(
      'ask_each_time'
    );
    expect(checkChannelResourcePermission(SERVER, 'any://resource')).toBe(
      'ask_each_time'
    );
    expect(isToolAccessAllowed(SERVER, 'any_tool')).toBe(false);
    expect(isResourceAccessAllowed(SERVER, 'any://resource')).toBe(false);
  });

  test('server 默认行为与 tool/resource 覆盖规则按声明生效', () => {
    setChannelPermissionConfig({
      serverName: SERVER,
      defaultBehavior: 'always_allow',
      toolPermissions: [
        { toolName: 'danger_tool', behavior: 'always_deny' },
        { toolName: 'ask_tool', behavior: 'ask_each_time' },
      ],
      resourcePermissions: [
        { resourceUri: 'file://secret/', behavior: 'always_deny' },
      ],
    });

    expect(checkChannelToolPermission(SERVER, 'safe_tool')).toBe(
      'always_allow'
    );
    expect(checkChannelToolPermission(SERVER, 'danger_tool')).toBe(
      'always_deny'
    );
    expect(checkChannelToolPermission(SERVER, 'ask_tool')).toBe(
      'ask_each_time'
    );
    expect(isToolAccessAllowed(SERVER, 'danger_tool')).toBe(false);
    expect(isToolAccessAllowed(SERVER, 'ask_tool')).toBe(false);
    expect(isToolAccessAllowed(SERVER, 'safe_tool')).toBe(true);

    // 资源策略按前缀匹配；不匹配时回落 server 默认行为
    expect(checkChannelResourcePermission(SERVER, 'file://secret/a')).toBe(
      'always_deny'
    );
    expect(isResourceAccessAllowed(SERVER, 'file://secret/a')).toBe(false);
    expect(checkChannelResourcePermission(SERVER, 'file://public/a')).toBe(
      'always_allow'
    );
  });

  test('移除 server 配置后恢复 fail-closed 默认', () => {
    setChannelPermissionConfig({
      serverName: SERVER,
      defaultBehavior: 'always_allow',
      toolPermissions: [],
      resourcePermissions: [],
    });
    expect(checkChannelToolPermission(SERVER, 'any_tool')).toBe('always_allow');

    removeChannelPermissionConfig(SERVER);
    expect(checkChannelToolPermission(SERVER, 'any_tool')).toBe(
      'ask_each_time'
    );
  });

  test('sendChannelPermissionRequest 未实现时 fail-closed（不得恒 approved）', async () => {
    const result = await sendChannelPermissionRequest(SERVER, 'probe');

    expect(result).not.toBe('approved');
    expect(result).toBe('denied');
  });
});
