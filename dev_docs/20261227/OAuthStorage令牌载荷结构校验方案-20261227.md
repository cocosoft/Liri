# OAuthStorage 令牌载荷结构校验方案

- Issue: [#581](https://github.com/cocosoft/Liri/issues/581) `[security][oauth] OAuthStorage 解密后的 token 载荷未校验字段类型，缺 accessToken/expiresAt 的畸形记录会被 TokenManager 缓存并返回 undefined（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/oauth/services/OAuthStorage.ts`、`app/tests/oauth/oauthStorageTokenShape.test.ts`（新增）

## 目标

解密后载荷做记录级结构校验，畸形 token 不进入任何调用方；listKeys 跳过并日志；合法载荷（含缺 refreshToken 的历史数据）正常加载。

## 方案

### Task 1（TDD）：readTokenFile 载荷校验

**Files:**
- Modify: `packages/infra/src/oauth/services/OAuthStorage.ts`
- Test: 新建 `app/tests/oauth/oauthStorageTokenShape.test.ts`

**Interfaces:**
- `readTokenFile` 解密后：
  ```ts
  const raw: unknown = JSON.parse(this.decrypt(encrypted, key));
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AppError('OAuth 令牌文件载荷不是 JSON 对象', ErrorCategory.EXECUTION, ErrorSeverity.HIGH, 'OAUTH_TOKEN_STORE_CORRUPT');
  }
  const record = raw as Record<string, unknown>;
  const accessToken = record['accessToken'];
  if (typeof accessToken !== 'string' || accessToken.trim().length === 0) {
    throw new AppError('OAuth 令牌文件缺少有效 accessToken', ErrorCategory.EXECUTION, ErrorSeverity.HIGH, 'OAUTH_TOKEN_STORE_CORRUPT');
  }
  const expiresAt = record['expiresAt'];
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) {
    throw new AppError('OAuth 令牌文件缺少有效 expiresAt', ErrorCategory.EXECUTION, ErrorSeverity.HIGH, 'OAUTH_TOKEN_STORE_CORRUPT');
  }
  const serverKey = typeof record['serverKey'] === 'string' ? record['serverKey'] : undefined;
  delete record['serverKey'];
  const token = {
    ...record,
    accessToken,
    refreshToken: typeof record['refreshToken'] === 'string' ? record['refreshToken'] : '',
    expiresAt,
  } as unknown as OAuthTokenData;
  return { token, ...(serverKey !== undefined ? { serverKey } : {}) };
  ```
- `listKeys` 既有单文件 catch 自动跳过并记录 error；`loadToken` 抛出 AppError；TokenManager.loadTokensFromStorage 因 listKeys 不含畸形 key 而不会缓存/中断。

**Steps:**
- [x] **Step 1: 写失败测试**（临时 storageDir，通过实例私有 encrypt/getEncryptionKey 生成可解密载荷写入对应 v2 文件）：
  - 缺 accessToken（对象含 serverKey/expiresAt 或 accessToken 空串）→ `loadToken` rejects（含 OAUTH_TOKEN_STORE_CORRUPT 或 accessToken 文案）、`listKeys` 为 []；当前 loadToken 返回且 listKeys 包含 key 失败；
  - 载荷为 `null` → loadToken rejects、listKeys []（当前 null 访问属性抛 TypeError 或 listKeys 跳过但错误类型非 AppError；断言 AppError/code 与原错误区分可选，至少 loadToken reject 且 listKeys []）；
  - 合法缺 refreshToken 的载荷 → loadToken 返回 refreshToken ''、accessToken/expiresAt 保留，listKeys 包含 key；
  - 正常 saveToken/loadToken roundtrip 仍相等。
- [x] **Step 2: 验证失败**：畸形记录被返回/列出。
- [x] **Step 3: 最小实现**：readTokenFile 校验/归一。
- [x] **Step 4: 验证通过**：新测试 + oauthStorageReliability / oauthStorageCorruptFile / oauthStorageDeleteAll / TokenManager/OAuth 回归。
- [x] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 畸形载荷（非对象/空 accessToken/非有限 expiresAt）loadToken 抛 OAUTH_TOKEN_STORE_CORRUPT，listKeys 跳过；
- 缺 refreshToken 合法载荷归一为 ''；其他可选字段保留；
- 正常 roundtrip 与既有 OAuthStorage 行为不回归。

## Review Focus

- 错误信息不含 token 值/密文；
- 不要求 refreshToken 存在（兼容历史/仅 access token 记录）；
- 保留 serverKey 元数据剥离逻辑；
- 测试使用私有加密方法仅用于构造夹具，afterEach 清理临时目录/环境变量。
