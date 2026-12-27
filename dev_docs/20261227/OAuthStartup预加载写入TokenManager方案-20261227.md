# OAuthStartup 预加载写入 TokenManager 方案

- Issue: [#1105](https://github.com/cocosoft/Liri/issues/1105) `[bug][auth] OAuthStartupManager.loadTokens 仅读取计数未写入 TokenManager 缓存，启动预加载不生效（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/oauth/services/TokenManager.ts`、`packages/infra/src/oauth/services/OAuthStartup.ts`、`app/tests/oauth/oauthStartupPrefetch.test.ts`（新增）

## 目标

启动预加载真正写入 TokenManager 缓存并返回加载数量；禁用 prefetch/无 token 返回 0；失败容错；与 #1104 的按 key 加载能力兼容。

## 方案

### Task 1（TDD）：loadTokensFromStorage 返回数量并供 Startup 复用

**Files:**
- Modify: `packages/infra/src/oauth/services/TokenManager.ts`
- Modify: `packages/infra/src/oauth/services/OAuthStartup.ts`
- Test: 新建 `app/tests/oauth/oauthStartupPrefetch.test.ts`

**Interfaces:**
- `TokenManager.loadTokensFromStorage(): Promise<number>`：
  - 逐 key 调用（可复用 #1104 的 `loadTokenFromStorage(key)` 或保持等价逻辑）并统计加载成功数；
  - 整体 try/catch 保留（listKeys 失败/错误记录并返回已加载数/0），不抛；
  - 行为：把 token 写入 `tokenCache`（与现有实现一致）。
- `OAuthStartupManager.loadTokens`：
  ```ts
  if (!this.config.enablePrefetch) { ... return 0; }
  try {
    return await TokenManager.getInstance().loadTokensFromStorage();
  } catch (error) {
    logger.warn('Failed to preload OAuth tokens:', error);
    return 0;
  }
  ```
  - 不再自行重复 storage 读取计数；确保加载入 TokenManager 缓存；保留 prefetch 结果装载数量。
  - need import TokenManager。

**Steps:**
- [ ] **Step 1: 写失败测试**（临时 storage 同时替换 TokenManager 与 OAuthStartupManager 私有 storage；afterEach 恢复，清理缓存/环境）：
  - 预写 storage 两个 token（一个未过期、一个过期）或一个未过期；manager.clearAllTokens()；
  - `const startup = new OAuthStartupManager({ enablePrefetch: true, enableApiPreconnect: false }); (startup as any).storage = storage;`
  - `const result = await startup.prefetch();` 期望 `result.tokensLoaded === 1` 且 `TokenManager.getInstance().getCachedToken(key)` 存在（当前 tokensLoaded=1 但缓存 undefined 失败）；
  - `enablePrefetch:false` ⇒ tokensLoaded 0 且不写缓存；空 storage ⇒ 0；
  - 既有 TokenManager/OAuth 测试通过（loadTokensFromStorage 返回值兼容）。
- [ ] **Step 2: 验证失败**：缓存未写入。
- [ ] **Step 3: 最小实现**：loadTokensFromStorage 计数 + Startup 复用。
- [ ] **Step 4: 验证通过**：新测试 + OAuth/TokenManager 回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- prefetch 后 TokenManager 缓存包含加载的未过期 token 且返回数量正确；
- 禁用 prefetch/空目录/错误目录容错返回 0；
- 既有 TokenManager/OAuth 测试全部通过。

## Review Focus

- loadTokensFromStorage 返回值不影响现有调用方（无调用方/忽略返回值安全）；
- Startup 私有 storage 在测试中替换，生产继续使用默认 storage；TokenManager 实例 storage 与其一致（同目录）；
- 错误不抛（OAuthStartup 结果 prefetchSuccess 语义：loadTokens 内部 catch 返回 0 视为 fulfilled；保持现状）；
- 不重复写双份持久化。
