# OAuthService 自动刷新回调 scopes 保留方案

- Issue: [#1195](https://github.com/cocosoft/Liri/issues/1195) `[security][oauth] OAuthService.registerProvider 自动刷新回调以空数组覆盖 cached scopes，定时刷新后 scope 校验失败（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/oauth/services/OAuthService.ts`、`app/tests/oauth/oauthServiceAutoRefreshScopePreserve.test.ts`（新增）

## 目标

registerProvider 注册给 TokenManager 的刷新回调在 provider 返回空/缺失 scopes 时保留已有缓存 scopes；非空覆盖；与 #1033 手动/getToken 路径一致。

## 方案

### Task 1（TDD）：回调按缓存保留 scopes

**Files:**
- Modify: `packages/infra/src/oauth/services/OAuthService.ts`
- Test: 新建 `app/tests/oauth/oauthServiceAutoRefreshScopePreserve.test.ts`

**Interfaces:**
- `registerProvider` 刷新回调：
  ```ts
  this.tokenManager.setProviderRefreshCallback(
    providerId,
    async (refreshToken: string) => {
      const existingToken = this.tokenManager.getCachedToken(providerId);
      const newToken = await provider.refreshToken(refreshToken);
      const scopes =
        newToken.scopes && newToken.scopes.length > 0
          ? newToken.scopes
          : (existingToken?.scopes ?? []);
      return {
        accessToken: newToken.accessToken,
        refreshToken: newToken.refreshToken,
        expiresAt: newToken.expiresAt,
        tokenType: newToken.tokenType,
        scopes,
      };
    }
  );
  ```

**Steps:**
- [x] **Step 1: 写失败测试**（临时 storage 替换 TokenManager 私有 storage；mock provider refreshToken 返回 scopes [] / undefined）：
  - `const service = new OAuthService(); service.registerProvider('p', provider);`
  - `await manager.cacheToken('p', {accessToken:'old',refreshToken:'old-rt',expiresAt:...,scopes:['read','write']});`
  - 通过 TokenManager 私有 `refreshCallbacks.get('p')` 调用回调（传入 'old-rt'）⇒ 返回 scopes ['read','write']（当前 [] / undefined 失败）；
  - 另 mock provider scopes ['read','admin'] ⇒ 返回覆盖值；清理回调/storage。
- [x] **Step 2: 验证失败**：scopes 为空。
- [x] **Step 3: 最小实现**：回调合并 existing scopes。
- [x] **Step 4: 验证通过**：新测试 + oauthServiceRefreshScopePreserve / oauthServiceRefreshTokenRestore(若同轮新增) / oauthTokenLifecycle / OAuth 回归。
- [x] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 自动/401 刷新回调缺 scope 时保留已有缓存 scopes；非空覆盖；
- 返回 CachedToken 字段完整；既有测试通过。

## Review Focus

- existingToken 在 await provider.refreshToken 前读取（避免刷新期间缓存变化影响）；
- empty array 与 undefined 均回退；fallback 无旧 scopes 时 []；
- 测试恢复回调/storage；
- 不改变 registerProvider 的 revoke 回调与 providers Map。
