# OAuthProviderStore env scopes 引用隔离方案

- Issue: [#1621](https://github.com/cocosoft/Liri/issues/1621) `[security][oauth] OAuthProviderStore env provider list/resolve 返回全局 ENV_PROVIDERS.scopes 引用，调用方可篡改默认授权范围（P2）`
- 日期：2026-12-28
- 关联文件：`packages/infra/src/oauth/OAuthProviderStore.ts`、`app/tests/oauth/oauthProviderEnvScopesImmutability.test.ts`（新增）

## 目标

listProviders/resolveProvider 返回 scopes 新数组（env 与 configured），updateProvider 返回 info scopes 也拷贝；调用方不可篡改 ENV_PROVIDERS/存储返回数据。

**Files:**
- Modify: `packages/infra/src/oauth/OAuthProviderStore.ts`
- Test: 新建 `app/tests/oauth/oauthProviderEnvScopesImmutability.test.ts`

**Interfaces:**
- `listProviders` env 分支：`scopes: [...def.scopes]`；configured 分支：`...(p.scopes ? { scopes: [...p.scopes] } : {})`（保持 scopes optional? 原代码直接 scopes: p.scopes 可能 undefined 字段；保留字段 `scopes: p.scopes ? [...p.scopes] : undefined` 或 spread；注意现有类型 OAuthProviderInfo scopes?: string[]；使用 `...(p.scopes ? { scopes: [...p.scopes] } : {})` 会省略字段，测试 toEqual 若期望 scopes undefined? existing test likely find fields; 更保守写 `scopes: p.scopes ? [...p.scopes] : undefined` 保持对象含 scopes:undefined 与原 `scopes: p.scopes` 一致。env 分支原 `scopes: def.scopes` 必有数组，用拷贝）。
- `resolveProvider` env 分支：`scopes: [...def.scopes]`；configured：`...(stored.scopes ? { scopes: [...stored.scopes] } : {})`（原为 `...(stored.scopes ? { scopes: stored.scopes } : {})`，保持条件）。
- `updateProvider` 返回：`scopes: next.scopes ? [...next.scopes] : undefined`（原 `scopes: next.scopes`）。

**Steps:**
- [x] **Step 1: 写失败测试**：临时 env OAUTH_GITHUB_CLIENT_ID='env-cid'（保存/恢复）；临时 providers.json 路径；store.listProviders() 找 github，`scopes.push('admin')`；再次 listProviders github.scopes 不含 admin（当前含 admin 失败）；store.resolveProvider('github')!.scopes.push('repo')；再次 resolve scopes 不含 repo（当前失败）；可选 configured provider update/list/resolve 返回 scopes 修改不影响下一次读取。
- [x] **Step 2: 验证失败**：全局 scopes 被污染。
- [x] **Step 3: 最小实现**：各分支 scopes 拷贝。
- [x] **Step 4: 验证通过**：新测试 + OAuthProviderStore/oauthProviderRuntimeConfig/oauthProviderStoreRecordValidation/OAuth 回归。
- [x] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- listProviders/resolveProvider/updateProvider 返回 scopes 修改不影响后续环境/配置读取；
- env 只读合并、configured 解密、字段展示行为保持；
- 既有测试全部通过。

## Review Focus

- 不改变 scopes 字段是否存在（configured 分支保持 spread 条件；listProviders 保持字段存在）；
- 只拷贝数组，不改变 ENV_PROVIDERS 定义；
- 测试 env 恢复与临时文件清理；
- 不改变加密/校验逻辑。
