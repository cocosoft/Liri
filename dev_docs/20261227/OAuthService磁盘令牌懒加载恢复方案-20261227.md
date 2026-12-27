# OAuthService 磁盘令牌懒加载恢复方案

- Issue: [#1129](https://github.com/cocosoft/Liri/issues/1129) `[security][auth] OAuthService.getToken 启动后未从持久化存储恢复令牌，重启后已授权 provider 返回 null（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/oauth/services/OAuthService.ts`、`app/tests/oauth/oauthServicePersistedRestore.test.ts`（新增）

## 目标

OAuthService.getToken 在内存无缓存时从 TokenManager 持久化存储按 providerId 懒加载恢复，再走既有刷新/scope 校验；不触发不必要刷新，不抛加载错误。

## 方案

### Task 1（TDD）：getToken 懒加载

**Files:**
- Modify: `packages/infra/src/oauth/services/OAuthService.ts`
- Test: 新建 `app/tests/oauth/oauthServicePersistedRestore.test.ts`

**Interfaces:**
- `OAuthService.getToken`：
  ```ts
  let cached = this.tokenManager.getCachedToken(providerId);
  if (!cached) {
    cached = await this.tokenManager.loadTokenFromStorage(providerId);
  }
  if (!cached) return null;
  let token = cached;
  ... 原有 isExpiringSoon/refresh/scopes 逻辑不变 ...
  ```
  - loadTokenFromStorage 内部 catch 返回 undefined（不抛）；
  - 过期无 refresh 仍 `expiresAt <= Date.now() return null`；过期有 refresh 按原逻辑刷新；
  - 未过期有效 token 不触发 provider.refreshToken。

**Steps:**
- [x] **Step 1: 写失败测试**（临时 storage 替换 TokenManager 私有 storage + OAUTH_ENCRYPTION_KEY；afterEach 恢复）：
  - 预写 storage provider 'p' token `{accessToken:'disk-at',refreshToken:'disk-rt',expiresAt: Date.now()+3600_000,scopes:['read','write']}`；
  - manager.clearAllTokens()；new OAuthService；registerProvider('p', mockProvider)（refreshToken 计数/抛错，若被调用则失败）；
  - `await service.getToken('p', ['read'])` 非 null、accessToken 'disk-at'、scopes 保持、refresh 未被调用（当前 null 失败）；
  - 过期无 refresh token 磁盘 token ⇒ getToken 返回 null；过期有 refresh 且 mock refresh 返回新 token ⇒ 刷新成功（可选验证既有逻辑）；
- [x] **Step 2: 验证失败**：返回 null。
- [x] **Step 3: 最小实现**：getToken 懒加载。
- [x] **Step 4: 验证通过**：新测试 + oauthTokenLifecycle / oauthServiceRefreshScopePreserve / codexAuthProviderPersistence / OAuth 回归。
- [x] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 重启/缓存清空后 getToken 可从磁盘恢复有效 token 并保持 scope 校验语义；
- 不额外触发刷新；过期/无 refresh 行为保持；加载失败不抛；
- 既有 OAuth 测试全部通过。

## Review Focus

- 沿用 TokenManager.loadTokenFromStorage（#1104）的未过期缓存语义；
- 测试 mock provider refresh 抛错以证明未触发刷新；
- 替换/恢复私有 storage 与清理回调，避免单例污染；
- 不改变 listProviders/registerProvider 接口。
