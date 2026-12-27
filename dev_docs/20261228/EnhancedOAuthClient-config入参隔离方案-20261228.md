# EnhancedOAuthClient config 入参隔离方案

- Issue: [#1648](https://github.com/cocosoft/Liri/issues/1648) `[security][oauth] EnhancedOAuthClient 保存并共享入参 config/metadata 引用，调用方可篡改 clientId/secret/redirectUri/端点（P2）`
- 日期：2026-12-28
- 关联文件：`packages/infra/src/oauth/services/EnhancedOAuthClient.ts`、`app/tests/oauth/enhancedOAuthClientConfigImmutability.test.ts`（新增）

## 目标

构造时复制 config（scopes 数组拷贝、metadata structuredClone），initialize 使用内部克隆 metadata；修改入参 config/metadata 不影响客户端行为与 metadata。

**Files:**
- Modify: `packages/infra/src/oauth/services/EnhancedOAuthClient.ts`
- Test: 新建 `app/tests/oauth/enhancedOAuthClientConfigImmutability.test.ts`

**Interfaces:**
- 构造函数：
  ```ts
  constructor(config: EnhancedOAuthConfig) {
    this.config = {
      ...config,
      ...(config.scopes ? { scopes: [...config.scopes] } : {}),
      ...(config.metadata
        ? { metadata: structuredClone(config.metadata) }
        : {}),
    };
    ...
  }
  ```
- `initialize`：
  ```ts
  if (this.config.metadata) {
    this.metadata = structuredClone(this.config.metadata);
    ...
  } else { ... }
  ```
  - this.metadata 内部对象后续 getMetadata 继续 structuredClone 返回（#1641）。

**Steps:**
- [ ] **Step 1: 写失败测试**：
  - 构造 metadata（issuer/authorizationEndpoint/tokenEndpoint/responseTypesSupported ['code']/scopesSupported ['openid'] 等）
  - config {issuer:'https://issuer.test', clientId:'cid', clientSecret:'sec', redirectUri:'https://app.test/callback', scopes:['read'], metadata}
  - `const client = createEnhancedOAuthClient(config); await client.initialize();`
  - 修改 config.clientId='evil-client'、config.clientSecret='evil-secret'、config.redirectUri='https://evil.test/cb'、config.scopes.push('admin')、config.metadata.tokenEndpoint='https://evil.test/token'
  - `const url = new URL(client.getAuthorizationUrl({state:'s',codeChallenge:'c'}));` 断言 client_id 'cid'、redirect_uri 原值、scope 'read'（当前被篡改失败）
  - `expect(client.getMetadata()?.tokenEndpoint).toBe('https://issuer.test/token')`（当前 initialize 共享 config.metadata 被篡改失败）
  - 未传 metadata 且未初始化 getMetadata null；既有 metadata 引用隔离测试（#1641）保持。
- [ ] **Step 2: 验证失败**：clientId/redirect/endpoint 被篡改。
- [ ] **Step 3: 最小实现**：构造复制 config/scopes/metadata + initialize structuredClone。
- [ ] **Step 4: 验证通过**：新测试 + enhancedOAuthClientMetadataImmutability / EnhancedOAuthClient/OAuth 回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 修改构造入参 config/metadata 后客户端授权 URL、clientId/redirectUri/scopes/metadata 保持原值；
- getMetadata 返回克隆（#1641）保持；无 config.metadata 的 discovery 流程不受影响；
- 既有测试全部通过。

## Review Focus

- structuredClone 仅用于 metadata（JSON 结构）；config.scopes 拷贝；未传字段不新增；
- cacheKey 仍使用原始 config.issuer/clientId 计算（拷贝前后一致）；
- 测试不真实网络（使用 config.metadata）；无共享；
- 不改变接口签名。
