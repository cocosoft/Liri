# TokenManager getCachedToken 引用隔离方案

- Issue: [#1609](https://github.com/cocosoft/Liri/issues/1609) `[security][oauth] TokenManager.getCachedToken 返回内部 CachedToken 引用（scopes 数组共享），调用方可篡改缓存令牌与授权范围（P2）`
- 日期：2026-12-28
- 关联文件：`packages/infra/src/oauth/services/TokenManager.ts`、`app/tests/oauth/tokenManagerCachedTokenImmutability.test.ts`（新增）

## 目标

getCachedToken 返回浅拷贝 CachedToken 且 scopes 数组拷贝；内部缓存不被调用方修改；既有内部逻辑行为不变。

**Files:**
- Modify: `packages/infra/src/oauth/services/TokenManager.ts`
- Test: 新建 `app/tests/oauth/tokenManagerCachedTokenImmutability.test.ts`

**Interfaces:**
- `getCachedToken`：
  ```ts
  getCachedToken(serverKey: string): CachedToken | undefined {
    const token = this.tokenCache.get(serverKey);
    if (!token) return undefined;
    return {
      ...token,
      ...(token.scopes ? { scopes: [...token.scopes] } : {}),
    };
  }
  ```
  - 其他可选字段（tokenType/subscriptionType/rateLimitTier）通过浅拷贝保留；
  - 内部所有 `this.tokenCache.get(...)` 读取保持原实现（getToken/refresh/401/revoke/缓存命中检查等），不受返回副本影响。

**Steps:**
- [ ] **Step 1: 写失败测试**（临时 storage 替换 TokenManager 私有 storage；afterEach 恢复）：
  - `await manager.cacheToken('p', {accessToken:'at',refreshToken:'rt',expiresAt: future, scopes:['read','write']})`；
  - `const cached = manager.getCachedToken('p')!; cached.accessToken='evil'; cached.expiresAt=1; cached.scopes?.push('admin');`
  - 重新 `getCachedToken('p')` 断言 accessToken 'at'、expiresAt future、scopes ['read','write']（当前被污染失败）；
  - 断言 `manager.getToken('p', async()=>{throw new Error('no-refresh')})` 返回 'at'（有效缓存不被篡改）；
  - 无缓存 key 返回 undefined。
- [ ] **Step 2: 验证失败**：缓存被修改。
- [ ] **Step 3: 最小实现**：返回浅拷贝 + scopes 拷贝。
- [ ] **Step 4: 验证通过**：新测试 + tokenManagerGetTokenPersistedRestore / tokenManagerAutoRefreshScheduling / oauthServiceTokenImmutability / TokenManager/OAuth 回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 修改 getCachedToken 返回值不影响内部缓存、getToken、持久化；
- 无缓存返回 undefined；可选字段保留；既有 OAuth 测试全部通过。

## Review Focus

- 空 scopes 数组 `[]` 为 truthy 会拷贝为 []；undefined 保持不添加字段；
- 调用方仍不能通过返回值修改内部对象；
- 测试临时 storage 注入/恢复、manager.clearAllTokens 清理；
- 不改变 TokenManager 其他 public API。
