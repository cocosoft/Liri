# Bearer token 空白解析统一方案

- Issue: [#963](https://github.com/cocosoft/Liri/issues/963) `[security][auth] Bearer token 空白变体解析不一致：门禁 trim 通过但 resolveRequestPrincipal 不 trim，身份回落 LOCAL_PRINCIPAL 绕过租户隔离（P2）`
- 日期：2026-12-27
- 关联文件：`app/src/infrastructure/http/requestIdentity.ts`、`app/src/infrastructure/http/handlers/auth-handlers.ts`、`app/tests/http/bearerWhitespaceIdentity.test.ts`（新增）

## 目标

所有 Bearer token 解析统一 trim；同一请求的门禁判据与身份解析一致；空白变体不会造成认证通过但身份回落 LOCAL_PRINCIPAL。

## 方案

### Task 1（TDD）：统一解析

**Files:**
- Modify: `app/src/infrastructure/http/requestIdentity.ts`
- Modify: `app/src/infrastructure/http/handlers/auth-handlers.ts`
- Test: 新建 `app/tests/http/bearerWhitespaceIdentity.test.ts`

**Interfaces:**
- `requestIdentity.resolveRequestPrincipal`：`const token = header.slice(7).trim();`（hasValidBearerSession 已 trim 保持不变）；
- `auth-handlers.extractBearerToken`：`return authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';`
- `auth-handlers.checkAdminRequest`：`const token = authHeader.slice(7).trim();`
- （LocalHTTPServiceHelpers.extractBearerToken 已 trim，无需改。）

**Steps:**
- [x] **Step 1: 写失败测试**（注入 authTokens，afterEach 清理；保存恢复 env LIRI_HTTP_HOST 等如需要）：
  - `authTokens.set('tok-1', {username:'alice', permissions:['read','write'], tenantId:'acme', expiresAt: Date.now()+60_000})`；
  - req headers `{authorization: 'Bearer  tok-1'}`（Bearer 后两个空格）：`hasValidBearerSession` true 且 `resolveRequestPrincipal(req)` 返回 tenantId 'acme'、userId 'alice'（当前返回 local/local 失败）；
  - 尾随空格 `'Bearer tok-1  '` 同样正确；
  - `checkAdminRequest` 对 `Bearer  <admin-token>`（admin session）返回 'ok'（当前 401/unauthorized 失败）；
  - `handleAuthLogout`/`extractBearerToken` 空白变体能删除 token（可选）；
  - 空/仅空白 Bearer：hasValidBearerSession false、resolveRequestPrincipal 返回 LOCAL_PRINCIPAL、checkAdminRequest 'unauthorized'（既有语义保持）。
- [x] **Step 2: 验证失败**：身份回落/checkAdmin 不一致。
- [x] **Step 3: 最小实现**：四处 trim 统一。
- [x] **Step 4: 验证通过**：新测试 + requestIdentity/requireBearer/authSessionSecurity/AuthAdminCheck 回归。
- [x] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- `Bearer  token`/`Bearer token  ` 在门禁、principal、admin、me/logout 解析一致；
- 空白 token 视为未认证；无 token/非 Bearer 行为不变；
- 既有认证/权限/租户测试全部通过。

## Review Focus

- 仅 trim token 首尾，不改 token 内部字符（token 无空格）；不改变 `startsWith('Bearer ')` 判定；
- 多空格场景 slice(7) 后 trim 仍得到 token；
- 测试清理 authTokens 注入会话，避免跨测试污染；
- 不改变 LOCAL_PRINCIPAL 缺失/无效时的回退语义（仅让合法 token 正确命中 session）。
