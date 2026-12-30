/**
 * W26-15（2026-10-26）管理写路由**段边界**判定单测
 *
 * 覆盖三类回归：
 *   1. 段边界：`/v1/skills` 只匹配自身与 `/v1/skills/...`，**不再**吃掉 `/v1/skillsets`；
 *   2. 语义保持：五个前缀 + 插件市场两个后缀（capabilities / config）原有覆盖不缩水；
 *   3. 方法与插件子树：非写方法、插件安装/卸载等**不得**被误判为管理写。
 */

import { describe, expect, it } from 'bun:test';

import {
  isAdminReadRoute,
  isAdminWriteRoute,
  requiresAdminApi,
} from '../adminWriteRoutes';

describe('isAdminWriteRoute（管理写 API 段边界判定）', () => {
  describe('段边界（W26-15 修复点）', () => {
    it('`POST /v1/skills` ⇒ 管理写（裸路径）', () => {
      expect(isAdminWriteRoute('POST', '/v1/skills')).toBe(true);
    });

    it('`POST /v1/skills/install` ⇒ 管理写（子路径）', () => {
      expect(isAdminWriteRoute('POST', '/v1/skills/install')).toBe(true);
    });

    it('`POST /v1/skills/` ⇒ 管理写（尾斜杠）', () => {
      expect(isAdminWriteRoute('POST', '/v1/skills/')).toBe(true);
    });

    it('`POST /v1/skillsets` ⇒ **不是**管理写（前缀撞车反例）', () => {
      expect(isAdminWriteRoute('POST', '/v1/skillsets')).toBe(false);
    });

    it('`POST /v1/skills-anything` ⇒ **不是**管理写（前缀撞车反例）', () => {
      expect(isAdminWriteRoute('POST', '/v1/skills-anything')).toBe(false);
    });
  });

  describe('五个前缀的既有覆盖', () => {
    it('`POST /v1/apikeys`（裸路径）⇒ 管理写', () => {
      expect(isAdminWriteRoute('POST', '/v1/apikeys')).toBe(true);
    });

    it('`DELETE /v1/apikeys/k1` ⇒ 管理写', () => {
      expect(isAdminWriteRoute('DELETE', '/v1/apikeys/k1')).toBe(true);
    });

    it('`PUT /v1/oauth/providers/p1` ⇒ 管理写', () => {
      expect(isAdminWriteRoute('PUT', '/v1/oauth/providers/p1')).toBe(true);
    });

    it('`DELETE /v1/permissions/users/u1` ⇒ 管理写', () => {
      expect(isAdminWriteRoute('DELETE', '/v1/permissions/users/u1')).toBe(
        true
      );
    });

    it('`DELETE /v1/tenants/t1` ⇒ 管理写', () => {
      expect(isAdminWriteRoute('DELETE', '/v1/tenants/t1')).toBe(true);
    });
  });

  describe('插件市场（仅 capabilities / config）', () => {
    it('`POST .../plugins/p1/capabilities` ⇒ 管理写', () => {
      expect(
        isAdminWriteRoute(
          'POST',
          '/v1/plugins/marketplace/plugins/p1/capabilities'
        )
      ).toBe(true);
    });

    it('`PUT .../plugins/p1/config` ⇒ 管理写', () => {
      expect(
        isAdminWriteRoute('PUT', '/v1/plugins/marketplace/plugins/p1/config')
      ).toBe(true);
    });

    it('`POST .../plugins/p1/install` ⇒ **不是**管理写（安装口径不变）', () => {
      expect(
        isAdminWriteRoute('POST', '/v1/plugins/marketplace/plugins/p1/install')
      ).toBe(false);
    });

    it('`POST .../pluginsX/p1/capabilities` ⇒ **不是**管理写（前缀非段边界）', () => {
      expect(
        isAdminWriteRoute(
          'POST',
          '/v1/plugins/marketplace/pluginsX/p1/capabilities'
        )
      ).toBe(false);
    });
  });

  describe('方法与无关路径', () => {
    it('`GET /v1/skills` ⇒ 不是管理写（读接口不卡）', () => {
      expect(isAdminWriteRoute('GET', '/v1/skills')).toBe(false);
    });

    it('`PATCH /v1/skills` ⇒ 管理写（PATCH 已纳入写方法白名单，管理前缀下 fail-closed）', () => {
      expect(isAdminWriteRoute('PATCH', '/v1/skills')).toBe(true);
    });

    it('方法大小写不敏感：`post /v1/skills` ⇒ 管理写', () => {
      expect(isAdminWriteRoute('post', '/v1/skills')).toBe(true);
    });

    it('业务接口 `POST /v1/sessions` ⇒ 不是管理写', () => {
      expect(isAdminWriteRoute('POST', '/v1/sessions')).toBe(false);
    });
  });
});

describe('MCP 写路由纳入管理面（issue #249）', () => {
  it('PATCH 工具切换与市场 install/uninstall/toggle ⇒ 管理写', () => {
    expect(requiresAdminApi('PATCH', '/v1/mcp/tools/bash/toggle')).toBe(true);
    expect(
      requiresAdminApi('POST', '/v1/mcp/marketplace/servers/s1/install')
    ).toBe(true);
    expect(
      requiresAdminApi('POST', '/v1/mcp/marketplace/servers/s1/uninstall')
    ).toBe(true);
    expect(
      requiresAdminApi('POST', '/v1/mcp/marketplace/servers/s1/toggle')
    ).toBe(true);
  });

  it('MCP 读接口与前缀撞车不误判', () => {
    expect(requiresAdminApi('GET', '/v1/mcp/tools')).toBe(false);
    // 2026-12-30（issue #2421）：已安装列表含 env/headers 凭据 ⇒ 管理读。
    expect(requiresAdminApi('GET', '/v1/mcp/marketplace/installed')).toBe(true);
    expect(requiresAdminApi('PATCH', '/v1/mcp/toolsx/foo')).toBe(false);
    expect(
      requiresAdminApi('POST', '/v1/mcp/marketplace/serversx/s1/install')
    ).toBe(false);
  });
});

describe('凭据读/写路由纳入管理面（issue #2418/#2426）', () => {
  it('通道列表与 TTS Provider 配置读取 ⇒ 管理读', () => {
    expect(isAdminReadRoute('GET', '/v1/channels')).toBe(true);
    expect(isAdminReadRoute('GET', '/v1/settings/tts.providerConfigs')).toBe(
      true
    );
    // 同前缀的可观测读接口不被误收窄
    expect(isAdminReadRoute('GET', '/v1/channels/health')).toBe(false);
    expect(isAdminReadRoute('GET', '/v1/channels/metrics')).toBe(false);
    expect(isAdminReadRoute('GET', '/v1/settings/appearance')).toBe(false);
  });

  it('单通道更新/删除与 TTS 配置写入 ⇒ 管理写', () => {
    expect(requiresAdminApi('PUT', '/v1/channels/qq')).toBe(true);
    expect(requiresAdminApi('DELETE', '/v1/channels/qq')).toBe(true);
    expect(requiresAdminApi('PUT', '/v1/settings/tts.providerConfigs')).toBe(
      true
    );
    // 移动端配对/入站等子面不受影响
    expect(requiresAdminApi('POST', '/v1/channels/mobile/pairing/verify')).toBe(
      false
    );
  });
});

describe('全局安全配置写路由纳入管理面（issue #323）', () => {
  it('permission/sandbox/data-dir 写路由 ⇒ 管理写', () => {
    expect(requiresAdminApi('PUT', '/v1/config/permission')).toBe(true);
    expect(requiresAdminApi('DELETE', '/v1/config/permission')).toBe(true);
    expect(requiresAdminApi('PUT', '/v1/config/sandbox')).toBe(true);
    expect(requiresAdminApi('PUT', '/v1/sandbox/config')).toBe(true);
    expect(requiresAdminApi('PUT', '/v1/settings/data-directory')).toBe(true);
    expect(requiresAdminApi('PUT', '/v1/settings/projects-directory')).toBe(
      true
    );
  });

  it('非安全配置/读接口与前缀撞车不误判', () => {
    expect(requiresAdminApi('GET', '/v1/config/permission')).toBe(false);
    expect(requiresAdminApi('PUT', '/v1/config/theme')).toBe(false);
    expect(requiresAdminApi('PUT', '/v1/settings/appearance')).toBe(false);
    expect(requiresAdminApi('PUT', '/v1/config/permissionx')).toBe(false);
    expect(requiresAdminApi('PUT', '/v1/sandbox/configx')).toBe(false);
  });
});

describe('isAdminReadRoute（管理读 API，P1-1 2026-11-11）', () => {
  it('`GET /v1/permissions/rbac` ⇒ 管理读（RBAC 策略快照）', () => {
    expect(isAdminReadRoute('GET', '/v1/permissions/rbac')).toBe(true);
  });

  it('`GET /v1/permissions/rbac/` ⇒ 管理读（段边界含尾斜杠）', () => {
    expect(isAdminReadRoute('GET', '/v1/permissions/rbac/')).toBe(true);
  });

  it('`GET /v1/permissions/rbacx` ⇒ **不是**管理读（前缀撞车反例）', () => {
    expect(isAdminReadRoute('GET', '/v1/permissions/rbacx')).toBe(false);
  });

  it('`GET /v1/permissions/rules` ⇒ **不是**管理读（设置页读入口保持既有可见性）', () => {
    expect(isAdminReadRoute('GET', '/v1/permissions/rules')).toBe(false);
  });

  it('`POST /v1/permissions/rbac` ⇒ 不是管理读（写侧由 isAdminWriteRoute 覆盖）', () => {
    expect(isAdminReadRoute('POST', '/v1/permissions/rbac')).toBe(false);
  });

  it('方法大小写不敏感：`get /v1/permissions/rbac` ⇒ 管理读', () => {
    expect(isAdminReadRoute('get', '/v1/permissions/rbac')).toBe(true);
  });

  it('`GET /v1/apikeys` 与子路径 ⇒ 管理读（凭据元数据，issue #144）', () => {
    expect(isAdminReadRoute('GET', '/v1/apikeys')).toBe(true);
    expect(isAdminReadRoute('GET', '/v1/apikeys/key_1')).toBe(true);
    expect(isAdminReadRoute('GET', '/v1/apikeysx')).toBe(false);
  });

  it('`GET /v1/oauth/providers` 与子路径 ⇒ 管理读（供应商配置，issue #144）', () => {
    expect(isAdminReadRoute('GET', '/v1/oauth/providers')).toBe(true);
    expect(isAdminReadRoute('GET', '/v1/oauth/providers/github')).toBe(true);
    expect(isAdminReadRoute('GET', '/v1/oauth/providersx')).toBe(false);
  });
});

describe('requiresAdminApi（管理面 = 读 + 写）', () => {
  it('`GET /v1/permissions/rbac` ⇒ 需 admin', () => {
    expect(requiresAdminApi('GET', '/v1/permissions/rbac')).toBe(true);
  });

  it('`POST /v1/permissions/rbac` ⇒ 需 admin', () => {
    expect(requiresAdminApi('POST', '/v1/permissions/rbac')).toBe(true);
  });

  it('`GET /v1/permissions/rules` ⇒ 不需 admin（保持现状）', () => {
    expect(requiresAdminApi('GET', '/v1/permissions/rules')).toBe(false);
  });

  it('`GET /v1/sessions` ⇒ 不需 admin', () => {
    expect(requiresAdminApi('GET', '/v1/sessions')).toBe(false);
  });

  it('`GET /v1/apikeys` / `GET /v1/oauth/providers` ⇒ 需 admin（issue #144）', () => {
    expect(requiresAdminApi('GET', '/v1/apikeys')).toBe(true);
    expect(requiresAdminApi('GET', '/v1/oauth/providers')).toBe(true);
    expect(requiresAdminApi('POST', '/v1/apikeys')).toBe(true);
    expect(requiresAdminApi('PUT', '/v1/oauth/providers/github')).toBe(true);
  });
});
