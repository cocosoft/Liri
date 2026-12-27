# OAuth 设备流参数保护与 Content-Length 修复方案

- Issue: [#211](https://github.com/cocosoft/Liri/issues/211) `[security][oauth] DeviceAuthorizationFlow 的 additionalParams 可覆盖 client_id/scope，且 OAuthClient POST 缺少 Content-Length（P2）`
- 日期：2026-12-27
- 关联文件：`packages/infra/src/oauth/flows/DeviceAuthorizationFlow.ts`、`packages/infra/src/oauth/services/OAuthClient.ts`

## 目标

设备授权请求的协议保留字段不可被 additionalParams 覆盖；OAuthClient 所有 POST 显式带 Content-Length。

## 方案

### Task 1（TDD）：DeviceAuthorizationFlow 保留参数保护

**Files:**
- Modify: `packages/infra/src/oauth/flows/DeviceAuthorizationFlow.ts`
- Test: 新建 `app/tests/oauth/deviceFlowAndPostHeaders.test.ts`

**Interfaces:**
- 常量 `RESERVED_DEVICE_AUTH_PARAMS = new Set(['client_id','scope','grant_type','device_code','client_secret'])`；
- `startDeviceAuthorization` 合并 `additionalParams` 时跳过保留键并 warn，其他扩展参数（如 `audience`）仍保留；
- 保留 `clientId` 参数覆盖优先级逻辑（`options.clientId || config.clientId`）。

**Steps:**
- [ ] **Step 1: 写失败测试**：本地 HTTP server 接收设备授权请求（返回最小 device_code/user_code/verification_uri JSON），调用 `flow.startDeviceAuthorization({ additionalParams: { client_id:'evil', scope:'admin', grant_type:'x', audience:'api' } })`；断言表单 `client_id` 为配置值、`scope` 为配置 scopes、`audience=api`；当前被覆盖失败。
- [ ] **Step 2: 验证失败**：client_id/scope 被 evil 覆盖。
- [ ] **Step 3: 最小实现**：保留键跳过。
- [ ] **Step 4: 验证通过**：新测试。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

### Task 2（TDD）：OAuthClient POST Content-Length

**Files:**
- Modify: `packages/infra/src/oauth/services/OAuthClient.ts`
- Test: 修改 `app/tests/oauth/oauthTokenProtocol.test.ts`（或新测试）

**Interfaces:**
- `postWithBody(url, payload, headers)`：在默认 headers 中增加 `'Content-Length': Buffer.byteLength(payload, 'utf8').toString()`，调用方自定义 headers 仍可覆盖；
- `httpPostForm` / `httpPostJson` 均经该函数，自动获得正确字节长度。

**Steps:**
- [ ] **Step 1: 写失败测试**：现有本地 HTTP server 捕获 OAuthClient exchange/refresh/revoke 请求，断言 `req.headers['content-length']` 等于 `Buffer.byteLength(req.body)`；当前 header 缺失（undefined）失败。
- [ ] **Step 2: 验证失败**：捕获不到 content-length。
- [ ] **Step 3: 最小实现**：postWithBody 添加 Content-Length。
- [ ] **Step 4: 验证通过**：`oauthTokenProtocol` / `oauthTokenLifecycle` / 新设备流测试。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 设备流保留参数不可被 additionalParams 覆盖，扩展参数保留；
- OAuthClient 表单/JSON POST 的 Content-Length 与实际 UTF-8 字节数一致；
- 既有 OAuth 表单/JSON 请求与设备流行为不回归。

## Review Focus

- additionalParams 中非保留键仍写入表单；
- Content-Length 使用 byteLength（非字符串 length），中文/特殊字符正确；
- 不破坏调用方显式传入的 headers；
- 测试本地 server 捕获后及时关闭。
