# OAuthService.refreshToken 磁盘恢复方案

- Issue: [#1196](https://github.com/cocosoft/Liri/issues/1196) `[security][auth] OAuthService.refreshToken 未懒加载持久化令牌，重启后直接手动刷新报 No token found to refresh（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/oauth/services/OAuthService.ts`、`app/tests/oauth/oauthServiceRefreshTokenRestore.test.ts`（新增）

## 目标

refreshToken 内存无缓存时按 providerId 从磁盘加载持久化 token 再刷新；仍无才抛既有错误；缓存/持久化更新保持。

## 方案

### Task 1（TDD）：refreshToken 懒加载

**Files:**
- Modify: `packages/infra/src/oauth/services/OAuthService.ts`
- Test: 新建 `app/tests/oauth/oauthServiceRefreshTokenRestore.test.ts`

**Interfaces:**
- `refreshToken(providerId)`：
  ```ts
  let existingToken = this.tokenManager.getCachedToken(providerId);
  if (!existingToken) {
    existingToken = await this.tokenManager.loadTokenFromStorage(providerId);
  }
  if (!existingToken) {
    throw new AppError('No token found to refresh', ...);
  }
  ```
  后续 provider.refreshToken → nextScopes 合并（#1033）→ cacheToken → 返回 mergedToken 保持。

**Steps:**
- [ ] **Step 1: 写失败测试**（临时 storage + env；替换 TokenManager 私有 storage）：
  - 预写 storage 'p' token `{accessToken:'disk-at',refreshToken:'disk-rt',expiresAt: Date.now()+...,scopes:['read','write']}`；clearAllTokens；
  - new OAuthService；mock provider（refreshToken 返回 `{accessToken:'new-at',refreshToken:'new-rt',expiresAt: Date.now()+...,scopes:[]}`）；
  - registerProvider('p', provider)；`const refreshed = await service.refreshToken('p')` 期望 accessToken 'new-at'、refreshToken 'new-rt'、scopes 保留 ['read','write']（当前抛 No token found 失败）；缓存更新且 storage.loadToken('p') accessToken 'new-at'；
  - 无缓存/无磁盘令牌时仍抛 No token found to refresh；
  - 清理回调/storage。
- [ ] **Step 2: 验证失败**：抛错。
- [ ] **Step 3: 最小实现**：refreshToken 懒加载。
- [ ] **Step 4: 验证通过**：新测试 + oauthServicePersistedRestore / oauthServiceRefreshScopePreserve / oauthTokenLifecycle / OAuth 回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 重启/缓存清空后 refreshToken 能读取持久化令牌并刷新，缓存/持久化更新；
- 无令牌错误文案保持；既有 scopes 合并/失败行为保持；
- 既有 OAuth 测试全部通过。

## Review Focus

- loadTokenFromStorage 返回过期 token 也可刷新（若 refreshToken 存在）保持既有语义；
- 错误抛出条件顺序不改变；
- 测试替换/恢复私有 storage 与清理回调；
- 不影响 getToken/authorize。
