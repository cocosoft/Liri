# CLI auth logout 全清理方案

- Issue: [#1219](https://github.com/cocosoft/Liri/issues/1219) `[security][auth] CLI auth logout（无 provider）在未注册任何 provider 时提前返回，遗留磁盘持久化 OAuth 令牌（P2）`
- 日期：2026-12-27
- 关联文件：`app/src/cli/handlers/authHandler.ts`、`app/tests/oauth/cliAuthLogoutPersistedCleanup.test.ts`（新增）

## 目标

`auth logout` 无 provider 参数时即使未注册/配置任何 provider 也调用 oauthService.revokeAll 清理磁盘持久化令牌；有 provider 行为保持。

**Files:**
- Modify: `app/src/cli/handlers/authHandler.ts`
- Test: 新建 `app/tests/oauth/cliAuthLogoutPersistedCleanup.test.ts`

**Interfaces:**
- `handleLogout` 无 provider 分支：
  ```ts
  } else {
    const statuses = oauthService.listProviders();
    if (statuses.length === 0) {
      console.log(chalk.yellow('⚠ 没有已注册的 Provider，清理本地持久化 OAuth 令牌'));
    }
    await oauthService.revokeAll();
    console.log(chalk.green('✓'), '所有账号已登出');
  }
  ```
  - 移除 return 早退；revokeAll 内部 TokenManager 清理缓存/磁盘/scheduler/撤销回调；无 provider 时仍 deleteAllTokens 清理残留。

**Steps:**
- [ ] **Step 1: 写失败测试**（临时目录 + env；临时 provider store 文件（空）确保无注册 provider；TokenManager 私有 storage 替换临时 createOAuthStorage，预写 disk token 'github'；AuthHandler 注入该 providerStore；）
  - `const handler = new AuthHandler({ providerStore: createOAuthProviderStore(emptyPath) });`
  - 注意构造函数会注册 env provider（若无 OAUTH_* env）；清理可能存在的 OAUTH_GITHUB/GOOGLE env? 可保存/删除相关 env 或使用 stub providerStore.resolveProvider 返回 null；但 registerBuiltinProviders 调用 tryResolveProvider -> providerStore.resolveProvider; 可传入自定义 store `{ resolveProvider: () => null } as never`? AuthHandler expects OAuthProviderStore type; cast minimal object with resolveProvider method; no read disk; then oauthService.listProviders may still include providers registered globally by other tests? In isolated test file likely empty; to be safe call `oauthService.listProviders()` maybe check or remove? OAuthService has no unregister. Could not easily clear; in fresh test process no providers registered unless env in environment; use custom store returns null => no providers registered by handler; global oauthService might have none from other files? Bun test files maybe separate module instance? Earlier OAuthService initialized per file; likely. Test can skip if list nonempty? Hmm. Better design test to stub `oauthService.listProviders`? imported singleton object; can spyOn? `import { oauthService } from '@openliri/infra/oauth'`; `spyOn(oauthService,'listProviders').mockReturnValue([])` while keep `revokeAll` real; restore after. Also maybe `spyOn(console,'log')` to silence? Not necessary but can spy.
  - setup storage: saveToken('github', valid); TokenManager clearAllTokens; ensure disk token exists; spyOn oauthService.listProviders return []; call await handler.handleLogout([]); await short tick? revokeAll awaited includes deleteAllTokens async; expect storage.loadToken('github') null (current early return leaves token -> red).
  - Also provider-specific logout path unchanged maybe existing tests; verify source no early return? behavior covers.
- [ ] **Step 2: 验证失败**：磁盘 token 残留。
- [ ] **Step 3: 最小实现**：移除早退始终 revokeAll。
- [ ] **Step 4: 验证通过**：新测试 + OAuth/CLI auth 测试回归。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 无 provider 时 logout([]) 清理磁盘/内存 token；有 provider 的 revokeToken/revokeAll 行为保持；
- 既有 CLI/OAuth 测试全部通过。

## Review Focus

- 提示文案变化不破坏测试（可保留原提示但必须执行 revokeAll；建议明确清理提示）；
- 测试 spy listProviders 后恢复，storage 注入/恢复；
- 不改变 provider 参数分支。
