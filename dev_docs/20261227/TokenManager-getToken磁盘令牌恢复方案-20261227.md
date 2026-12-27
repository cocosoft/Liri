# TokenManager.getToken 磁盘令牌恢复方案

- Issue: [#1233](https://github.com/cocosoft/Liri/issues/1233) `[security][auth] TokenManager.getToken 缓存为空时不加载持久化令牌，直接以空 refreshToken 刷新并在失败重试后删除持久化令牌（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/oauth/services/TokenManager.ts`、`app/tests/oauth/tokenManagerGetTokenPersistedRestore.test.ts`（新增）

## 目标

TokenManager.getToken 内存无缓存时先恢复持久化令牌再判断过期/刷新，避免空 refreshToken 刷新及失败删盘；有效磁盘 token 直接返回；过期磁盘 token 用其 refreshToken 刷新。

**Files:**
- Modify: `packages/infra/src/oauth/services/TokenManager.ts`
- Test: 新建 `app/tests/oauth/tokenManagerGetTokenPersistedRestore.test.ts`

**Interfaces:**
- `getToken`：
  ```ts
  async getToken(serverKey, refreshFn) {
    let cached = this.tokenCache.get(serverKey);
    if (!cached) {
      cached = await this.loadTokenFromStorage(serverKey);
    }
    if (cached && !this.isExpiringSoon(cached)) {
      logger.debug(`Using cached token for ${serverKey}`);
      return cached.accessToken;
    }
    logger.info(`Token for ${serverKey} is expiring soon, refreshing...`);
    return this.refreshTokenWithRetry(
      serverKey,
      cached?.refreshToken || '',
      refreshFn
    );
  }
  ```
  - 注意 loadTokenFromStorage 返回未过期 token 会写入缓存；过期 token 也会返回（但不写缓存）供刷新使用其 refreshToken；仍无则 refreshFn('') 保持初始获取语义；#1231 会在 loadTokenFromStorage 中追加自动刷新调度（同文件合并时保留该改动）。

**Steps:**
- [x] **Step 1: 写失败测试**（临时 storage 替换 TokenManager 私有 storage + OAUTH_ENCRYPTION_KEY；afterEach 恢复）：
  - 预写未过期 token 'p' accessToken 'disk-at'；clearAllTokens；`const token = await manager.getToken('p', async () => { refreshCalled++; return {...}; })` ⇒ token === 'disk-at' 且 refreshCalled === 0（当前 refreshCalled === 1 失败）；
  - 预写过期 token 'p-exp'（refreshToken 'disk-rt'）；clearAllTokens；回调捕获 refreshToken，返回新 token；`await manager.getToken('p-exp', cb)` ⇒ captured === 'disk-rt' 且返回新 accessToken（当前 captured '' 失败）；
  - 无磁盘记录时 getToken('new', cb) 仍调用 cb('') 返回其 token；既有 oauthTokenLifecycle/tokenManagerRefreshFailure 回归。
- [x] **Step 2: 验证失败**：有效磁盘仍触发刷新。
- [x] **Step 3: 最小实现**：getToken 懒加载。
- [x] **Step 4: 验证通过**：新测试 + TokenManager/OAuth/EnhancedOAuthClient 回归。
- [x] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 有效磁盘令牌 getToken 直接返回且不调用 refreshFn；
- 过期磁盘令牌使用持久化 refreshToken 刷新；无令牌初始获取保持；
- 既有测试全部通过。

## Review Focus

- loadTokenFromStorage 失败容错返回 undefined，不抛；
- 与 #1231 同文件调度改动兼容（load 后可能调度 timer，测试 finally clearAllTokens 清理）；
- 测试替换/恢复 storage、清理回调；
- 不改变 isExpiringSoon/refreshTokenWithRetry 重试清理语义。
