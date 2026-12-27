# MCPAuth scopes 持久化与刷新保留方案

- Issue: [#1245](https://github.com/cocosoft/Liri/issues/1245) `[security][oauth] MCPAuth 持久化/刷新丢弃 scopes：obtainNewToken/refreshToken 保存遗漏 scopes，刷新缺 scope 覆盖内存（P2）`
- 日期：2026-12-27
- 关联文件：`packages/mcp/src/mcp/auth/MCPAuth.ts`、`app/tests/oauth/mcpAuthScopesPreserve.test.ts`（新增）

## 目标

obtainNewToken/refreshToken 保存持久化时携带 scopes；刷新响应 scopes 为空/缺失时保留内存 previous scopes；非空覆盖。

**Files:**
- Modify: `packages/mcp/src/mcp/auth/MCPAuth.ts`
- Test: 新建 `app/tests/oauth/mcpAuthScopesPreserve.test.ts`

**Interfaces:**
- `obtainNewToken` saveToken 追加 `scopes: token.scopes`；
- `refreshToken`：
  ```ts
  const data = await response.json();
  const parsed = parseMcpTokenResponse(data, refreshToken);
  const previous = this.tokens.get(serverKey);
  const token: MCPOAuthToken =
    (!parsed.scopes || parsed.scopes.length === 0) &&
    previous?.scopes &&
    previous.scopes.length > 0
      ? { ...parsed, scopes: previous.scopes }
      : parsed;
  await this.storage.saveToken(serverKey, {
    accessToken: token.accessToken,
    refreshToken: token.refreshToken || '',
    expiresAt: token.expiresAt,
    tokenType: token.tokenType || 'Bearer',
    scopes: token.scopes,
  });
  this.tokens.set(serverKey, token);
  return token.accessToken;
  ```
  - handleCallback 保存已带 scopes 保持不变；
  - parseMcpTokenResponse 返回类型 MCPOAuthToken（scopes 可选）。

**Steps:**
- [ ] **Step 1: 写失败测试**（本地 http server 模拟 token endpoint；临时 storage 替换 MCPAuthManager 私有 storage；设置 FEATURE_MCP_OAUTH='true' 与 OAUTH_ENCRYPTION_KEY；afterEach 恢复/close）：
  - 创建 `const manager = new MCPAuthManager(); await (manager as any).ready;` 然后 cast internals 替换 storage/temp 并 `tokens.clear()`；
  - 启动 http server 解析 urlencoded body：grant_type=refresh_token 返回 `{access_token:'new-at',expires_in:3600,token_type:'Bearer'}`（无 scope/refresh_token）；client_credentials 返回 `{access_token:'cc-at',expires_in:3600,scope:'read admin'}`；
  - refresh 场景：tokens.set('srv',{accessToken:'old-at',refreshToken:'old-rt',expiresAt:Date.now()-1000,scopes:['read','write']})；`await manager.getAccessToken('srv', config)` ⇒ 'new-at'；`tokens.get('srv')?.scopes` 为 ['read','write']；`(await storage.loadToken('srv'))?.scopes` 为 ['read','write']（当前 undefined/失败）；
  - obtainNewToken 场景：`await manager.getAccessToken('cli', config)` ⇒ 'cc-at'；`(await storage.loadToken('cli'))?.scopes` 为 ['read','admin']（当前缺失失败）；
  - 既有 mcpAuthExpiredTokenCleanup / MCP 认证/撤销测试不回归。
- [ ] **Step 2: 验证失败**：scopes 缺失。
- [ ] **Step 3: 最小实现**：两处 saveToken 加 scopes + refresh 保留 previous。
- [ ] **Step 4: 验证通过**：新测试 + MCP OAuth 相关测试回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 刷新响应缺 scope 时内存与持久化均保留旧 scopes；响应带 scope 正常覆盖；
- obtainNewToken 持久化 scopes；handleCallback 行为保持；
- 既有 MCPAuth 测试全部通过。

## Review Focus

- previous 在 tokens.set 前读取；空数组/undefined 均回退；
- 测试 manager.ready 等待后替换私有 storage，避免默认存储读写；server/端口清理；
- 不改变 #531 过期持久化清理语义与本 issue 无关；
- 测试 config 可用 as never 补齐必需字段。
