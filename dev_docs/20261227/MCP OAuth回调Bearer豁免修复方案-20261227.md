# MCP OAuth 回调 Bearer 豁免修复方案

- Issue: [#286](https://github.com/cocosoft/Liri/issues/286) `[security][oauth] 暴露部署下 MCP OAuth 回调路径未豁免 Bearer 门控，浏览器授权回调恒 401（P2）`
- 日期：2026-12-27
- 关联文件：`app/src/infrastructure/http/requestIdentity.ts`、`app/tests/infrastructure/http/requireBearer.test.ts`

## 目标

暴露部署下浏览器 OAuth 回调 `GET /v1/mcp/oauth/callback` 可进入回调 handler；其他 MCP 路由仍要求 Bearer；既有豁免语义不变。

## 方案

### Task 1（TDD）：豁免回调路径

**Files:**
- Modify: `app/src/infrastructure/http/requestIdentity.ts`
- Test: `app/tests/infrastructure/http/requireBearer.test.ts`

**Interfaces:**
- `BEARER_EXEMPT_PREFIXES` 追加 `'/v1/mcp/oauth/callback'`；
- 更新顶部注释：说明 MCP OAuth 浏览器回调需要免 Bearer，并注明由 MCPAuthManager 校验一次性 state（5 分钟过期/消费）、handler 校验 server/code；
- 不修改 `requiresBearerSession` 逻辑。

**Steps:**
- [ ] **Step 1: 写失败测试**：
  - `isBearerExemptPath('/v1/mcp/oauth/callback') === true`（含 query 已剥离后的精确路径；也可测尾部子路径）；
  - 暴露部署（`LIRI_HTTP_HOST=0.0.0.0`）下 `requiresBearerSession('/v1/mcp/oauth/callback') === false`，而 `/v1/mcp/tools`、`/v1/mcp/servers` 仍为 true；
  - 既有豁免/非豁免断言保持。
- [ ] **Step 2: 验证失败**：当前回调路径返回 false/需 Bearer。
- [ ] **Step 3: 最小实现**：加入豁免清单与注释。
- [ ] **Step 4: 验证通过**：`requireBearer.test.ts` + `marketplaceMcpRoutes.test.ts` + `mcpServerConfigHandlers.test.ts`。
- [ ] **Step 5: 提交**：随本 issue 修复提交。

## 验收标准

- 暴露部署回调路径不再被 Bearer 门 401；
- 其他 `/v1/mcp/*` 路径仍不豁免；
- 既有 health/a2a/login/register 豁免与 auth/me 等拦截不变；
- 相关测试全部通过。

## Review Focus

- 仅新增单一精确路径，不使用 `/v1/mcp` 宽前缀；
- 注释明确指出 CSRF 防护来源（MCPAuthManager state + 过期/消费），避免被视为无保护放行；
- 不改 LocalHTTPService 共享密钥门（本次只解决暴露 Bearer 门导致的 401）；
- 测试保存/恢复 LIRI_HTTP_HOST 环境变量。
