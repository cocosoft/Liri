# BaseOAuthProvider config 与 scopes 引用隔离方案

- Issue: [#1661](https://github.com/cocosoft/Liri/issues/1661) `[security][oauth] BaseOAuthProvider 公开 config 与构造 scopes 数组共享引用，修改可篡改 Provider clientId/端点/授权 scope（P2）`
- 日期：2026-12-28
- 关联文件：`packages/infra/src/oauth/providers/BaseOAuthProvider.ts`、`app/tests/oauth/baseOAuthProviderConfigImmutability.test.ts`（新增）

## 目标

BaseOAuthProvider 构造时复制 scopes 为独立数组分别传入内部 config/client/flow；公开 config 仅返回副本（scopes 拷贝），修改入参 scopes 或 provider.config 不影响内部行为；接口类型兼容。

**Files:**
- Modify: `packages/infra/src/oauth/providers/BaseOAuthProvider.ts`
- Test: 新建 `app/tests/oauth/baseOAuthProviderConfigImmutability.test.ts`

**Interfaces:**
- 用私有字段保存内部 config：
  ```ts
  private readonly providerConfig: OAuthProviderConfig;
  get config(): OAuthProviderConfig {
    return {
      ...this.providerConfig,
      scopes: [...this.providerConfig.scopes],
    };
  }
  ```
  注意 `OAuthProvider` 接口声明 `config: OAuthProviderConfig`；若 TS 允许 getter 实现该接口则使用；若 typecheck 报只读实现错误，可改为保留 public config 但仅在构造时复制 scopes，并另提供内部私有 config？优先 getter 方案（测试 typecheck 验证）。内部方法改为读取 `this.providerConfig`（authorize/refreshToken/getUserInfo 等所有 this.config 引用替换，getter 仍可调用但内部使用私有避免拷贝开销）。
- 构造函数：
  ```ts
  const copiedScopes = [...scopes];
  this.providerConfig = {
    authorizeUrl,
    tokenUrl,
    profileUrl,
    clientId,
    clientSecret,
    redirectUri,
    scopes: copiedScopes,
  };
  this.client = new OAuthClient({ ...same fields, scopes: [...copiedScopes] });
  this.flow = new AuthorizationCodeFlow({ ...same fields, scopes: [...copiedScopes] });
  ```

**Steps:**
- [x] **Step 1: 写失败测试**：`const scopes=['read']; const provider = createGitHubOAuthProvider('cid','sec','https://app.test/cb', scopes); scopes.push('admin');`；修改 `const cfg = provider.config; cfg.clientId='evil'; cfg.scopes.push('admin');`；
  - `const url = new URL(provider.getAuthorizationUrl({state:'s'}));` 断言 client_id 'cid'、scope 'read'（当前 scopes 共享导致 scope 'read admin' 失败）；
  - `expect(provider.config.clientId).toBe('cid'); expect(provider.config.scopes).toEqual(['read']);`（当前被篡改失败）
  - 未传 scopes 的默认？createGitHubOAuthProvider 签名 scopes optional? 按实际参数；既有 provider 测试回归。
- [x] **Step 2: 验证失败**：scopes/config 被污染。
- [x] **Step 3: 最小实现**：私有 providerConfig + getter + 构造复制 scopes。
- [x] **Step 4: 验证通过**：新测试 + GitHub/GoogleOAuthProvider/OAuth 回归 + typecheck。
- [x] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 修改构造 scopes 入参或 provider.config 返回对象不影响 Provider/Client/Flow 内部配置与授权 URL；
- OAuthProvider 接口实现/类型检查通过；既有测试全部通过。

## Review Focus

- 若 getter 实现接口报错，退路：保留 `config: OAuthProviderConfig` 属性但内部方法统一读私有 providerConfig，public config 仅作为副本？属性无法拦截赋值/读取；可用 getter/setter（setter 忽略或更新私有副本，但会允许外部覆盖）；优先编译验证 getter 可行；
- 所有内部 `this.config` 引用替换为 `this.providerConfig`；
- scopes 数组在 config/client/flow 三处独立拷贝；
- 测试验证 URL scope 参数。
