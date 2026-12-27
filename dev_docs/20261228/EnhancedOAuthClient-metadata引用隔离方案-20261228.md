# EnhancedOAuthClient metadata 引用隔离方案

- Issue: [#1641](https://github.com/cocosoft/Liri/issues/1641) `[security][oauth] EnhancedOAuthClient.getMetadata 返回内部 metadata 引用，调用方修改可篡改 token/authorization/revocation endpoint（P2）`
- 日期：2026-12-28
- 关联文件：`packages/infra/src/oauth/services/EnhancedOAuthClient.ts`、`app/tests/oauth/enhancedOAuthClientMetadataImmutability.test.ts`（新增）

## 目标

getMetadata 返回内部 metadata 的结构化克隆，调用方修改返回值不影响内部端点/数组字段；无 metadata 返回 null；内部流程保持。

**Files:**
- Modify: `packages/infra/src/oauth/services/EnhancedOAuthClient.ts`
- Test: 新建 `app/tests/oauth/enhancedOAuthClientMetadataImmutability.test.ts`

**Interfaces:**
- `getMetadata()`：
  ```ts
  getMetadata(): OAuthServerMetadata | null {
    return this.metadata ? structuredClone(this.metadata) : null;
  }
  ```
  - OAuthServerMetadata 为 JSON 可克隆结构（字符串/数组/可选字段）；如需兼容旧环境可使用逐字段拷贝，但 structuredClone 已在 FilePermissionStorage 使用（Bun/Node 支持）。

**Steps:**
- [x] **Step 1: 写失败测试**：
  - `const client = createEnhancedOAuthClient({issuer:'https://issuer.test', clientId:'cid', clientSecret:'sec', redirectUri:'https://app.test/callback'});`（按实际 EnhancedOAuthConfig 类型调整/ as never 可接受？优先用真实必填字段）
  - `expect(client.getMetadata()).toBeNull();`
  - 通过 cast 设置私有 metadata：`{issuer:'https://issuer.test', authorizationEndpoint:'https://issuer.test/authorize', tokenEndpoint:'https://issuer.test/token', userinfoEndpoint:'https://issuer.test/userinfo', revocationEndpoint:'https://issuer.test/revoke', responseTypesSupported:['code'], scopesSupported:['openid','email'], responseModesSupported:['query'], grantTypesSupported:['authorization_code'], tokenEndpointAuthMethodsSupported:['client_secret_basic'], codeChallengeMethodsSupported:['S256']}`
  - `const md = client.getMetadata(); expect(md?.tokenEndpoint).toBe('https://issuer.test/token'); md!.tokenEndpoint='https://evil.test/token'; md!.scopesSupported?.push('admin'); md!.responseTypesSupported?.push('token');`
  - 再次 getMetadata() 断言原 tokenEndpoint/scopesSupported/responseTypesSupported 未变（当前共享引用被污染失败）；userinfo/revocation 同理可断言。
- [x] **Step 2: 验证失败**：metadata 被修改。
- [x] **Step 3: 最小实现**：structuredClone 返回。
- [x] **Step 4: 验证通过**：新测试 + EnhancedOAuthClient 相关 OAuth 测试（oauthTokenProtocol/oauthServiceAutoRefreshScopePreserve/oauthServiceRefreshScopePreserve/oauth 等）回归。
- [x] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- getMetadata 返回值修改不影响内部 metadata/token/refresh/revocation 端点；
- 未初始化返回 null；既有 initialize/refresh/revoke 行为不变；
- 既有测试全部通过。

## Review Focus

- structuredClone 失败（不可克隆值）不会发生（metadata 全为普通对象/数组/字符串）；若担心可在测试验证；
- 不改变 initialize 赋值逻辑（内部仍使用 this.metadata）；
- 测试通过 cast 设置私有 metadata，避免真实网络 discovery；
- 保持 getMetadata 返回类型。
