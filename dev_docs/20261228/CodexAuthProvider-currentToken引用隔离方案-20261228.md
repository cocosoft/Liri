# CodexAuthProvider currentToken 引用隔离方案

- Issue: [#1622](https://github.com/cocosoft/Liri/issues/1622) `[security][auth] CodexAuthProvider.getToken/storeToken 暴露并共享 currentToken 对象，调用方可篡改内存令牌（P2）`
- 日期：2026-12-28
- 关联文件：`app/src/ai/auth/CodexAuthProvider.ts`、`app/tests/oauth/codexAuthProviderImmutability.test.ts`（新增）

## 目标

getToken 返回 currentToken 副本；storeToken 复制入参后保存/缓存；调用方修改入参或返回值不影响内部 currentToken 与持久化。

**Files:**
- Modify: `app/src/ai/auth/CodexAuthProvider.ts`
- Test: 新建 `app/tests/oauth/codexAuthProviderImmutability.test.ts`

**Interfaces:**
- 私有 helper 可选：
  ```ts
  function copyCodexToken(token: CodexToken): CodexToken {
    return { ...token };
  }
  ```
- `getToken` 两处 return：`return { ...this.currentToken };`（不要返回引用）。
- `storeToken(token)`：
  ```ts
  const storedToken = { ...token };
  this.currentToken = storedToken;
  this.tokenManager.cacheToken(TOKEN_SERVER_KEY, {
    accessToken: storedToken.accessToken,
    refreshToken: storedToken.refreshToken ?? '',
    expiresAt: storedToken.expiresAt,
    tokenType: storedToken.tokenType ?? 'bearer',
  }).catch(...)
  ```
- getToken 内部设置 currentToken 时构造新对象已独立；返回副本。

**Steps:**
- [ ] **Step 1: 写失败测试**（临时 storage 替换 TokenManager 私有 storage；CodexAuthProvider 私有 currentToken 重置/清理；afterEach 恢复 storage/清理 root/env）：
  - `const input = {accessToken:'at',refreshToken:'rt',expiresAt: future, tokenType:'Bearer'}; provider.storeToken(input); input.accessToken='tampered'; input.expiresAt=1;`
  - `const got = await provider.getToken(); expect(got?.accessToken).toBe('at'); expect(got?.expiresAt).toBe(future);`（当前 input 被共享 → tampered/1 失败）
  - `got!.accessToken='evil'; got!.expiresAt=2; const again=await provider.getToken(); expect(again?.accessToken).toBe('at'); expect(again?.expiresAt).toBe(future);`（当前 getToken 返回内部引用 → 被改失败）
  - 清理当前 Provider singleton currentToken 设为 null、manager.clearAllTokens、storage restore。
- [ ] **Step 2: 验证失败**：入参/返回值污染。
- [ ] **Step 3: 最小实现**：storeToken 复制 + getToken 返回副本。
- [ ] **Step 4: 验证通过**：新测试 + codexAuthProviderPersistence / OAuth 回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 修改 storeToken 入参或 getToken 返回值不影响 currentToken/getToken 后续结果与持久化；
- 磁盘恢复/过期/clearToken 行为保持；
- 既有测试全部通过。

## Review Focus

- storeToken 先拷贝，异步 cacheToken 使用副本字段避免外部后续修改影响写入；
- getToken 两处返回都拷贝；
- 测试通过 cast 重置 singleton currentToken/替换 storage 并清理；
- 不改变签名/缓存 key 'codex'。
