# OAuthService 返回令牌 scopes 引用隔离方案

- Issue: [#1602](https://github.com/cocosoft/Liri/issues/1602) `[security][oauth] OAuthService getToken/authorize/refreshToken 返回的 token/scopes 与 TokenManager 缓存共享引用，调用方可篡改缓存授权范围（P2）`
- 日期：2026-12-28
- 关联文件：`packages/infra/src/oauth/services/OAuthService.ts`、`app/tests/oauth/oauthServiceTokenImmutability.test.ts`（新增）

## 目标

authorize/getToken/refreshToken 返回的 token 与缓存不共享 scopes 数组（及对象）；调用方修改返回值不影响 TokenManager 缓存/持久化/scope 判定。

**Files:**
- Modify: `packages/infra/src/oauth/services/OAuthService.ts`
- Test: 新建 `app/tests/oauth/oauthServiceTokenImmutability.test.ts`

**Interfaces:**
- 私有 helper（可放模块级或类内）：
  ```ts
  function cloneTokenScopes<T extends { scopes?: string[] }>(token: T): T {
    return {
      ...token,
      ...(token.scopes ? { scopes: [...token.scopes] } : {}),
    };
  }
  ```
  - 注意 OAuthTokenData/OAuthToken 类型 scopes?: string[]；authorize 的 OAuthToken 可能 scopes 字段 required/optional；使用 helper 兼容 undefined。
- `authorize`：
  ```ts
  const token = await provider.authorize(options);
  const scopes = token.scopes ? [...token.scopes] : undefined;
  await this.tokenManager.cacheToken(providerId, {
    accessToken: token.accessToken,
    refreshToken: token.refreshToken,
    expiresAt: token.expiresAt,
    tokenType: token.tokenType,
    scopes,
  });
  return { ...token, ...(token.scopes ? { scopes: [...token.scopes] } : {}) };
  ```
- `getToken` 末尾：`return { ...token, ...(token.scopes ? { scopes: [...token.scopes] } : {}) };`
- `refreshToken`：
  - `nextScopes` 保留原判断，但 cacheToken 与 mergedToken 使用拷贝：
    ```ts
    const mergedScopes = nextScopes ? [...nextScopes] : undefined;
    const mergedToken = {
      ...newToken,
      ...(mergedScopes ? { scopes: mergedScopes } : {}),
    };
    await this.tokenManager.cacheToken(providerId, {
      ...,
      scopes: mergedScopes ? [...mergedScopes] : undefined,
    });
    return { ...mergedToken, ...(mergedScopes ? { scopes: [...mergedScopes] } : {}) };
    ```
  - 若类型要求 scopes array，确保类型兼容（既有 nextScopes 为 string[]，使用 `scopes: [...nextScopes]`）。

**Steps:**
- [ ] **Step 1: 写失败测试**（临时 storage + env；TokenManager 私有 storage 替换；mock provider authorize scopes ['read']、refresh scopes ['write']；afterEach 清理回调/恢复）：
  - `const auth = await service.authorize('p', {code:'c',codeVerifier:'v'})`；`auth.scopes.push('admin')`；断言 `manager.getCachedToken('p')?.scopes` 仍 ['read']（当前被污染失败）；
  - `const token = await service.getToken('p')`；`token.scopes.push('admin')`；断言缓存仍 ['read']（当前失败）；
  - 使缓存 token 过期（或直接 refreshToken）：`const refreshed = await service.refreshToken('p')`（refresh 返回 scopes ['write']）；`refreshed.scopes.push('admin')`；断言缓存 scopes ['write']（当前失败）；storage.loadToken scopes 也应为 ['write']；
  - 既有 oauthTokenLifecycle / oauthServicePersistedRestore / oauthServiceRefreshScopePreserve 回归。
- [ ] **Step 2: 验证失败**：缓存 scopes 被 push 污染。
- [ ] **Step 3: 最小实现**：helper/三处拷贝。
- [ ] **Step 4: 验证通过**：新测试 + OAuth 回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 修改 authorize/getToken/refreshToken 返回值的 scopes 数组不影响缓存/持久化；
- scopes undefined/空数组/非空语义保持，scope 校验/刷新合并逻辑不变；
- 既有 OAuth 测试全部通过。

## Review Focus

- 拷贝数组而非仅对象浅拷贝；undefined scopes 不强行改为 [] 保持既有布尔/scope 语义（注意 hasRequiredScopes undefined 行为与既有一致）；
- refreshToken 的 nextScopes fallback 逻辑保持；
- 测试临时 storage 注入/恢复、回调清理；
- 不改变 TokenManager API。
