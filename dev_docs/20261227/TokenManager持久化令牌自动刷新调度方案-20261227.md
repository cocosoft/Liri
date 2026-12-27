# TokenManager 持久化令牌自动刷新调度方案

- Issue: [#1231](https://github.com/cocosoft/Liri/issues/1231) `[security][auth] TokenManager.loadTokenFromStorage/setProviderRefreshCallback 不同步调度自动刷新，重启/延迟注册后后台刷新失效（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/oauth/services/TokenManager.ts`、`app/tests/oauth/tokenManagerAutoRefreshScheduling.test.ts`（新增）

## 目标

loadTokenFromStorage 缓存未过期 token 后若已有 provider/wildcard 回调则调度自动刷新；setProviderRefreshCallback 对已缓存 token 补调度（特定 key 或 wildcard 对所有无专属回调的缓存 token）；clearAllTokens 清调度。

**Files:**
- Modify: `packages/infra/src/oauth/services/TokenManager.ts`
- Test: 新建 `app/tests/oauth/tokenManagerAutoRefreshScheduling.test.ts`

**Interfaces:**
- `loadTokenFromStorage`：`this.tokenCache.set(serverKey, cached)` 后：
  ```ts
  const refreshFn =
    this.refreshCallbacks.get(serverKey) ?? this.refreshCallbacks.get('*');
  if (refreshFn) {
    this.scheduleAutoRefresh(serverKey, cached, refreshFn);
  }
  ```
- `setProviderRefreshCallback(serverKey, callback)`：
  ```ts
  this.refreshCallbacks.set(serverKey, callback);
  if (serverKey === '*') {
    for (const [key, token] of this.tokenCache) {
      if (!this.refreshCallbacks.has(key)) {
        this.scheduleAutoRefresh(key, token, callback);
      }
    }
  } else {
    const token = this.tokenCache.get(serverKey);
    if (token) {
      this.scheduleAutoRefresh(serverKey, token, callback);
    }
  }
  ```
  - 注意 `refreshCallbacks.has(key)` 在 wildcard 分支中 key 为具体 token key，不会等于 '*'（除 token key '*' 本身），语义为“无专属回调”；若 token key 正好 '*' 忽略即可。
  - scheduleAutoRefresh 对 refreshTime<=0 会跳过调度（保持）。

**Steps:**
- [ ] **Step 1: 写失败测试**（临时 storage + env；替换 storage；afterEach 恢复/cleanup）：
  - token expiresAt = Date.now() + 60*60*1000（大于默认 5min buffer，refreshTime>0）；
  - 场景1：先 `manager.setProviderRefreshCallback('p', cb)`，再 `await manager.loadTokenFromStorage('p')` ⇒ `manager.getStatus().scheduledRefreshes === 1`（当前 0 失败）；
  - 场景2：先 `manager.loadTokenFromStorage('p')`（无回调无调度），再 `manager.setProviderRefreshCallback('p', cb2)` ⇒ scheduledRefreshes === 1（当前 0 失败）；
  - 场景3：clearAllTokens 后 scheduledRefreshes === 0；wildcard 场景（可选）：先 load token，再 setProviderRefreshCallback('*', cb) ⇒ 调度 1；
  - 既有 tokenManager/OAuth 测试回归。
- [ ] **Step 2: 验证失败**：scheduledRefreshes 为 0。
- [ ] **Step 3: 最小实现**：load 与 set 调度。
- [ ] **Step 4: 验证通过**：新测试 + tokenManagerRefreshFailure/tokenManagerGetTokenPersistedRestore/oauthTokenLifecycle 回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 两种注册顺序（先回调后加载 / 先加载后回调）均产生 1 个活跃调度；wildcard 补调度；clear/clearAll 清空；
- 已进入刷新窗口/过期 token 不调度（避免递归）；既有测试全部通过。

## Review Focus

- 与 #1233 同文件合并：getToken 懒加载会触发 loadTokenFromStorage，若已有回调会按预期调度 timer（测试清理 clearAllTokens/storage 恢复）；
- setProviderRefreshCallback 为 deprecated API 但 OAuthService.registerProvider 仍使用；兼容原行为；
- scheduler 使用 unref timer 不阻塞进程；
- 测试断言 getStatus().scheduledRefreshes，无需真实等待刷新。
