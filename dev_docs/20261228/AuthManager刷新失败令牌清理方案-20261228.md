# AuthManager 刷新失败令牌清理方案

- Issue: [#1640](https://github.com/cocosoft/Liri/issues/1640) `[security][auth] DefaultAuthManager.refreshOAuthTokens 达最大重试后仅清内存 oauthTokens，未清理 TokenManager default 缓存/持久化令牌（P2）`
- 日期：2026-12-28
- 关联文件：`packages/infra/src/system/auth/AuthManager.ts`、`app/tests/oauth/authManagerRefreshFailureCleanup.test.ts`（新增）

## 目标

refreshOAuthTokens 达到最大重试时清理 TokenManager 'default' 内存缓存与持久化令牌（best-effort），与 clearAuth 一致；原抛错/状态清理保持。

**Files:**
- Modify: `packages/infra/src/system/auth/AuthManager.ts`
- Test: 新建 `app/tests/oauth/authManagerRefreshFailureCleanup.test.ts`

**Interfaces:**
- max retries catch 分支（`this.refreshRetryCount >= this.MAX_REFRESH_RETRIES`）：
  ```ts
  logger.error('Max refresh retries reached, clearing tokens');
  this.oauthTokens = null;
  this.authConfig.oauth = null;
  this.clearRefreshTimer();
  this.tokenManager.clearToken('default');
  void this.tokenManager.revokeToken('default').catch((err) => {
    logger.warn(
      `Failed to delete persisted OAuth token after refresh retries: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  });
  throw new AppError(
    'Token refresh failed after maximum retries',
    ErrorCategory.PERMISSION,
    ErrorSeverity.CRITICAL
  );
  ```
  - 其余刷新成功/重试分支不变。

**Steps:**
- [x] **Step 1: 写失败测试**（临时 storage 替换 TokenManager 私有 storage + env；afterEach 恢复/cleanup）：
  - `const refreshSpy = spyOn(oauthService, 'refreshToken').mockRejectedValue(new Error('refresh failed'));`
  - `const auth = new DefaultAuthManager();` `auth.setOAuthTokens({accessToken:'at',refreshToken:'rt',expiresAt: Date.now()+1000, tokenType:'Bearer'})`（expiresAt 在 5min buffer 内，refreshIfNeeded 触发；scheduleTokenRefresh 无 timer）；
  - 等待 20ms 确保 cacheToken 持久化；置 `(auth as any).refreshRetryCount = 2`；
  - `await expect(auth.refreshIfNeeded()).rejects.toThrow('Token refresh failed after maximum retries');`
  - 等待 20ms；断言 `manager.getCachedToken('default')` undefined（当前残留失败）、`await storage.loadToken('default')` null（当前失败）、`await auth.getOAuthTokens()` null、auth.isAuthenticated false；
  - cleanup spy.restore; auth.clearAuth? already cleared; manager.clearAllTokens; storage restore; rm root/env。
- [x] **Step 2: 验证失败**：缓存/磁盘残留。
- [x] **Step 3: 最小实现**：max 分支追加 clearToken + revokeToken。
- [x] **Step 4: 验证通过**：新测试 + authManagerClearAuthTokenCleanup / authManagerCredentialImmutability / OAuth 回归。
- [x] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 最大重试失败后 TokenManager default 内存清空、持久化最终删除，AuthManager oauthTokens/authConfig 清除且 isAuthenticated false；
- 原抛 AppError 保持；clearAuth/正常刷新/重试行为不变；
- 既有测试全部通过。

## Review Focus

- private refreshRetryCount 通过 cast 设置到 2，使本次失败即达到 3；spyOn oauthService.refreshToken 避免依赖 provider 'core' 注册状态；
- clearToken 同步清缓存，revokeToken best-effort 删磁盘（失败 warn）；
- 测试恢复 spy/storage；
- 日志不含 token。
