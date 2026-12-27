# CodexAuthProvider 令牌持久化恢复与清理方案

- Issue: [#1104](https://github.com/cocosoft/Liri/issues/1104) `[security][auth] CodexAuthProvider.getToken 未从磁盘恢复令牌且 clearToken 不清持久化令牌（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/oauth/services/TokenManager.ts`、`app/src/ai/auth/CodexAuthProvider.ts`、`app/tests/oauth/codexAuthProviderPersistence.test.ts`（新增）

## 目标

TokenManager 支持按 key 从持久化存储恢复 token；CodexAuthProvider getToken 恢复未过期磁盘令牌，clearToken 同时删除持久化。

## 方案

### Task 1（TDD）：loadTokenFromStorage + Codex 恢复/清理

**Files:**
- Modify: `packages/infra/src/oauth/services/TokenManager.ts`
- Modify: `app/src/ai/auth/CodexAuthProvider.ts`
- Test: 新建 `app/tests/oauth/codexAuthProviderPersistence.test.ts`

**Interfaces:**
- `TokenManager` 新增：
  ```ts
  async loadTokenFromStorage(
    serverKey: string
  ): Promise<CachedToken | undefined> {
    try {
      const token = await this.storage.loadToken(serverKey);
      if (!token) return undefined;
      const cached: CachedToken = {
        accessToken: token.accessToken,
        refreshToken: token.refreshToken,
        expiresAt: token.expiresAt,
        scopes: token.scopes || [],
        subscriptionType: token.subscriptionType,
        rateLimitTier: token.rateLimitTier,
      };
      this.tokenCache.set(serverKey, cached);
      return cached;
    } catch (error) {
      const e = error instanceof Error ? error : new Error(String(error));
      logger.error(`Failed to load token for ${serverKey} from storage:`, e);
      return undefined;
    }
  }
  ```
  - `loadTokensFromStorage` 可改为逐 key 使用该 helper（按需，见 #1105 方案统一实现返回数量，注意两 issue 合并时保持一致）。
- `CodexAuthProvider.getToken`：
  ```ts
  const cached = this.tokenManager.getCachedToken(TOKEN_SERVER_KEY);
  let token = cached;
  if (!token || token.expiresAt <= Date.now()) {
    const loaded = await this.tokenManager.loadTokenFromStorage(TOKEN_SERVER_KEY);
    token = loaded;
  }
  if (token && token.expiresAt > Date.now()) {
    this.currentToken = { accessToken: token.accessToken, refreshToken: token.refreshToken, expiresAt: token.expiresAt, tokenType: token.tokenType ?? 'bearer' };
    return this.currentToken;
  }
  ```
- `clearToken`：
  ```ts
  this.currentToken = null;
  this.tokenManager.clearToken(TOKEN_SERVER_KEY);
  void this.tokenManager.revokeToken(TOKEN_SERVER_KEY).catch((err) => {
    logger.warn('CodexAuthProvider · 清除持久化令牌失败', { error: (err as Error).message });
  });
  ```

**Steps:**
- [x] **Step 1: 写失败测试**（临时 storage 替换 TokenManager 私有 storage；重置 CodexAuthProvider 私有 currentToken；afterEach 恢复）：
  - 预写 storage 'codex' token（未过期），manager.clearAllTokens；`await CodexAuthProvider.getInstance().getToken()` 返回磁盘 accessToken（当前 null 失败）；
  - storeToken 后等待持久化，确认 storage.loadToken('codex') 非 null；clearToken ⇒ 内存 currentToken 清空、storage.loadToken 最终 null（当前残留）；
  - 过期磁盘 token getToken 返回 null（不返回过期凭据）。
- [x] **Step 2: 验证失败**：无法恢复/清理。
- [x] **Step 3: 最小实现**：loadTokenFromStorage + Codex 两处。
- [x] **Step 4: 验证通过**：新测试 + TokenManager/OAuth 回归。
- [x] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 磁盘持久化未过期 codex token 在重启/内存清空后自动恢复；过期 token 不返回；
- clearToken 内存立即清、磁盘最终删除（失败仅 warn）；
- 既有测试全部通过。

## Review Focus

- loadTokenFromStorage 只读取指定 key，失败不抛（与 loadTokensFromStorage 容错一致）；
- CodexAuthProvider 测试通过 cast 重置 currentToken/恢复 storage；
- 不改变 OAuthStorage 加密格式/文件布局；
- 清理/恢复异步时序用短等待但断言最终状态。
