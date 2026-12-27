# OAuthService 与 CLI 持久化令牌状态加载方案

- Issue: [#1172](https://github.com/cocosoft/Liri/issues/1172) `[security][auth] CLI auth status/list/refresh 重启后未加载持久化 OAuth 令牌，误报未授权/跳过刷新（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/oauth/services/OAuthService.ts`、`app/src/cli/handlers/authHandler.ts`、`app/tests/oauth/oauthServicePersistedStatus.test.ts`（新增）

## 目标

OAuthService 暴露 loadPersistedTokens；CLI status/list/refresh 读取状态前加载持久化令牌；不因加载异常阻断展示。

## 方案

### Task 1（TDD）：loadPersistedTokens + CLI 接线

**Files:**
- Modify: `packages/infra/src/oauth/services/OAuthService.ts`
- Modify: `app/src/cli/handlers/authHandler.ts`
- Test: 新建 `app/tests/oauth/oauthServicePersistedStatus.test.ts`

**Interfaces:**
- `OAuthService`：
  ```ts
  async loadPersistedTokens(): Promise<number> {
    return this.tokenManager.loadTokensFromStorage();
  }
  ```
- CLI `AuthHandler.handleStatus/handleList/handleRefresh` 开头（读取 providers 后）：
  ```ts
  try {
    await oauthService.loadPersistedTokens();
  } catch (error) {
    logger.warn('加载持久化 OAuth 令牌失败，继续展示内存状态', { error });
  }
  ```
  （loadTokensFromStorage 本身容错不抛；此 try 兜底）

**Steps:**
- [x] **Step 1: 写失败测试**（临时 storage 替换 TokenManager 私有 storage + OAUTH_ENCRYPTION_KEY；afterEach 恢复）：
  - 预写 storage provider 'p' 未过期 token；manager.clearAllTokens()；`const service = new OAuthService();`
  - 调用 `await service.loadPersistedTokens()`（当前方法不存在失败/无法加载），随后 `service.getTokenStatus('p')` exists true 且 `listAuthorizedProviders` 含 'p'；
  - 检查 AuthHandler 源码包含 `loadPersistedTokens()`（至少 handleStatus/List/Refresh 接线；可用读文件断言）或通过行为测试；当前不含 → 失败；
  - 既有 OAuth/CLI auth 测试不回归。
- [x] **Step 2: 验证失败**：状态仍 false/方法缺失。
- [x] **Step 3: 最小实现**：OAuthService 方法 + CLI 三处 await。
- [x] **Step 4: 验证通过**：新测试 + oauthServicePersistedRestore / oauthTokenLifecycle / 认证回归。
- [x] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 重启/缓存清空后 loadPersistedTokens 将未过期磁盘令牌载入缓存，getTokenStatus/listAuthorizedProviders 正确反映；
- CLI status/list/refresh 读取状态前加载持久化令牌且加载异常不中断；
- 既有测试全部通过。

## Review Focus

- loadPersistedTokens 直接委托 TokenManager（返回加载数量；容错在 TokenManager 内部）；
- CLI 调用点仅三处状态/刷新入口，不改变本地/远程其他逻辑；
- 测试提供私有 storage 注入恢复，不访问真实目录；
- 源码接线断言路径正确。
