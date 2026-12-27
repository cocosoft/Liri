# OAuthService.revokeAll 磁盘清理方案

- Issue: [#1016](https://github.com/cocosoft/Liri/issues/1016) `[security][oauth] OAuthService.revokeAll 在内存无缓存时提前返回，未清理磁盘-only 持久化令牌（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/oauth/services/OAuthService.ts`、`app/tests/oauth/oauthServiceRevokeAllDisk.test.ts`（新增）

## 目标

OAuthService.revokeAll 始终委托 TokenManager.revokeAll（含磁盘清理），不再因内存为空提前返回。

## 方案

### Task 1（TDD）：移除早退

**Files:**
- Modify: `packages/infra/src/oauth/services/OAuthService.ts`
- Test: 新建 `app/tests/oauth/oauthServiceRevokeAllDisk.test.ts`

**Interfaces:**
- `revokeAll()`：
  ```ts
  async revokeAll(): Promise<void> {
    const activeKeys = this.tokenManager.listServerKeys();
    await this.tokenManager.revokeAll();
    logger.info(
      `Revoked all tokens (active cached: ${activeKeys.length}, persisted cleanup included)`
    );
  }
  ```

**Steps:**
- [ ] **Step 1: 写失败测试**（临时目录 + OAUTH_ENCRYPTION_KEY；TokenManager 私有 storage 替换为临时 createOAuthStorage，afterEach 恢复）：
  - `await storage.saveToken('disk-only', validToken)`；`manager.clearAllTokens()`；
  - `const service = new OAuthService(); await service.revokeAll();` ⇒ `await storage.loadToken('disk-only')` 为 null（当前 OAuthService 早退残留 → 失败）；
  - 内存 token 场景：cacheToken('mem', token) + revokeCallback 注册（经 manager 私有 revokeCallbacks）后 service.revokeAll() ⇒ token 清理且回调触发（可选断言）；
  - 既有 oauthTokenLifecycle / tokenManagerRevokeAllDisk 回归。
- [ ] **Step 2: 验证失败**：磁盘-only token 残留。
- [ ] **Step 3: 最小实现**：移除 early return。
- [ ] **Step 4: 验证通过**：新测试 + OAuth/TokenManager 回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 内存为空时 OAuthService.revokeAll 仍执行底层清理并清除磁盘令牌；
- 内存 token 撤销/回调行为保持；
- 既有 OAuth 测试全部通过。

## Review Focus

- 依赖 TokenManager.revokeAll #920 行为，不重复实现磁盘清理；
- 测试注入/恢复私有 storage 与回调，避免跨测试污染；
- 日志不包含 token；
- 空存储 revokeAll 正常返回。
