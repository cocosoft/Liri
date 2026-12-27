# AuthorizationCodeFlow config 引用隔离方案

- Issue: [#1666](https://github.com/cocosoft/Liri/issues/1666) `[security][oauth] AuthorizationCodeFlow 构造直接保存 config 引用，调用方可篡改 authorizeUrl/clientId/redirectUri/scopes（P2）`
- 日期：2026-12-28
- 关联文件：`packages/infra/src/oauth/flows/AuthorizationCodeFlow.ts`、`app/tests/oauth/authorizationCodeFlowConfigImmutability.test.ts`（新增）

## 目标

AuthorizationCodeFlow 构造复制 config（scopes 数组拷贝）；外部修改 config 不影响 getAuthorizationUrl/exchangeCode 参数；自定义 client 传入行为保持。

**Files:**
- Modify: `packages/infra/src/oauth/flows/AuthorizationCodeFlow.ts`
- Test: 新建 `app/tests/oauth/authorizationCodeFlowConfigImmutability.test.ts`

**Interfaces:**
- 构造函数：
  ```ts
  constructor(config: OAuthConfig, client?: OAuthClient) {
    this.config = {
      ...config,
      ...(config.scopes ? { scopes: [...config.scopes] } : {}),
    };
    this.client = client || new OAuthClient(this.config);
  }
  ```
  - 注意 OAuthConfig scopes 是否可选/必填以现有类型为准；保留无 scopes 语义。

**Steps:**
- [ ] **Step 1: 写失败测试**：config 对象（authorizeUrl/tokenUrl/profileUrl/clientId/clientSecret/redirectUri/scopes ['read']）；new AuthorizationCodeFlow(config)；修改 config.authorizeUrl='https://evil.test/authorize'、clientId='evil'、redirectUri='https://evil.test/cb'、config.scopes.push('admin')；`const { authorizeUrl } = flow.getAuthorizationUrl({ state: 's' }); const url = new URL(authorizeUrl);` 断言 hostname 'auth.test'、client_id 'cid'、redirect_uri 'https://app.test/cb'、scope 'read'（当前被篡改失败）。
- [ ] **Step 2: 验证失败**：URL 被篡改。
- [ ] **Step 3: 最小实现**：构造复制 config/scopes。
- [ ] **Step 4: 验证通过**：新测试 + authorizationCodeFlowSecurity / oauthTokenProtocol / OAuth 回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 修改构造 config 不影响 flow 授权 URL 与后续 exchangeCode 使用参数；
- 自定义 client 传入、PKCE/state 校验/additionalParams 保护保持；
- 既有测试全部通过。

## Review Focus

- scopes 可选时 undefined 不新增字段；空数组拷贝为 []；
- client 构造使用复制后的 config（OAuthClient 自身也复制，双重保险）；
- 测试无需网络（只 getAuthorizationUrl）并清理；
- 不改变 verifyState/parseCallback 逻辑。
