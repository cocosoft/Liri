# OAuthClient config 引用隔离方案

- Issue: [#1660](https://github.com/cocosoft/Liri/issues/1660) `[security][oauth] OAuthClient 构造直接保存 config 引用，调用方可篡改 authorizeUrl/tokenUrl/clientId/redirectUri/scopes（P2）`
- 日期：2026-12-28
- 关联文件：`packages/infra/src/oauth/services/OAuthClient.ts`、`app/tests/oauth/oauthClientConfigImmutability.test.ts`（新增）

## 目标

OAuthClient 构造复制 config（scopes 数组拷贝）；外部修改入参不影响 authorizeUrl/refresh/撤销/用户信息/scopes；无 config 仍 undefined。

**Files:**
- Modify: `packages/infra/src/oauth/services/OAuthClient.ts`
- Test: 新建 `app/tests/oauth/oauthClientConfigImmutability.test.ts`

**Interfaces:**
- 构造函数：
  ```ts
  constructor(config?: OAuthConfig, timeout: number = 15000) {
    this.config = config
      ? {
          ...config,
          ...(config.scopes ? { scopes: [...config.scopes] } : {}),
        }
      : undefined;
    this.defaultTimeout = timeout;
  }
  ```

**Steps:**
- [ ] **Step 1: 写失败测试**：config 对象含 authorizeUrl/tokenUrl/profileUrl/clientId/clientSecret/redirectUri/scopes ['read']；new OAuthClient(config)；修改 config.clientId='evil'、authorizeUrl='https://evil.test/authorize'、redirectUri='https://evil.test/cb'、scopes.push('admin')；`const url=new URL(client.getAuthorizationUrl({state:'s',codeChallenge:'c'}));` 断言 hostname 'auth.test'、client_id 'cid'、redirect_uri 'https://app.test/cb'、scope 'read'（当前被篡改失败）；未传 config 时 getAuthorizationUrl 抛 NO_CONFIG 保持。
- [ ] **Step 2: 验证失败**：URL 使用篡改值。
- [ ] **Step 3: 最小实现**：构造复制 config/scopes。
- [ ] **Step 4: 验证通过**：新测试 + oauthTokenProtocol/oauthRevokeEmptyToken/OAuthClient 相关 OAuth 回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 修改入参 config 不影响 OAuthClient 后续授权 URL/token/refresh/revoke/profile 请求与 scopes；
- 无 config 行为保持；既有测试全部通过。

## Review Focus

- OAuthConfig scopes 可选/数组：空数组 truthy 拷贝为 []，undefined 不新增字段；
- 不改变方法签名/超时默认；
- 测试无需网络（只测 URL）并清理；
- 其他方法读取 this.config 不依赖引用身份。
