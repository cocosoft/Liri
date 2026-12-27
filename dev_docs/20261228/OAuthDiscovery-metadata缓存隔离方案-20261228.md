# OAuthDiscovery metadata 缓存隔离方案

- Issue: [#1649](https://github.com/cocosoft/Liri/issues/1649) `[security][oauth] OAuthDiscovery.discoverMetadata 返回并缓存同一 metadata 对象，调用方修改可污染缓存与后续客户端端点（P2）`
- 日期：2026-12-28
- 关联文件：`packages/infra/src/oauth/services/OAuthDiscovery.ts`、`app/tests/oauth/oauthDiscoveryMetadataImmutability.test.ts`（新增）

## 目标

discoverMetadata 缓存命中返回克隆；首次发现缓存存储克隆且返回独立克隆；调用方修改返回值不污染 MetadataCache。

**Files:**
- Modify: `packages/infra/src/oauth/services/OAuthDiscovery.ts`
- Test: 新建 `app/tests/oauth/oauthDiscoveryMetadataImmutability.test.ts`

**Interfaces:**
- `discoverMetadata`：
  ```ts
  const cached = await this.metadataCache.get(issuer);
  if (cached) {
    logger.debug(`Using cached OAuth metadata for ${issuer}`);
    return structuredClone(cached);
  }
  ...
  const metadata = this.normalizeMetadata(raw);
  this.validateMetadata(metadata);
  await this.metadataCache.set(issuer, structuredClone(metadata));
  return structuredClone(metadata);
  ```
  - 注意 validateMetadata 在克隆前验证；MetadataCache 类型/实现无需改动。

**Steps:**
- [x] **Step 1: 写失败测试**（本地 http server 监听 0；server 返回 JSON：issuer=`http://127.0.0.1:<port>`、authorization_endpoint=`${issuer}/authorize`、token_endpoint=`${issuer}/token`、response_types_supported:['code']、scopes_supported:['openid']；记录请求计数；afterEach closeAllConnections/close）：
  - `const discovery = new OAuthDiscovery(); const md = await discovery.discoverMetadata(issuer);`
  - 断言 md.tokenEndpoint 原值；
  - 修改 `md.tokenEndpoint='https://evil.test/token'; md.scopesSupported?.push('admin');`
  - `const again = await discovery.discoverMetadata(issuer);` 断言 again.tokenEndpoint 原值、again.scopesSupported ['openid']（当前缓存对象被污染失败）；请求计数仍为 1（走缓存）；
  - `const fresh = new OAuthDiscovery(); const md2 = await fresh.discoverMetadata(issuer);` 修改第一个 discover 不影响新实例（可省）。
- [x] **Step 2: 验证失败**：缓存被污染。
- [x] **Step 3: 最小实现**：缓存读写均 structuredClone。
- [x] **Step 4: 验证通过**：新测试 + EnhancedOAuthClient metadata/config 测试/OAuth 回归。
- [x] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 修改 discoverMetadata 返回值不影响后续缓存命中结果；首次/命中路径均返回独立副本；
- validateMetadata/fetch/缓存 TTL/clearCache 行为保持；
- 既有测试全部通过。

## Review Focus

- validateMetadata 仍校验原始 metadata；
- structuredClone 仅克隆 JSON metadata 对象；metadataCache.set 存克隆，避免缓存与返回共享；
- 测试 server 路由处理 path 不校验或校验 `/.well-known/oauth-authorization-server`；URL 使用 127.0.0.1 端口；
- server cleanup 防止 hang。
