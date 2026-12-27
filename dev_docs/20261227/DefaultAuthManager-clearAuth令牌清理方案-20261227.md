# DefaultAuthManager.clearAuth 令牌清理方案

- Issue: [#1086](https://github.com/cocosoft/Liri/issues/1086) `[security][auth] DefaultAuthManager.clearAuth 仅清本地字段，未清除 TokenManager 缓存/持久化 OAuth 令牌（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/system/auth/AuthManager.ts`、`app/tests/oauth/authManagerClearAuthTokenCleanup.test.ts`（新增）

## 目标

clearAuth 同时清理 TokenManager `default` 令牌缓存与持久化；内存立即清空，磁盘 best-effort 删除；字段/timer 清理保持。

## 方案

### Task 1（TDD）：clearAuth 清理 TokenManager

**Files:**
- Modify: `packages/infra/src/system/auth/AuthManager.ts`
- Test: 新建 `app/tests/oauth/authManagerClearAuthTokenCleanup.test.ts`

**Interfaces:**
- `clearAuth()`：
  ```ts
  clearAuth(): void {
    this.clearRefreshTimer();
    this.apiKey = null;
    this.oauthTokens = null;
    this.cloudCredentials.clear();
    this.refreshRetryCount = 0;
    this.tokenManager.clearToken('default');
    void this.tokenManager.revokeToken('default').catch((err) => {
      logger.warn(
        `Failed to delete persisted OAuth token during clearAuth: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    });
  }
  ```
  - clearToken 同步清内存缓存/刷新调度；revokeToken 无 'default' 撤销回调（若有则 remote best-effort）随后删除持久化；失败仅 warn。

**Steps:**
- [x] **Step 1: 写失败测试**（临时目录 + OAUTH_ENCRYPTION_KEY；TokenManager 私有 storage 替换为临时 createOAuthStorage，afterEach 恢复）：
  - `const auth = new DefaultAuthManager();`
  - `auth.setOAuthTokens({accessToken:'at',refreshToken:'rt',expiresAt:Date.now()+3600_000,tokenType:'Bearer'})`（setOAuthTokens 异步 cache，等待约 20ms）；
  - 断言 `TokenManager.getInstance().getCachedToken('default')` 存在 且 `await storage.loadToken('default')` 非 null；
  - `auth.clearAuth();`
  - 立即断言 `getCachedToken('default')` 为 undefined（当前仍存在 → 失败）；
  - 等待约 20ms 后 `await storage.loadToken('default')` 为 null（当前残留）；
  - 断言 auth.getOAuthTokens() null / isAuthenticated false；清理恢复。
- [x] **Step 2: 验证失败**：TokenManager 缓存/磁盘残留。
- [x] **Step 3: 最小实现**：clearAuth 追加 clearToken + revokeToken。
- [x] **Step 4: 验证通过**：新测试 + AuthManager/认证/OAuth 回归。
- [x] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- clearAuth 后 TokenManager default 内存立即清除、持久化随后删除；
- apiKey/oauthTokens/cloudCredentials/refreshTimer/retryCount 清理保持；
- 删除失败仅 warn 不抛；既有测试通过。

## Review Focus

- clearToken 先清内存避免调用方立即读到；revokeToken 删除持久化；
- 测试临时 storage 注入/恢复，等待异步持久化/删除但不用固定长睡眠过大（20ms 足够本地存储）；
- 不改变 setOAuthTokens 缓存 key（'default'）；
- 日志不含 token。
