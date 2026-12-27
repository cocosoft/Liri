# MCPOAuthProvider 令牌响应校验方案

- Issue: [#661](https://github.com/cocosoft/Liri/issues/661) `[security][oauth] MCPOAuthProvider.authorize/refreshToken 未校验 access_token 且刷新缺 refresh_token 未回退旧值（P2）`
- 日期：2026-12-27
- 关联文件：`packages/mcp/src/mcp/auth/MCPOAuthProvider.ts`、`app/tests/oauth/mcpOAuthProviderTokenValidation.test.ts`（新增）

## 目标

MCPOAuthProvider.authorize/refreshToken 统一做令牌字段校验与归一；缺失/空白 access_token 抛 OAuthError；刷新保留旧 refresh_token 回退；scope 缺失回退 config.scopes。

## 方案

### Task 1（TDD）：统一归一 helper

**Files:**
- Modify: `packages/mcp/src/mcp/auth/MCPOAuthProvider.ts`
- Test: 新建 `app/tests/oauth/mcpOAuthProviderTokenValidation.test.ts`

**Interfaces:**
- 模块内 helper `normalizeTokenResponse(result: Record<string, unknown>, fallbackRefreshToken: string, fallbackScopes: string[]): OAuthToken`：
  - `access_token` 必须为非空 trim string，否则抛 `OAuthError('Token 响应缺少 access_token', 'OAUTH_NO_ACCESS_TOKEN')`；
  - `expires_in` 有限正数否则 3600；
  - `refresh_token` 非空 string 否则 fallbackRefreshToken；
  - `token_type` 非空 string 否则 'Bearer'；
  - `scope` string 且 trim 非空 ⇒ split(/\s+/).filter(Boolean)，否则使用 fallbackScopes；
  - 返回 `{ accessToken, refreshToken, expiresAt: Date.now() + expiresIn * 1000, tokenType, scopes }`。
- `authorize`：`normalizeTokenResponse(result, '', this.config.scopes)`；
- `refreshToken`：`normalizeTokenResponse(result, refreshToken, this.config.scopes)`。
- 引入 `OAuthError`（来自 `@openliri/infra/oauth/types/OAuthTypes` 或包导出）。

**Steps:**
- [ ] **Step 1: 写失败测试**（本地 server /empty/token `{}`、/blank/token `{access_token:'  '}`、/ok/token 正常、/ok-no-refresh/token 仅 access_token）：
  - `authorize({code:'c',codeVerifier:'v'})` 空/空白 ⇒ rejects 'access_token'（当前 resolve undefined 失败）；
  - `refreshToken('old-rt')` 空/空白 ⇒ rejects；
  - authorize 正常 ⇒ accessToken/refreshToken/scopes(['read','write']) 正确；
  - `/ok-no-refresh/token` 刷新 ⇒ accessToken 新值、refreshToken 回退 'old-rt'、scopes 回退 config.scopes（当前 undefined 失败）。
- [ ] **Step 2: 验证失败**：缺失未拒绝/无回退。
- [ ] **Step 3: 最小实现**：helper + 两处替换。
- [ ] **Step 4: 验证通过**：新测试 + `mcpOAuthProviderRevoke` / `oauthTokenLifecycle` / `oauthTokenProtocol` / OAuth 回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 授权/刷新缺失或空白 access_token 拒绝；
- 刷新缺 refresh_token 回退旧值；scope 缺失回退 config.scopes；
- 既有 MCP/OAuth 测试全部通过。

## Review Focus

- 不再 `as string` 裸断言；仅接受正确类型字段；
- 错误信息不含令牌值；
- authorize 的 refresh_token 缺省为空串；
- 测试 server 关闭、无临时残留。
