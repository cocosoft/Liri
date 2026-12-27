# EnhancedOAuthClient 表单响应与请求头方案

- Issue: [#662](https://github.com/cocosoft/Liri/issues/662) `[security][oauth] EnhancedOAuthClient 仅解析 JSON token 响应且请求缺少 User-Agent，与 #424/#225 口径不一致（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/oauth/services/OAuthClient.ts`、`packages/infra/src/oauth/services/EnhancedOAuthClient.ts`、`app/tests/oauth/enhancedOAuthClientFormResponse.test.ts`（新增）

## 目标

EnhancedOAuthClient 复用 OAuthClient 的默认 User-Agent 常量与响应体解析器，支持 JSON/表单 2xx 响应，错误响应保持 INVALID_RESPONSE。

## 方案

### Task 1（TDD）：导出常量/解析器并复用

**Files:**
- Modify: `packages/infra/src/oauth/services/OAuthClient.ts`
- Modify: `packages/infra/src/oauth/services/EnhancedOAuthClient.ts`
- Test: 新建 `app/tests/oauth/enhancedOAuthClientFormResponse.test.ts`

**Interfaces:**
- OAuthClient：`export const OAUTH_CLIENT_USER_AGENT = 'Liri-OAuth-Client';`、`export function parseOAuthSuccessBody(data: string, contentType: string | undefined, url: string): Record<string, unknown>`（现有实现加 export，行为不变）；
- EnhancedOAuthClient import `{ OAUTH_CLIENT_USER_AGENT, parseOAuthSuccessBody } from './OAuthClient.js'`；
- exchange/refresh fetch headers 增加 `'User-Agent': OAUTH_CLIENT_USER_AGENT`（保留 Content-Type/Accept）；
- 2xx 解析：
  ```ts
  const rawBody = await response.text();
  const contentType = response.headers.get('content-type') ?? undefined;
  const data = parseOAuthSuccessBody(rawBody, contentType, this.metadata.tokenEndpoint);
  const token = parseTokenData(data / data, refreshToken);
  ```
- 旧 JSON 响应走同一 helper 保持字段解析一致；HTML/坏 JSON 抛 INVALID_RESPONSE（AppError/OAuthError 由 helper 抛出）。

**Steps:**
- [ ] **Step 1: 写失败测试**（stub globalThis.fetch 并在 afterEach 恢复原值）：
  - stub 返回 200 `Content-Type: application/x-www-form-urlencoded` body `access_token=form-at&refresh_token=form-rt&expires_in=7200&scope=read+write`；
  - `exchangeCodeForToken` 返回 accessToken form-at/refreshToken form-rt/scopes ['read','write']（当前 response.json() 抛 SyntaxError 失败）；
  - 记录 fetch calls：headers 含 `User-Agent: Liri-OAuth-Client` 与 `Accept: application/json`（当前无 UA 失败）；
  - 刷新同样成功且请求头含 UA；
  - stub 200 `text/html` `<html>oops</html>` ⇒ rejects INVALID_RESPONSE/Invalid JSON（保持）。
- [ ] **Step 2: 验证失败**：表单响应失败/缺 UA。
- [ ] **Step 3: 最小实现**：导出复用 + headers + text 解析。
- [ ] **Step 4: 验证通过**：新测试 + `oauthTokenProtocol`（JSON） / `enhancedOAuthClientCacheIsolation` / `oauthClientHeaders` / OAuth 回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 表单响应与 JSON 响应均正确解析；坏响应仍拒绝；
- exchange/refresh 请求头含默认 User-Agent/Accept；
- 复用导出常量/解析器（无重复实现）；既有 OAuth 测试全部通过。

## Review Focus

- 不改 OAuthClient 表单/parse 行为，仅导出复用；
- 测试恢复全局 fetch，避免跨测试污染；
- `response.text()` 后再解析，保留 content-type 判定；
- 不泄露 token/secret 到日志。
