# DefaultAuthManager 凭据引用隔离方案

- Issue: [#1633](https://github.com/cocosoft/Liri/issues/1633) `[security][auth] DefaultAuthManager getOAuthTokens/getAuthConfig/getCloudCredentials 及 set 入参暴露共享引用，调用方可篡改认证令牌与云凭据（P2）`
- 日期：2026-12-28
- 关联文件：`packages/infra/src/system/auth/AuthManager.ts`、`app/tests/oauth/authManagerCredentialImmutability.test.ts`（新增）

## 目标

AuthManager 的 OAuth token / cloud credentials / authConfig getters 返回克隆，setters 保存入参克隆，调用方修改任何入参/返回值不影响内部状态与缓存。

**Files:**
- Modify: `packages/infra/src/system/auth/AuthManager.ts`
- Test: 新建 `app/tests/oauth/authManagerCredentialImmutability.test.ts`

**Interfaces:**
- module-level helpers（AuthManager 文件内）：
  ```ts
  function cloneOAuthTokens(tokens: OAuthTokens): OAuthTokens {
    return {
      ...tokens,
      ...(tokens.scopes ? { scopes: [...tokens.scopes] } : {}),
    };
  }
  function cloneCloudCredentials(credentials: CloudCredentials): CloudCredentials {
    return { ...credentials };
  }
  ```
- `getOAuthTokens`: `return this.oauthTokens ? cloneOAuthTokens(this.oauthTokens) : null;`
- `getCloudCredentials`:
  ```ts
  const cached = this.cloudCredentials.get(provider);
  if (cached) return cloneCloudCredentials(cached);
  const credentials = await this.loadCloudCredentialsFromEnv(provider);
  if (credentials) {
    const stored = cloneCloudCredentials(credentials);
    this.cloudCredentials.set(provider, stored);
    return cloneCloudCredentials(stored);
  }
  return null;
  ```
- `setOAuthTokens`:
  ```ts
  const stored = cloneOAuthTokens(tokens);
  this.oauthTokens = stored;
  this.authConfig.type = 'oauth';
  this.authConfig.oauth = stored;
  const cachedToken: CachedToken = {
    accessToken: stored.accessToken,
    refreshToken: stored.refreshToken,
    expiresAt: stored.expiresAt,
    scopes: stored.scopes ? [...stored.scopes] : [],
  };
  ...
  ```
- `setCloudCredentials`: `this.cloudCredentials.set(provider, cloneCloudCredentials(credentials)); this.authConfig.cloudCredentials = this.cloudCredentials;`
- `getAuthConfig`：
  ```ts
  const oauth = this.authConfig.oauth
    ? cloneOAuthTokens(this.authConfig.oauth)
    : this.authConfig.oauth;
  const cloudCredentials = this.authConfig.cloudCredentials
    ? new Map<CloudProvider, CloudCredentials>(
        Array.from(this.authConfig.cloudCredentials.entries()).map(
          ([provider, credentials]) =>
            [provider, cloneCloudCredentials(credentials)] as [
              CloudProvider,
              CloudCredentials,
            ]
        )
      )
    : this.authConfig.cloudCredentials;
  return {
    ...this.authConfig,
    ...(oauth !== undefined ? { oauth } : {}),
    ...(cloudCredentials !== undefined ? { cloudCredentials } : {}),
  };
  ```
  （注意 AuthConfig.oauth 类型 OAuthTokens|null|undefined；保留原 null/undefined 语义）

**Steps:**
- [x] **Step 1: 写失败测试**（临时 storage 替换 TokenManager 私有 storage + env；afterEach 恢复）：
  - `const auth = new DefaultAuthManager(); const input = {accessToken:'at',refreshToken:'rt',expiresAt: future,tokenType:'Bearer',scopes:['read']}; auth.setOAuthTokens(input); input.accessToken='tampered'; input.scopes!.push('admin');`
  - `const tokens = await auth.getOAuthTokens(); expect(tokens?.accessToken).toBe('at'); expect(tokens?.scopes).toEqual(['read']);`
  - `tokens!.accessToken='evil'; tokens!.scopes!.push('admin'); const again=await auth.getOAuthTokens(); expect(again?.accessToken).toBe('at'); expect(again?.scopes).toEqual(['read']);`
  - manager cache `getCachedToken('default')?.scopes` 为 ['read'] 且 accessToken 未变成 tampered/evil；
  - `const config = auth.getAuthConfig(); config.oauth!.accessToken='evil'; config.oauth!.scopes?.push('admin');` 再 getOAuthTokens 仍 at/read；
  - cloud: `const credInput={accessKey:'ak',secretKey:'sk'}; auth.setCloudCredentials('aws', credInput); credInput.secretKey='tampered'; const cred=await auth.getCloudCredentials('aws'); expect(cred?.secretKey).toBe('sk'); cred!.secretKey='evil'; expect((await auth.getCloudCredentials('aws'))?.secretKey).toBe('sk');`
  - `const cfg2=auth.getAuthConfig(); cfg2.cloudCredentials?.get('aws')?.secretKey='evil'; expect((await auth.getCloudCredentials('aws'))?.secretKey).toBe('sk');`（当前 config.cloudCredentials 与内部 Map 共享/values 共享失败）
  - cleanup: auth.clearAuth(); await short wait; manager.clearAllTokens(); restore storage/root/env。
- [x] **Step 2: 验证失败**：引用污染。
- [x] **Step 3: 最小实现**：helpers + 各 getter/setter 克隆。
- [x] **Step 4: 验证通过**：新测试 + authManagerClearAuthTokenCleanup / AuthManager/OAuth 回归。
- [x] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 修改 set 入参/getters 返回值/getAuthConfig 嵌套对象或 Map 均不影响 AuthManager 内部状态/TokenManager 缓存；
- clearAuth/isAuthenticated/refresh 行为保持；
- 既有测试全部通过。

## Review Focus

- OAuthTokens.scopes 可选：空数组 truthy 拷贝为 []，undefined 不新增字段；
- getAuthConfig 保留 oauth null/undefined 与无 cloudCredentials 语义；
- 测试 clearAuth 异步 revokeToken 等待/存储恢复清理；
- 不改变 AuthManager 接口与缓存 key 'default'。
