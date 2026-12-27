# TokenManager 撤销加载持久化令牌方案

- Issue: [#1147](https://github.com/cocosoft/Liri/issues/1147) `[security][oauth] TokenManager.revokeToken/revokeAll 在内存缓存为空时不加载持久化令牌，重启后登出仅删本地不撤销远端令牌（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/oauth/services/TokenManager.ts`、`app/tests/oauth/tokenManagerRevokePersistedRemote.test.ts`（新增）

## 目标

缓存为空时 revokeToken 从持久化加载 token 再调用远端撤销回调；revokeAll 覆盖磁盘-only key 逐个撤销并保留 deleteAllTokens 兜底。

## 方案

### Task 1（TDD）：撤销前加载持久化 token

**Files:**
- Modify: `packages/infra/src/oauth/services/TokenManager.ts`
- Test: 新建 `app/tests/oauth/tokenManagerRevokePersistedRemote.test.ts`

**Interfaces:**
- `revokeToken(serverKey)`：
  ```ts
  const revokeCb = this.revokeCallbacks.get(serverKey);
  let cached = this.tokenCache.get(serverKey);
  if (!cached) {
    cached = await this.loadTokenFromStorage(serverKey);
  }
  if (revokeCb) {
    try {
      await revokeCb(cached?.accessToken);
      logger.info(`Token revoked remotely for ${serverKey}`);
    } catch ...
  }
  try { await this.storage.deleteToken(serverKey); } catch ...
  this.tokenCache.delete(serverKey);
  this.refreshScheduler.clear(serverKey);
  ```
  note loadTokenFromStorage 返回含过期 CachedToken（仅未过期写缓存），因此过期 token 也能带 accessToken 给回调；加载失败返回 undefined。
- `revokeAll()`：
  ```ts
  const keys = new Set<string>(this.tokenCache.keys());
  try {
    const storedKeys = await this.storage.listKeys();
    for (const key of storedKeys) keys.add(key);
  } catch (err) {
    logger.warn(`Failed to list persisted tokens during revokeAll: ...`);
  }
  for (const key of keys) {
    await this.revokeToken(key);
  }
  try { await this.storage.deleteAllTokens(); } catch (err) { logger.warn(...); }
  this.tokenCache.clear();
  this.refreshScheduler.clearAll();
  logger.info('All tokens revoked');
  ```
  → 磁盘-only token 也会走 revokeToken 加载并触发 revokeCallback（如果注册），之后 deleteAllTokens 兜底清理损坏/残留。

**Steps:**
- [ ] **Step 1: 写失败测试**（临时 storage 替换 TokenManager 私有 storage；afterEach 恢复；清理回调）：
  - 预写 disk token 'disk-key'（未过期，含 accessToken）；manager.clearAllTokens()；注册 `revokeCallbacks.set('disk-key', async (token)=>{ captured=token; })`；调用 `await manager.revokeToken('disk-key')` ⇒ captured 为持久化 accessToken（当前 undefined 失败，因缓存空）；storage.loadToken null；
  - 另预写 disk-only 'disk-two'；clearAllTokens；注册回调；`await manager.revokeAll()` ⇒ 回调收到 'disk-two' 的 accessToken（当前 keys 仅内存空 → 未调用/捕获 undefined 失败）；storage 清理；内存清空；
  - 既有 tokenManagerRevokeAllDisk / oauthServiceRevokeAllDisk / oauthTokenLifecycle 回归。
- [ ] **Step 2: 验证失败**：回调未收到/未调用。
- [ ] **Step 3: 最小实现**：revokeToken 加载 + revokeAll 合并 keys。
- [ ] **Step 4: 验证通过**：新测试 + TokenManager/OAuth 回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 内存为空时 revokeToken/revokeAll 能获取持久化 accessToken 调用注册的撤销回调；
- 无回调/加载失败/本地删除失败语义保持（不抛、清理继续）；
- 磁盘最终清理；既有 OAuth 测试全部通过。

## Review Focus

- loadTokenFromStorage 失败不抛（返回 undefined），不阻断本地删除；
- listKeys 失败仅 warn 不阻断内存撤销/deleteAllTokens；
- 测试注册的回调在 finally 删除，storage 恢复；
- 不改变 revokeCallbacks 调用约定（accessToken 可 undefined 兜底）。
