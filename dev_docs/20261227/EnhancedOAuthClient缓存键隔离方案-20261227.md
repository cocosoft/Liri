# EnhancedOAuthClient 缓存键隔离方案

- Issue: [#612](https://github.com/cocosoft/Liri/issues/612) `[bug][oauth] EnhancedOAuthClient 固定使用 TokenManager 键 default 且 clearCache 清空全局令牌，多实例串令牌/误清其他 provider（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/oauth/services/EnhancedOAuthClient.ts`、`app/tests/oauth/enhancedOAuthClientCacheIsolation.test.ts`（新增）

## 目标

每个 EnhancedOAuthClient 实例使用唯一稳定 cacheKey；getToken/cacheToken 隔离；clearCache 只清理本实例令牌与刷新调度/持久化。

## 方案

### Task 1（TDD）：实例缓存键与作用域清理

**Files:**
- Modify: `packages/infra/src/oauth/services/EnhancedOAuthClient.ts`
- Test: 新建 `app/tests/oauth/enhancedOAuthClientCacheIsolation.test.ts`

**Interfaces:**
- import `createHash` from `node:crypto`；
- 类字段 `private readonly cacheKey: string;`；
- 构造函数：
  ```ts
  this.cacheKey = `enhanced_${createHash('sha256').update(JSON.stringify([config.issuer, config.clientId])).digest('hex').slice(0, 32)}`;
  ```
- `getToken()`: `this.tokenManager.getToken(this.cacheKey, async (refreshToken) => this.refreshToken(refreshToken))`；
- `cacheToken(token)`: `await this.tokenManager.cacheToken(this.cacheKey, token)`；
- `clearCache()`:
  ```ts
  await this.tokenManager.revokeToken(this.cacheKey);
  await this.discovery.clearAllCache();
  logger.info('OAuth client cache cleared');
  ```
  （不再调用 `clearAllTokens()`）

**Steps:**
- [x] **Step 1: 写失败测试**（临时 userDataDir + OAUTH_ENCRYPTION_KEY + 本地 server 返回 500 以发现意外刷新；beforeEach `TokenManager.getInstance().clearAllTokens()`）：
  - 实例 A（issuer a/clientId ca）与 B（issuer b/clientId cb）各自 initialize；
  - 分别 `cacheToken({accessToken:'token-a'/'token-b', refreshToken:'ra'/'rb', expiresAt: Date.now()+3600_000})`；
  - `expect(await clientA.getToken()).toBe('token-a')` 与 clientB getToken 'token-b'（当前共用 'default' ⇒ A 得到 token-b 失败）；
  - `await clientA.clearCache(); expect(await clientB.getToken()).toBe('token-b')`（当前 clearAllTokens 后 B 触发 refresh 到 500 失败）；
  - 清理 TokenManager 缓存。
- [x] **Step 2: 验证失败**：串令牌/无误清。
- [x] **Step 3: 最小实现**：cacheKey + revokeToken 清理。
- [x] **Step 4: 验证通过**：新测试 + `oauthTokenProtocol` / TokenManager/OAuth 回归。
- [x] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 多实例 token 缓存互不覆盖；
- clearCache 仅清本实例（缓存/刷新调度/持久化），其他实例缓存保留；
- 既有 EnhancedOAuthClient/OAuth 测试全部通过。

## Review Focus

- cacheKey 由 issuer+clientId 稳定派生且使用哈希避免分隔符歧义；
- clearCache 仍清理 discovery 缓存；
- 测试恢复 TokenManager 单例状态与临时目录/环境变量，避免跨测试污染；
- 不改变 exchangeCodeForToken/refreshToken 网络/校验行为。
