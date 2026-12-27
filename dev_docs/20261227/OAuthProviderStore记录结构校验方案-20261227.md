# OAuthProviderStore 记录结构校验方案

- Issue: [#641](https://github.com/cocosoft/Liri/issues/641) `[security][oauth] OAuthProviderStore.readStored 仅校验数组未校验记录，providers.json 含 null/缺字段时抛 TypeError 或产生无效 provider（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/oauth/OAuthProviderStore.ts`、`app/tests/oauth/oauthProviderStoreRecordValidation.test.ts`（新增）

## 目标

providers.json 数组元素畸形时 fail-closed 抛 `OAUTH_PROVIDER_STORE_CORRUPT`，不返回部分数组、不触发写盘；合法配置保持行为。

## 方案

### Task 1（TDD）：记录级校验

**Files:**
- Modify: `packages/infra/src/oauth/OAuthProviderStore.ts`
- Test: 新建 `app/tests/oauth/oauthProviderStoreRecordValidation.test.ts`

**Interfaces:**
- 模块内 helper `isValidStoredProvider(value: unknown): value is StoredProvider`：
  - 非 null、非数组对象；
  - `id` 非空 string；
  - `name` string（允许空？采用 string 即可）；
  - `clientId` 非空 string；
  - `clientSecretEnc` string；
  - `enabled` boolean；
  - 可选字段若存在校验类型：`redirectUri` string、`scopes` 为 string[]、`updatedAt` number（不满足则视为非法）。
- `readStored()` 在 `Array.isArray(data)` 后：
  ```ts
  if (!data.every(isValidStoredProvider)) {
    throw new AppError(
      'OAuth provider 配置文件存在非法记录',
      ErrorCategory.EXECUTION,
      ErrorSeverity.HIGH,
      'OAUTH_PROVIDER_STORE_CORRUPT'
    );
  }
  return data;
  ```

**Steps:**
- [ ] **Step 1: 写失败测试**（临时 providers.json；set env OAUTH_ENCRYPTION_KEY 无需解密仅 list）：
  - 写入 `[null]` / `[1]` / `[{}]` / `[{"id":"g","name":"G","clientId":"","clientSecretEnc":"x","enabled":true}]`；`new OAuthProviderStore(file).listProviders()` 抛错，错误 code 为 `OAUTH_PROVIDER_STORE_CORRUPT`（当前 TypeError 或误返回失败）；
  - 写入合法 configured 记录（id/name/clientId/clientSecretEnc/enabled/updatedAt/scopes）⇒ listProviders 返回该 provider（source configured）；
  - 空数组 / 文件不存在 ⇒ []；既有 OAuthProviderStore 测试（hardening/runtime config/env precedence/empty secret clear）回归。
- [ ] **Step 2: 验证失败**：畸形记录导致非预期异常/无效结果。
- [ ] **Step 3: 最小实现**：helper + every 校验。
- [ ] **Step 4: 验证通过**：新测试 + `oauthProviderStoreHardening` / `oauthProviderRuntimeConfig` / OAuth 回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 任意畸形记录 ⇒ `OAUTH_PROVIDER_STORE_CORRUPT` AppError，不返回部分数组、不写盘；
- 合法旧/新记录正常 list/resolve/save；
- 既有 OAuthProviderStore/OAuth 测试全部通过。

## Review Focus

- 校验在返回数组前完成，避免部分读取；
- 不要求 clientSecretEnc 可解密（listProviders 不涉密；resolveProvider 仍负责解密错误）；
- `name` 允许空字符串但必须为 string，可选字段类型正确才接受；
- 错误信息不含 secret/加密内容。
