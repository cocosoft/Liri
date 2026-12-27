# OAuthService 刷新 scopes 保留方案

- Issue: [#1033](https://github.com/cocosoft/Liri/issues/1033) `[security][oauth] OAuthService.getToken/refreshToken 刷新响应缺少 scope 时以空数组覆盖缓存 scopes，scope 校验失败返回 null（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/oauth/services/OAuthService.ts`、`app/tests/oauth/oauthServiceRefreshScopePreserve.test.ts`（新增）

## 目标

刷新响应 scopes 缺失或空数组时保留现有 token 的 scopes；非空 scopes 正常覆盖；缓存/返回/持久化一致。

## 方案

### Task 1（TDD）：合并 scopes

**Files:**
- Modify: `packages/infra/src/oauth/services/OAuthService.ts`
- Test: 新建 `app/tests/oauth/oauthServiceRefreshScopePreserve.test.ts`

**Interfaces:**
- `getToken` 自动刷新：
  ```ts
  const nextScopes =
    refreshed.scopes && refreshed.scopes.length > 0
      ? refreshed.scopes
      : cached.scopes;
  const next = {
    accessToken: refreshed.accessToken,
    refreshToken: refreshed.refreshToken || cached.refreshToken,
    expiresAt: refreshed.expiresAt,
    tokenType: refreshed.tokenType ?? cached.tokenType,
    scopes: nextScopes,
  };
  ```
- `refreshToken` 手动刷新：
  ```ts
  const nextScopes =
    newToken.scopes && newToken.scopes.length > 0
      ? newToken.scopes
      : existingToken.scopes;
  const mergedToken = { ...newToken, scopes: nextScopes };
  await this.tokenManager.cacheToken(providerId, {
    accessToken: mergedToken.accessToken,
    refreshToken: mergedToken.refreshToken,
    expiresAt: mergedToken.expiresAt,
    tokenType: mergedToken.tokenType,
    scopes: nextScopes,
  });
  return mergedToken;
  ```
  （非空 scopes 覆盖语义保持；缺失/undefined/[] 均保留旧 scopes。）

**Steps:**
- [ ] **Step 1: 写失败测试**（临时 storage 替换 TokenManager 私有 storage + OAUTH_ENCRYPTION_KEY；恢复 afterEach）：
  - mock OAuthProvider（registerProvider）：refreshToken 返回 `{accessToken:'new-at', refreshToken:'new-rt', expiresAt: Date.now()+3600_000, scopes: []}`（另测 scopes undefined）；
  - cacheToken('p', {accessToken:'old', refreshToken:'old-rt', expiresAt: Date.now()+30_000, scopes:['read','write']})（落在 5min 刷新窗口）；
  - `await service.getToken('p', ['read'])` 非 null 且 `scopes` 为 ['read','write']（当前返回 null 失败）；缓存中的 scopes 同样保留；
  - 手动 `await service.refreshToken('p')` 返回/缓存 scopes 保持 ['read','write']；
  - 刷新响应返回 ['read','write','admin'] 时正常覆盖为三者。
- [ ] **Step 2: 验证失败**：刷新后 scope 校验失败/缓存被清空。
- [ ] **Step 3: 最小实现**：两处合并 scopes。
- [ ] **Step 4: 验证通过**：新测试 + oauthTokenLifecycle / oauthServiceRevokeAllDisk / OAuth 回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 刷新响应缺 scope / [] 时保留旧 scopes，getToken(带 scope) 成功返回且缓存/持久化一致；
- 非空新 scopes 正常覆盖；刷新失败/缓存仍有效回退等既有行为保持；
- 既有 OAuth 测试全部通过。

## Review Focus

- 仅空/缺失回退，非空数组（即使比旧少）按 provider 明确下发覆盖；
- 不改变 hasRequiredScopes 语义；
- 测试 mock storage 临时注入/恢复、不访问真实数据目录；
- 日志/错误不泄露 token。
