# OAuthClient 请求头兼容性修复方案

- Issue: [#225](https://github.com/cocosoft/Liri/issues/225) `[bug][oauth] OAuthClient 请求缺少 User-Agent 且 userinfo GET 未显式 Accept JSON，GitHub 用户资料请求 403/不兼容（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/oauth/services/OAuthClient.ts`

## 目标

OAuthClient 的 POST / GET 请求默认带 `User-Agent`；GET JSON 默认带 `Accept: application/json`；自定义 headers 仍可覆盖。

## 方案

### Task 1（TDD）：默认请求头

**Files:**
- Modify: `packages/infra/src/oauth/services/OAuthClient.ts`
- Test: 修改 `app/tests/oauth/oauthTokenProtocol.test.ts`（新增 userinfo/GET 用例或追加断言）

**Interfaces:**
- 常量 `OAUTH_CLIENT_USER_AGENT = 'Liri-OAuth-Client'`（模块内常量；注释说明 GitHub API 要求 User-Agent）；
- `postWithBody` headers 合并顺序：`{ 'Content-Length': ..., 'User-Agent': OAUTH_CLIENT_USER_AGENT, ...headers }`（POST 保留调用方已有 Content-Type/Accept；调用方可覆盖任何默认头）；
- `httpGetJson` headers 合并顺序：`{ 'User-Agent': OAUTH_CLIENT_USER_AGENT, Accept: 'application/json', ...headers }`；
- `getUserInfo` 无需改动（继承默认头）。

**Steps:**
- [x] **Step 1: 写失败测试**：本地 HTTP server 同时处理 `/token` POST 与 `/user` GET；调用 `OAuthClient.exchangeCodeForTokens` 与 `getUserInfo('/user', 'access-token')`；断言两个请求的 `user-agent` 非空、GET 的 `accept` 含 `application/json`；当前 GET 无 user-agent/accept、POST 无 user-agent 失败。
- [x] **Step 2: 验证失败**：断言收到 undefined。
- [x] **Step 3: 最小实现**：postWithBody/httpGetJson 默认头合并。
- [x] **Step 4: 验证通过**：`oauthTokenProtocol` / `deviceFlowAndPostHeaders` / `oauthTokenLifecycle` / `OAuthProviderStore` 回归。
- [x] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- POST（表单/JSON）与 GET 请求均带非空 `User-Agent`；
- GET JSON 请求带 `Accept: application/json`；
- 调用方自定义 headers 可覆盖默认值（不破坏 Authorization 等）；
- 现有 OAuth 测试不回归。

## Review Focus

- 用户代理常量命名避免与全局同名常量冲突（B2 常量治理）；
- headers 合并不得改变已有 Content-Length 计算；
- 测试本地 server 捕获后关闭，避免端口泄漏。
