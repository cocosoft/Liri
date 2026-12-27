# OAuthService 刷新 refreshToken 保留方案

- Issue: [#1677](https://github.com/cocosoft/Liri/issues/1677) `[security][oauth] OAuthService 刷新路径未保留旧 refreshToken：自动刷新回调与手动 refreshToken 在响应缺 refresh_token 时清空凭据（P2）`
- 日期：2026-12-28
- 关联文件：`packages/infra/src/oauth/services/OAuthService.ts`、`app/tests/oauth/oauthServiceRefreshTokenFallback.test.ts`（新增）

## 目标

自动刷新回调与手动 refreshToken 在响应 refresh_token 为空/缺失时保留旧 refreshToken（或回调入参 refreshToken）；响应新 refreshToken 正常覆盖；缓存/返回值/持久化一致。

**Files:**
- Modify: `packages/infra/src/oauth/services/OAuthService.ts`
- Test: 新建 `app/tests/oauth/oauthServiceRefreshTokenFallback.test.ts`

**Interfaces:**
- `registerProvider` 刷新回调返回值：
  ```ts
  refreshToken:
    newToken.refreshToken || existingToken?.refreshToken || refreshToken,
  ```
- 手动 `refreshToken(providerId)`：
  ```ts
  const newToken = await provider.refreshToken(existingToken.refreshToken);
  const nextScopes = ...;
  const nextRefreshToken = newToken.refreshToken || existingToken.refreshToken;
  const mergedToken = {
    ...newToken,
    refreshToken: nextRefreshToken,
    scopes: [...nextScopes],
  };
  ...
  ```
  - cacheToken 使用 mergedToken.refreshToken（保留值）；返回 cloneTokenWithScopes(mergedToken) 保留。

**Steps:**
- [ ] **Step 1: 写失败测试**（临时 storage 替换 TokenManager 私有 storage + env；mock provider authorize refreshToken 'old-rt' scopes ['read']、refreshToken 返回 {accessToken:'new-at', refreshToken:'', expiresAt: future, scopes:[]}；afterEach 清理回调/恢复 storage）：
  - `const auth = await service.authorize('p', {code:'c',codeVerifier:'v'})`（缓存 old-rt）；
  - `const callback = internals.refreshCallbacks.get('p'); const cbRes = await callback('old-rt'); expect(cbRes.refreshToken).toBe('old-rt');`（当前 '' 失败）；注意 callback 返回包含 accessToken/refreshToken/expiresAt/tokenType/scopes；
  - 重新 authorize 或 cacheToken old-rt 保证缓存 refreshToken old-rt；`const refreshed = await service.refreshToken('p'); expect(refreshed.refreshToken).toBe('old-rt'); expect(manager.getCachedToken('p')?.refreshToken).toBe('old-rt'); expect((await storage.loadToken('p'))?.refreshToken).toBe('old-rt');`（当前空串失败）；
  - 另一个测试/同一 provider 切换 refresh 返回 'new-rt' 时覆盖为 'new-rt'；
  - 既有 oauthTokenLifecycle / oauthServiceRefreshTokenRestore / oauthServiceAutoRefreshScopePreserve / OAuth 测试回归。
- [ ] **Step 2: 验证失败**：refreshToken 变 ''。
- [ ] **Step 3: 最小实现**：回调与手动合并回退。
- [ ] **Step 4: 验证通过**：新测试 + OAuth 回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 刷新响应缺 refresh_token ⇒ 保留旧 refreshToken（缓存/返回值/持久化）；带新值覆盖；
- getToken 已有回退/scopes 合并逻辑不变；既有测试全部通过。

## Review Focus

- 回调 fallback 顺序：新值 → 缓存旧值 → 入参 refreshToken；
- 手动 refresh 使用 existingToken.refreshToken（缓存或磁盘加载）；
- 测试 provider refreshToken 字段用 ''（类型 string）避免 TS 报错；清理回调/storage；
- 不改变 TokenManager 缓存 key/调度。
