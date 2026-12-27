# TokenManager.revokeAll 持久化令牌清理方案

- Issue: [#920](https://github.com/cocosoft/Liri/issues/920) `[security][oauth] TokenManager.revokeAll 仅遍历内存 tokenCache，未加载/损坏的持久化令牌不会被清理（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/oauth/services/TokenManager.ts`、`app/tests/oauth/tokenManagerRevokeAllDisk.test.ts`（新增）

## 目标

revokeAll 保留内存令牌逐个撤销（含远端回调）的同时，清理磁盘上全部令牌文件（含未加载/损坏），失败仅告警；最终内存/scheduler 清空。

## 方案

### Task 1（TDD）：追加 deleteAllTokens

**Files:**
- Modify: `packages/infra/src/oauth/services/TokenManager.ts`
- Test: 新建 `app/tests/oauth/tokenManagerRevokeAllDisk.test.ts`

**Interfaces:**
- `revokeAll()`：
  ```ts
  async revokeAll(): Promise<void> {
    const keys = Array.from(this.tokenCache.keys());
    for (const key of keys) {
      await this.revokeToken(key);
    }
    try {
      await this.storage.deleteAllTokens();
    } catch (err) {
      logger.warn(
        `Failed to delete persisted tokens during revokeAll: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    this.tokenCache.clear();
    this.refreshScheduler.clearAll();
    logger.info('All tokens revoked');
  }
  ```
- revokeToken 单 key 语义保持不变；deleteAllTokens 为 #532 实现（清理目录所有 `.token.enc`）。

**Steps:**
- [x] **Step 1: 写失败测试**：
  - 临时目录 + OAUTH_ENCRYPTION_KEY；`const storage = createOAuthStorage(tempDir)`；`const tm = TokenManager.getInstance()`；通过私有字段替换 `storage`（`(tm as any).storage = storage`）并 `clearAllTokens()`；`await storage.saveToken('disk-only', validToken)`（不加载到内存）；
  - 可选注册 `setRevokeCallback('mem-key', cb)` 并 `cacheToken('mem-key', token)` 验证回调被调用（注意 cacheToken 会写 storage；使用临时 storage 已替换）；
  - `await tm.revokeAll()`；断言 `await storage.loadToken('disk-only')` 为 null、`loadToken('mem-key')` 为 null、`tm.getCachedToken(...)` undefined；`captured.length`/cb 计数符合；
  - 当前 disk-only 文件残留 → 失败。
- [x] **Step 2: 验证失败**：磁盘-only 令牌仍在。
- [x] **Step 3: 最小实现**：revokeAll 追加 deleteAllTokens + warning 兜底。
- [x] **Step 4: 验证通过**：新测试 + tokenManagerRefresh / oauthStorageDeleteAll / OAuth 回归。
- [x] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- revokeAll 后磁盘所有 .token.enc 清理（含未加载/损坏）；内存/scheduler 清空；内存 token 远端撤销回调保持调用；
- 磁盘删除失败仅 warning 不阻断内存清理；
- 既有 TokenManager/OAuth 测试全部通过。

## Review Focus

- 测试使用临时 storage 私有注入并在 afterEach 恢复/清理，不影响全局真实目录；
- 不改变 revokeToken 单 key 行为；
- deleteAllTokens 失败不抛（revokeAll 语义尽力清理）；
- 记录日志不泄露 token。
