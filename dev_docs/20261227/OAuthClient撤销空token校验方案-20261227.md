# OAuthClient 撤销空 token 校验方案

- Issue: [#921](https://github.com/cocosoft/Liri/issues/921) `[security][oauth] OAuthClient.revokeToken 未校验 token 非空，空/空白 token 仍向撤销端点发请求（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/oauth/services/OAuthClient.ts`、`app/tests/oauth/oauthRevokeEmptyToken.test.ts`（新增）

## 目标

OAuthClient.revokeToken 在最终发请求前校验 token 为非空 trim 字符串，否则抛 OAuthError 且零网络请求；既有撤销端点推导语义保持。

## 方案

### Task 1（TDD）：空 token 拒绝

**Files:**
- Modify: `packages/infra/src/oauth/services/OAuthClient.ts`
- Test: 新建 `app/tests/oauth/oauthRevokeEmptyToken.test.ts`

**Interfaces:**
- `revokeToken` 在取得 revocationUrl 后、构造 requestBody 前：
  ```ts
  if (typeof token !== 'string' || token.trim().length === 0) {
    throw new OAuthError('Revoke token is required', 'OAUTH_NO_TOKEN');
  }
  const normalizedToken = token.trim();
  const requestBody: Record<string, string | undefined> = {
    token: normalizedToken,
    token_type_hint: tokenTypeHint,
  };
  ```
  - URL 重载（revocationUrl 字符串）与 params 重载（内部递归调用到 URL 重载）都走同一校验；
  - params 重载的 revocationUrl 解析/NO_REVOCATION_URL 检查保持在前（无端点时仍抛 NO_REVOCATION_URL）。

**Steps:**
- [ ] **Step 1: 写失败测试**（本地 server 捕获 POST 请求；client config 含 tokenUrl `${base}/token` 或显式 revocationUrl `${base}/revoke`）：
  - `await expect(client.revokeToken({ token: '' })).rejects.toThrow('Revoke token is required')`；`expect(captured).toHaveLength(0)`（当前发出请求/可能成功 → 失败）；
  - 空白 token `'   '` 同样 rejects 且 zero request；
  - 有效 token `' at-1 '` 发送请求且 form body `token` 为 trim 后 `'at-1'`、`token_type_hint` 正确；
  - params 重载无法推导端点仍抛 NO_REVOCATION_URL（不发请求）。
- [ ] **Step 2: 验证失败**：空 token 仍请求。
- [ ] **Step 3: 最小实现**：校验 + trim。
- [ ] **Step 4: 验证通过**：新测试 + oauthRevokeEndpoint / oauthTokenProtocol / oauthClientHeaders / OAuth 回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 空/空白/非字符串 token ⇒ OAUTH_NO_TOKEN，无网络请求；
- 有效 token trim 后正常发送；#390 端点推导语义不变；
- 既有 OAuth 测试全部通过。

## Review Focus

- 校验位于端点推导之后（保持 NO_REVOCATION_URL 优先级）；
- refresh/revoke 的 Content-Length/User-Agent 等既有行为不变；
- 错误信息不含 token；
- 测试 server 关闭、无临时文件。
