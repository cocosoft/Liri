# OAuthService 未注册 Provider 撤销清理方案

- Issue: [#1596](https://github.com/cocosoft/Liri/issues/1596) `[security][auth] OAuthService.revokeToken 在 provider 未注册时抛错并保留持久化令牌，CLI 指定 provider 登出无法清理残留（P2）`
- 日期：2026-12-28
- 关联文件：`packages/infra/src/oauth/services/OAuthService.ts`、`app/tests/oauth/oauthServiceRevokeUnregistered.test.ts`（新增）

## 目标

provider 未注册时 revokeToken 仅告警并执行本地 TokenManager 撤销/删除，不抛错；已注册 provider 远端撤销 + 本地清理保持；getToken/authorize/refresh 未注册抛错保持。

**Files:**
- Modify: `packages/infra/src/oauth/services/OAuthService.ts`
- Test: 新建 `app/tests/oauth/oauthServiceRevokeUnregistered.test.ts`

**Interfaces:**
- `revokeToken(providerId)`：
  ```ts
  async revokeToken(providerId: string): Promise<void> {
    const provider = this.providers.get(providerId);
    if (!provider) {
      logger.warn(
        `OAuth provider not registered: ${providerId}, performing local token cleanup only`
      );
    }
    await this.tokenManager.revokeToken(providerId);
    logger.info(`Token revoked for provider: ${providerId}`);
  }
  ```
  - 无 provider 时 tokenManager 无 revokeCallback（未注册），但会加载持久化令牌/删除磁盘/清缓存与调度（#1147）。

**Steps:**
- [x] **Step 1: 写失败测试**（临时 storage 替换 TokenManager 私有 storage + OAUTH_ENCRYPTION_KEY；afterEach 恢复）：
  - 预写 storage 'p' token；manager.clearAllTokens()；new OAuthService() 不注册 p；
  - `await service.revokeToken('p')` 不抛（当前抛 AppError 失败）；等待/直接 `await storage.loadToken('p')` === null；缓存清除；
  - 未注册 provider 的 getToken/refreshToken 仍抛 not registered（可断言）。
  - 已注册 provider revoke 透传由既有 oauthTokenLifecycle 回归。
- [x] **Step 2: 验证失败**：revokeToken 抛错且 token 残留。
- [x] **Step 3: 最小实现**：未注册仅 warn 并继续 tokenManager.revokeToken。
- [x] **Step 4: 验证通过**：新测试 + oauthTokenLifecycle / oauthRevokeEmptyToken / tokenManagerRevokePersistedRemote / OAuth 回归。
- [x] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 未注册 provider revokeToken 不抛并清理本地缓存/持久化令牌；
- 已注册 provider 行为不变；getToken/authorize/refresh 未注册抛错不变；
- 既有 OAuth 测试全部通过。

## Review Focus

- 未注册 warn 不含 token/secret；
- tokenManager.revokeToken 会尝试 loadTokenFromStorage（未注册无回调）后删除本地；若加载失败仍删除磁盘（TokenManager 容错保持）；
- 测试替换/恢复私有 storage；
- 不改变 revokeAll/CLI 其他分支。
