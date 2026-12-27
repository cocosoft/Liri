# WebSocket 升级鉴权统一方案

- Issue: [#936](https://github.com/cocosoft/Liri/issues/936) `[security][auth] WebSocket /v1/voice/stt 升级鉴权未接入暴露部署登录态/API Key，apiSecret 为空时对任意外部客户端放行（P2）`
- 日期：2026-12-27
- 关联文件：`app/src/infrastructure/http/LocalHTTPServiceHelpers.ts`、`app/src/infrastructure/http/LocalHTTPService.ts`、`app/tests/infrastructure/http/webSocketUpgradeAuth.test.ts`（新增）

## 目标

WS 升级鉴权与 HTTP 门禁口径统一：共享密钥/session/API Key 任一可放行；暴露部署无凭据拒绝；回环且未配置 apiSecret 保持放行。

## 方案

### Task 1（TDD）：isWebSocketUpgradeAuthorized helper

**Files:**
- Modify: `app/src/infrastructure/http/LocalHTTPServiceHelpers.ts`
- Modify: `app/src/infrastructure/http/LocalHTTPService.ts`
- Test: 新建 `app/tests/infrastructure/http/webSocketUpgradeAuth.test.ts`

**Interfaces:**
- Helpers：
  ```ts
  export interface WebSocketAuthSnapshot {
    apiSecretConfigured: boolean;
    viaSharedSecret: boolean;
    hasSession: boolean;
    hasApiKey: boolean;
  }
  export function isWebSocketUpgradeAuthorized(
    pathname: string,
    auth: WebSocketAuthSnapshot
  ): boolean {
    if (auth.viaSharedSecret || auth.hasSession || auth.hasApiKey) return true;
    if (requiresBearerSession(pathname)) return false;
    return !auth.apiSecretConfigured;
  }
  ```
- LocalHTTPService import helper；upgrade handler 改为异步流程（保留原有同步错误处理/socket.destroy；可 `void (async () => { ... })().catch(...)`）：
  - URL 仍仅允许 `/v1/voice/stt`；
  - `viaSharedSecret = apiSecret ? subprotocol includes liri-auth-${apiSecret} || verifyRequestAuth(req, apiSecret) : false`；
  - 若 `!viaSharedSecret` 且 `(apiSecret || requiresBearerSession(url))`：`hasSession = await hasValidBearerSession(req)`；`hasApiKey = !hasSession && verifyApiKeyRequest(req) !== null`；
  - 调 `isWebSocketUpgradeAuthorized(url, {apiSecretConfigured: Boolean(this.apiSecret), viaSharedSecret, hasSession, hasApiKey})`；false ⇒ 401+destroy+return；
  - 通过后保留 head 回填与 upgradeSTTStreamConnection。
- 注意 upgrade 回调需保证异步异常不会漏到 uncaught。

**Steps:**
- [x] **Step 1: 写失败测试**（保存/恢复 env LIRI_HTTP_HOST、FEATURE_REQUIRE_BEARER）：
  - 暴露（0.0.0.0）：仅无凭据 ⇒ false（当前旧逻辑未接入，测试 helper 缺失失败）；session/apiKey/共享密钥任一 ⇒ true；
  - 回环（127.0.0.1）未配置 apiSecret 无凭据 ⇒ true；配置 apiSecret 且无共享密钥/会话/API key ⇒ false；配置 apiSecret + viaSharedSecret ⇒ true；
- [x] **Step 2: 验证失败**：helper 缺失/判定不符。
- [x] **Step 3: 最小实现**：helper + upgrade 接线。
- [x] **Step 4: 验证通过**：新测试 + requireBearer/exposedAuthSatisfied/认证回归。
- [x] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 暴露部署 WS 无凭据被拒；session/apiKey/共享密钥可接入；
- 回环未配置 apiSecret 行为保持；配置 apiSecret 后需共享密钥/会话/API Key；
- 仅 `/v1/voice/stt` 允许升级，head 回填与错误处理不变。

## Review Focus

- 共享密钥校验保持原 subprotocol/header 逻辑；未配置时不接受任意 `liri-auth-` 子协议；
- 异步 upgrade 处理 catch 中销毁 socket；
- 不在 helper 内做 IO（纯判定可测）；
- 测试恢复环境变量。
