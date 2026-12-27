# BaseOAuthProvider 刷新响应校验方案

- Issue: [#611](https://github.com/cocosoft/Liri/issues/611) `[security][oauth] BaseOAuthProvider.refreshToken 未校验刷新响应 access_token，200 缺字段返回 undefined 令牌（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/oauth/providers/BaseOAuthProvider.ts`、`app/tests/oauth/baseOAuthProviderRefreshValidation.test.ts`（新增）

## 目标

BaseOAuthProvider.refreshToken 对刷新响应做字段校验/归一，缺失/空白 access_token 抛 OAuthError，成功返回类型完整的 OAuthToken。

## 方案

### Task 1（TDD）：refresh 响应校验

**Files:**
- Modify: `packages/infra/src/oauth/providers/BaseOAuthProvider.ts`
- Test: 新建 `app/tests/oauth/baseOAuthProviderRefreshValidation.test.ts`

**Interfaces:**
- 在 `const raw = await this.client.refreshToken(...)` 后：
  ```ts
  const accessToken = raw.access_token;
  if (typeof accessToken !== 'string' || accessToken.trim().length === 0) {
    logger.error('Token refresh response missing access_token');
    throw new OAuthError(
      'Token 刷新响应缺少 access_token',
      'OAUTH_NO_ACCESS_TOKEN'
    );
  }
  const expiresIn =
    typeof raw.expires_in === 'number' &&
    Number.isFinite(raw.expires_in) &&
    raw.expires_in > 0
      ? raw.expires_in
      : 3600;
  const refresh = raw.refresh_token;
  const tokenType = raw.token_type;
  const scope = raw.scope;
  return {
    accessToken,
    refreshToken:
      typeof refresh === 'string' && refresh.length > 0 ? refresh : refreshToken,
    expiresAt: Date.now() + expiresIn * 1000,
    tokenType: typeof tokenType === 'string' && tokenType ? tokenType : 'Bearer',
    scopes:
      typeof scope === 'string'
        ? scope.split(/\s+/).filter(Boolean)
        : [],
  };
  ```

**Steps:**
- [ ] **Step 1: 写失败测试**：定义测试子类继承 BaseOAuthProvider（实现 parseUserInfo 返回最小 UserInfo）；本地 server：
  - `/empty/token` 返回 200 `{}` → `await expect(provider.refreshToken('rt')).rejects.toThrow('access_token')`（当前 resolve 出 undefined 失败）；
  - `/blank/token` 返回 `{access_token:'   '}` → 同样 rejects；
  - `/ok/token` 返回 `{access_token:'new-at', token_type:'Bearer', expires_in:3600, scope:'read write'}` → 返回 accessToken 'new-at'、refreshToken 回退 'rt'、scopes ['read','write']、expiresAt > now；
- [ ] **Step 2: 验证失败**：空响应未拒绝。
- [ ] **Step 3: 最小实现**：校验与归一。
- [ ] **Step 4: 验证通过**：新测试 + `oauthTokenProtocol` / `oauthTokenLifecycle` / `oauthClientHeaders` / `oauthServiceScopes` 回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 缺失/空白 access_token 刷新抛 OAUTH_NO_ACCESS_TOKEN；
- 成功响应字段归一正确（refresh 回退、expires_in 3600 兜底、scopes 拆分、Bearer 默认）；
- 既有 OAuth 测试全部通过。

## Review Focus

- 错误信息不含令牌/密钥；
- refresh_token 非字符串不污染返回值；
- 不改变 OAuthClient 层行为（仅 provider 层结果校验）；
- 测试 server 关闭与临时数据清理（无磁盘也可）。
