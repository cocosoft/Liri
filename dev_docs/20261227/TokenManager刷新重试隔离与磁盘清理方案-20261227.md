# TokenManager 刷新重试隔离与磁盘清理方案

- Issue: [#1034](https://github.com/cocosoft/Liri/issues/1034) `[security][oauth] TokenManager.refreshTokenWithRetry 共享全局重试计数且达上限仅清内存缓存，跨 key 提前清令牌/磁盘残留（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/oauth/services/TokenManager.ts`、`app/tests/oauth/tokenManagerRefreshFailure.test.ts`（新增）

## 目标

每次 refreshTokenWithRetry 调用使用本地 retryCount 独立计数；达最大重试时清内存同时删除持久化 token；不同 key/周期互不影响。

## 方案

### Task 1（TDD）：本地计数 + 磁盘清理

**Files:**
- Modify: `packages/infra/src/oauth/services/TokenManager.ts`
- Test: 新建 `app/tests/oauth/tokenManagerRefreshFailure.test.ts`

**Interfaces:**
- 移除 `private refreshRetryCount` 依赖（可保留字段但不再使用/删除引用）；
- `refreshTokenWithRetry(serverKey, refreshToken, refreshFn, retryCount = 0)`：
  ```ts
  try {
    const newToken = await refreshFn(refreshToken);
    await this.cacheToken(serverKey, newToken);
    logger.info(`Token refreshed successfully for ${serverKey}`);
    return newToken.accessToken;
  } catch (error) {
    const attempt = retryCount + 1;
    const e = error instanceof Error ? error : new Error(String(error));
    logger.error(
      `Token refresh failed for ${serverKey} (attempt ${attempt}/${this.config.maxRetries}):`,
      e
    );
    if (attempt >= this.config.maxRetries) {
      logger.error(
        `Max refresh retries reached for ${serverKey}, clearing token`
      );
      this.clearToken(serverKey);
      try {
        await this.storage.deleteToken(serverKey);
      } catch (err) {
        logger.warn(
          `Failed to delete persisted token for ${serverKey}: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
      throw new AppError(
        `Token refresh failed after ${this.config.maxRetries} retries`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }
    const delay = Math.min(
      this.config.retryBaseDelayMs * Math.pow(2, attempt),
      this.config.maxRetryDelayMs
    );
    logger.info(`Retrying token refresh in ${delay}ms`);
    await new Promise((resolve) => setTimeout(resolve, delay));
    return this.refreshTokenWithRetry(
      serverKey,
      refreshToken,
      refreshFn,
      attempt
    );
  }
  ```
- 成功路径不再重置全局字段（不存在共享状态）。

**Steps:**
- [x] **Step 1: 写失败测试**（临时 storage 替换 TokenManager 私有 storage；临时改 config 为 `{maxRetries:2, refreshBufferMs:5*60*1000, retryBaseDelayMs:1, maxRetryDelayMs:2}` 并在 afterEach 恢复原 config）：
  - cacheToken('a', expiresAt now+1000), getToken('a', rejectingFn) 计数 attemptsA；期望 rejects after 2 次 attempts 且 storage.loadToken('a') null（当前磁盘残留失败）；
  - cacheToken('b', expiresAt now+1000), getToken('b', rejectingFn) 计数 attemptsB；期望 2 次（当前因共享计数残留仅 1 次失败）；storage.loadToken('b') null；
  - 成功刷新路径（refreshFn 返回 new token）仍缓存/返回 accessToken；
  - 既有 tokenManagerRefresh / oauthTokenLifecycle 回归。
- [x] **Step 2: 验证失败**：B 提前失败/A 磁盘残留。
- [x] **Step 3: 最小实现**：本地计数 + deleteToken。
- [x] **Step 4: 验证通过**：新测试 + TokenManager/OAuthService/OAuth 回归。
- [x] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 两次独立刷新失败各按 maxRetries 尝试，不互相影响；
- 达上限后内存与持久化 token 均清理（清理失败仅 warn），抛既有 AppError；
- 刷新成功/重试延迟/缓存行为保持；既有 OAuth 测试全部通过。

## Review Focus

- 递归传 attempt 作为新 retryCount，延迟指数基于 attempt；
- 测试修改私有 config/storage 后恢复，避免单例污染；
- deleteToken 失败不覆盖原始 AppError；
- 日志不输出 token。
