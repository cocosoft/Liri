# MCPAuth handleCallback 令牌引用隔离方案

- Issue: [#1610](https://github.com/cocosoft/Liri/issues/1610) `[security][oauth] MCPAuthManager.handleCallback 返回并共享内部 token 对象，调用方可篡改内存令牌（P2）`
- 日期：2026-12-28
- 关联文件：`packages/mcp/src/mcp/auth/MCPAuth.ts`、`app/tests/oauth/mcpAuthHandleCallbackImmutability.test.ts`（新增）

## 目标

exchangeCodeForToken 将 token 副本存入 tokens Map 并返回独立副本（scopes 数组均拷贝）；handleCallback 调用方修改返回值不影响内存 token/持久化/后续 getAccessToken。

**Files:**
- Modify: `packages/mcp/src/mcp/auth/MCPAuth.ts`
- Test: 新建 `app/tests/oauth/mcpAuthHandleCallbackImmutability.test.ts`

**Interfaces:**
- 可添加私有 helper：
  ```ts
  function cloneMcpToken(token: MCPOAuthToken): MCPOAuthToken {
    return {
      ...token,
      ...(token.scopes ? { scopes: [...token.scopes] } : {}),
    };
  }
  ```
- `exchangeCodeForToken` 末尾：
  ```ts
  this.tokens.set(serverKey, cloneMcpToken(token));
  return cloneMcpToken(token);
  ```
  - 持久化 saveToken 已使用字段；scopes 数组可传 `token.scopes ? [...token.scopes] : undefined` 避免与返回值共享（虽然 storage 序列化，同步保存前已完成；拷贝更稳妥）。
- handleCallback 直接返回 exchangeCodeForToken 结果即可（已是副本）。

**Steps:**
- [x] **Step 1: 写失败测试**（临时 root/env FEATURE_MCP_OAUTH true/OAUTH_ENCRYPTION_KEY；本地 HTTP token endpoint 返回 `{access_token:'at',refresh_token:'rt',expires_in:3600,scope:'read write',token_type:'Bearer'}`）：
  - `const manager = new MCPAuthManager(); await manager.ready;`
  - `const config = {clientId:'cid', authUrl:'https://provider.test/authorize', tokenUrl:'http://127.0.0.1:<port>/token', redirectUri:'https://provider.test/callback', scopes:['read','write']}`
  - `const { state } = await manager.initiateAuth(config, 'srv');`（或 initiateAuth 参数顺序确认：config, serverKey；返回 state/authUrl）
  - `const token = await manager.handleCallback('srv', 'code-1', state, config);`
  - `expect(token.accessToken).toBe('at');`
  - 修改 `token.accessToken='evil'; token.expiresAt=1; token.scopes?.push('admin');`
  - `const access = await manager.getAccessToken('srv', config)`（缓存 token 未过期? original expiresAt future; if we set returned expiresAt=1 and shared, would refresh; server handle refresh? to avoid network, set returned accessToken/scopes only, or stub server also handles refresh returning 'refreshed'; better test both by checking private tokens map? Could check `manager.getAccessToken` with original future; if setting expiresAt=1 on returned shared object would trigger refresh; server route could return access 'at' again; simpler: modify only token.accessToken='evil'; token.scopes?.push('admin') and assert `getAccessToken` returns 'at' and private tokens scopes ['read','write']; current returns 'evil' / scopes polluted -> fails red);
  - 持久化 `createOAuthStorage().loadToken('srv')` accessToken 'at', scopes ['read','write']。
  - cleanup server closeAllConnections/close; env/root override reset。
- [x] **Step 2: 验证失败**：getAccessToken 返回被篡改的 'evil'。
- [x] **Step 3: 最小实现**：cloneMcpToken 存储/返回。
- [x] **Step 4: 验证通过**：新测试 + mcpAuthScopesPreserve / mcpAuthRequestTimeout / mcpAuthExpiredTokenCleanup 回归。
- [x] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 修改 handleCallback 返回值不影响内存 tokens Map、后续 getAccessToken、持久化；
- 持久化 scopes/tokenType/refreshToken 保持 #1245 修复；
- 既有 MCPAuth 测试全部通过。

## Review Focus

- initiateAuth 参数顺序与 handleCallback 参数顺序以实际文件为准（handleCallback(serverKey, code, state, config)）；
- clone 时 scopes undefined 不新增字段；
- 测试 server/端口/环境恢复；避免真实默认存储（setUserDataDirOverride）；
- 不影响 refreshToken/obtainNewToken 返回值（string）。
