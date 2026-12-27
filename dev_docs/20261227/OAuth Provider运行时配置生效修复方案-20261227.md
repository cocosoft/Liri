# OAuth Provider 运行时配置生效修复方案

- Issue: [#189](https://github.com/cocosoft/Liri/issues/189) `[bug][security][oauth] OAuthProviderStore 的 configured 配置与加密 clientSecret 从未被运行时消费；清空 clientSecret 仍标记存在（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/oauth/OAuthProviderStore.ts`、`app/src/cli/handlers/authHandler.ts`、`app/src/commands/login/oauthFlow.ts`

## 目标

让 `providers.json` 中的 configured provider（含解密后的 clientSecret）真正驱动 CLI `auth` 与 `/login --oauth`，并修正空 clientSecret 清理语义。

## 方案

### Task 1（TDD）：OAuthProviderStore.resolveProvider 与清理语义

**Files:**
- Modify: `packages/infra/src/oauth/OAuthProviderStore.ts`
- Test: 修改 `app/tests/oauth/oauthProviderStoreHardening.test.ts`（或新建 runtime 测试）

**Interfaces:**
- `export interface OAuthProviderRuntimeInfo { id; name; clientId; clientSecret?: string; redirectUri?: string; scopes?: string[]; enabled: boolean; source: 'env' | 'configured' }`
- `resolveProvider(id: string): OAuthProviderRuntimeInfo | null`：
  - env provider 且 `OAUTH_*_CLIENT_ID` 存在 ⇒ 立即返回 env 配置（clientSecret/redirectUri 来自 env，scopes 用默认），不读磁盘；
  - 否则读 configured 记录：不存在 / `!enabled` / 空 clientId ⇒ null；
  - `clientSecretEnc` 非空 ⇒ `decryptSecret`；空 ⇒ undefined；
- `updateProvider`：`patch.clientSecret === ''` ⇒ `clientSecretEnc = ''`（清除密钥，`hasClientSecret=false`）；非空字符串照旧加密；未提供保持旧值。

**Steps:**
- [x] **Step 1: 写失败测试**：临时 store + `OAUTH_ENCRYPTION_KEY`；update configured github（secret/redirectUri/scopes）→ `resolveProvider('github')` 返回解密后的 secret 等；disabled 返回 null；空 clientSecret 更新后 `hasClientSecret=false` 且 resolveProvider 无 secret；env 设置时 resolveProvider 返回 env 且不读取损坏文件可验证 env 优先。
- [x] **Step 2: 验证失败**：当前无 resolveProvider，空 secret 仍 hasClientSecret true。
- [x] **Step 3: 最小实现**：resolveProvider + 空 secret 清除。
- [x] **Step 4: 验证通过**：OAuthProviderStore 测试。
- [x] **Step 5: 提交**：随本 issue 修复提交。

### Task 2（TDD）：运行时入口消费 configured provider

**Files:**
- Modify: `app/src/cli/handlers/authHandler.ts`
- Modify: `app/src/commands/login/oauthFlow.ts`
- Test: 修改 `app/tests/commands/loginOAuth.test.ts`、`app/tests/cli/authHandlerOAuth.test.ts`

**Interfaces:**
- `AuthHandlerOptions` 增加 `providerStore?: OAuthProviderStore`；`AuthHandler` 持有 `providerStore = options.providerStore ?? createOAuthProviderStore()`；
- `registerBuiltinProviders()`：对 github/google 调 `providerStore.resolveProvider`（try/catch 单 provider 失败告警跳过），有 clientId 即注册 provider（clientSecret 缺省空串、redirectUri 缺省 DEFAULT、scopes 取 resolve 结果或默认）；
- `handleLogin` 的 OAuth URL 配置同样取自 resolveProvider（clientId/redirectUri/scopes），不再只读 env；
- `resolveOAuthLoginConfig(provider, providerStore = createOAuthProviderStore())`：通过 `resolveProvider` 取配置；未知 provider 或 resolve 返回 null/异常（异常向上抛由 executeLogin 返回错误）时返回 null/抛出；URL 映射保持 github/google 现有定义；
- 更新已有测试调用时传入临时 store 以隔离真实数据目录。

**Steps:**
- [x] **Step 1: 写失败测试**：临时 store 配置 github（env 清空）→ `resolveOAuthLoginConfig('github', store)` 返回 configured clientId/secret/redirectUri/scopes；`new AuthHandler({providerStore: store})` 后 `handleLogin(['github'])` 能走完流程并调用 `oauthService.authorize`（prompt/authorize spy）。
- [x] **Step 2: 验证失败**：当前只读 env，返回 null/未配置。
- [x] **Step 3: 最小实现**：两入口接入 resolveProvider。
- [x] **Step 4: 验证通过**：`loginOAuth` / `authHandlerOAuth` / OAuth 既有测试。
- [x] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- configured provider（启用且含 clientId）可被 CLI 登录与 `/login --oauth` 使用，clientSecret 来自解密；
- env provider 优先，env 存在时不读/不覆盖 configured；
- disabled 或缺失 clientId 的 configured provider 不被注册/解析；
- 空 clientSecret 可清除，hasClientSecret 与 resolveProvider 一致。

## Review Focus

- 解密失败（缺 OAUTH_ENCRYPTION_KEY/密文损坏）时 AuthHandler 单 provider 告警跳过，不影响其他 provider；login helper 抛错由命令层转明确错误；
- 不把 clientSecret 写入日志/返回列表；
- AuthHandler 构造注册的 provider 与 `handleLogin` URL 配置使用同一份 resolve 结果（避免 clientId/redirectUri 漂移）；
- 测试临时 store 注入，不触碰真实 ~/.pyapp；
- env 优先时 resolveProvider 不调用 readStored（损坏 providers.json 不影响 env 登录）。
