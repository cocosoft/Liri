# Liri 本地优先 / openliri 云端认证 Phase 0 契约与威胁模型

> 日期：2027-01-01
> 状态：Phase 0 契约草案（实施前评审基线；不实现云端服务或客户端功能）
> 主方案：[local-first-cloud-multitenant-auth-solution-20270101.md](./local-first-cloud-multitenant-auth-solution-20270101.md)
> 配套规则：[local-first-boundary.md](../rules/local-first-boundary.md)（LF01–LF12）
> 配套计划：[local-first-cloud-phase0-plan-20270101.md](./local-first-cloud-phase0-plan-20270101.md)
> 适用范围：OIDC/OAuth2 客户端配置、token/租户声明、云端 API v1 草案、错误与审计、数据分类、威胁模型、Issue 范围治理、feature flag/回滚。

---

## 1. 目标与完成定义

Phase 0 只固化边界、契约与治理规则，不实现 `auth-service`、`tenant-service`、`cloud-console` 或 Liri 客户端云账号功能。

**Phase 0 完成必须满足**：
1. 主方案 §0.1 核心不变量已固化，且本地优先规则 `LF01–LF12` 已接入 `AGENTS.md`。
2. OIDC/OAuth2 客户端配置、token/租户声明、云 API v1 草案、错误/审计/数据分类与威胁模型已形成可评审契约。
3. Issue 范围标签与 triage 规则落地；存量 issue 的标注按流程执行（需要 GitHub 权限，作为 Phase 0 尾项跟踪）。
4. 明确云端入口 feature flag/回滚原则，任何云端实现不得回流污染本地默认路径。
5. Phase 1 的实现输入、负向安全测试清单与阶段退出条件可被直接引用。

**非目标**：本文件不替代主方案；不引入云端运行时依赖；不改变 `liri-website` 静态部署；不修改既有 principal/scoped 基础设施的语义。

---

## 2. 信任边界与数据流

```
[用户/系统浏览器]
      │ 1. Authorization Code + PKCE（loopback / Device Flow）
      ▼
[auth-service @ auth.openliri.com] ── 统一身份/租户数据权威 ── [tenant-service]
      ▲                                                   │
      │ 2. Bearer access token（aud=openliri-cloud-api）    │ membership/RBAC
      │                                                       ▼
[Liri Desktop 主进程/CLI] ── 3. HTTPS + Bearer ──▶ [cloud-gateway / cloud-api @ api.openliri.com]
      │                                                   │
      └─ 本地 ~/.pyapp（单用户，默认不上传）                └─ 云端会话/工作区/模型代理/配额计费

[cloud-console @ console.openliri.com] ── 服务端 BFF 会话/CSRF ──▶ auth/api
[liri-website @ openliri.com] ── 仅静态链接跳转 ──▶ cloud-console（不处理 token/回调/数据）
```

**信任边界**：
- Liri 本地 API（回环 `/v1/*`）与云端 API 是两套独立认证边界，令牌不互通。
- 只有 `auth-service` 签发云访问令牌；云端业务服务通过 JWKS 校验并自行做租户授权。
- `cloud-console` 的浏览器凭据仅在服务端会话；`liri-website` 不处于认证链路。
- 同一 OS 用户内的桌面/CLI/daemon 共享本地边界，但 refresh token 只能由单一 token owner 持有/刷新。

---

## 3. OIDC/OAuth2 客户端配置契约

> 以下域名、client_id 与 TTL 为默认契约值；实现前若调整，必须同步更新本文件与安全评审，不得放宽重定向、PKCE 或凭据存储约束。

### 3.1 身份提供方与端点

| 项 | 默认值 |
|---|---|
| Issuer | `https://auth.openliri.com` |
| Discovery | `https://auth.openliri.com/.well-known/openid-configuration` |
| JWKS | `https://auth.openliri.com/jwks.json` |
| 授权端点 | `https://auth.openliri.com/oauth/authorize` |
| Token 端点 | `https://auth.openliri.com/oauth/token` |
| 撤销端点 | `https://auth.openliri.com/oauth/revoke` |
| Device 授权端点 | `https://auth.openliri.com/oauth/device_authorization` |
| 租户切换扩展端点 | `https://auth.openliri.com/oauth/tenant/switch` |
| API audience | `openliri-cloud-api` |
| 默认 scopes | `openid profile email offline_access cloud.api` |

### 3.2 客户端注册

| 客户端 | client_id（默认） | 类型 | 授权方式 | 回调/令牌约束 |
|---|---|---|---|---|
| Liri Desktop | `liri-desktop` | Public | Authorization Code + PKCE | loopback `http://127.0.0.1:{port}/callback`；无 client secret |
| Liri CLI | `liri-cli` | Public | 优先 loopback；无浏览器/无回调时 Device Flow | 无 client secret；独立授权会话或 token owner IPC |
| `cloud-console` | `liri-cloud-console` | Confidential/BFF | 服务端 Authorization Code + PKCE | 服务端回调 `https://console.openliri.com/auth/callback`；refresh token 仅服务端持有 |
| 服务到服务 | 按服务主体注册 | Confidential/workload | client credentials / mTLS / 受管工作负载身份 | 不使用用户 refresh token；最小 scope |

### 3.3 流程与安全参数默认值

| 项 | 契约 |
|---|---|
| PKCE | 仅允许 `S256`；拒绝 `plain`、缺失或校验失败 |
| `state` | 客户端生成高熵随机值，回调必须精确匹配；一次性使用并绑定当前授权会话 |
| `nonce` | OIDC 授权请求必须携带，ID token 必须匹配 |
| Redirect URI | 精确匹配注册值；拒绝通配符、开放重定向、未登记 `localhost` 路径；loopback 仅允许 `127.0.0.1` 固定路径与受控临时端口 |
| 浏览器要求 | 系统浏览器；禁止内嵌 WebView 收集云账号密码 |
| 授权码 | 一次性、短时有效；建议默认 60 秒 |
| Access token | 短期有效；建议默认 600 秒；业务服务按 JWKS 校验签名、`iss`、`aud`、`exp`/`nbf` |
| Refresh token | 不透明字符串；每次刷新轮换；建议空闲有效期 30 天、绝对有效期 90 天；检测到旧 token 重放时撤销整个 family |
| Device Flow | 设备码/用户码短时有效、一次性使用；轮询遵守 `interval`/`slow_down`；用户码与轮询服务端限流 |
| 时钟偏差 | 服务端/客户端校验允许受控偏差（建议 ≤60 秒），不得无限放宽 |
| 签名算法 | 允许列表（如 `RS256`/`ES256`），拒绝 `none` 与未允许算法；支持 JWKS `kid` 轮换重叠 |

**流程要求**：
1. 客户端生成 `code_verifier`、`state`、`nonce`，启动 loopback 监听（或发起 Device Flow）。
2. 通过系统浏览器访问授权端点；认证服务完成认证/必要二次验证/授权同意后回跳。
3. 客户端校验 `state`，用授权码 + `code_verifier` 调用 token 端点；public client 不带 client secret。
4. 客户端校验 ID token；access token 仅由云端 API 按签名/受众/租户声明校验。
5. refresh token 存入 OS 安全存储；access token 仅内存；禁止把 token 放入 URL/日志/遥测。
6. 刷新失败区分网络/5xx 与 `invalid_grant`；登出调用撤销端点并清本地凭据；离线登出也必须清本地并标记待撤销。
7. 租户切换通过 `POST /oauth/tenant/switch` 携带有效 refresh token 与目标 `tenant_id`；服务端校验成员关系后重新签发 access token；不得在业务 API 中接受未校验的 tenant 参数完成切换。

---

## 4. Token 与租户声明契约

### 4.1 Access token

至少包含以下 claims（自定义 claim 命名在实现前固定一次，不在客户端散落字符串）：

| Claim | 要求 |
|---|---|
| `iss` | 精确等于 issuer |
| `sub` | 稳定用户 ID（不透明，不使用邮箱作为主键） |
| `aud` | 包含 `openliri-cloud-api` |
| `exp` / `iat` | 有效期与签发时间；校验允许的时钟偏差 |
| `nbf` | 如使用则按同一时钟偏差校验 |
| `jti` | 唯一 token ID，用于撤销/审计关联 |
| `scope` | 空格分隔 scope；仅含已授予的最小 scope |
| `tid` | 租户作用域 API 必须包含当前 active tenant；非租户全局 API 可省略，但不得由客户端自报替代 |
| `client_id` | 签发客户端标识，便于审计与撤销 |
| `amr` | 可选：认证方法（如二次验证/重新认证），不承载敏感信息 |

**禁止**：把邮箱/手机号等不必要 PII、平台管理员权限、客户端可控的任意权限表放入 access token；平台级权限使用独立服务/主体身份。

### 4.2 ID token

- 仅用于 OIDC 登录身份展示与服务端会话建立；不作为云端业务 API 的授权凭证。
- 校验签名、`iss`、`aud`（client_id）、`nonce`、`exp`；只携带必要的 `sub`/`name`/`email`/`email_verified` 等标准 claims。
- `cloud-console` 在 BFF 服务端完成校验后建立服务端会话；浏览器不持久化 token。

### 4.3 Refresh token

- 不透明字符串，不作为 JWT 暴露给客户端解析；服务端仅保存哈希/受保护记录与 token family 元数据。
- 每次刷新轮换旧 token；旧 token 重用触发 family 撤销与安全审计。
- 按 `issuer + client_id + account_id` 隔离本地存储；同一 OS 用户单一 token owner 串行刷新。
- 撤销支持：单 token、单会话/family、账号全部会话（登出/高风险操作）。

### 4.4 服务端校验顺序

1. 校验传输与目标服务（TLS、issuer、audience、算法允许列表）。
2. 校验签名（JWKS `kid`，缓存与轮换重叠）、`exp`/`nbf`（受控时钟偏差）、`iss`、`aud`。
3. 解析 `sub`/`tid`/`scope`/`jti`；对租户作用域 API 必需 `tid`，否则拒绝。
4. 在服务端校验成员关系与资源租户归属（统一 policy + 数据层过滤）；失败返回统一错误并 fail-closed。
5. 对敏感操作要求近期重新认证或更强的服务端校验（按 §4.5）。
6. 写审计事件（不含 token/授权码/密码）。

### 4.5 租户切换与授权不变量

- 租户切换必须由 `auth-service` 在校验 refresh token 有效性与目标租户 membership 后重签 access token；目标租户不存在/无权限时返回统一拒绝，不泄露租户存在性。
- 旧 access token 在短期 TTL 内可能仍有效，客户端切换后不得继续使用；敏感操作必须重新校验当前成员关系。
- 最后 owner 不可被移除/降级/退出；邀请必须租户范围、带过期时间、单次使用、可撤销；被移除成员不可刷新/获得新 access token。

---

## 5. 云端 API v1 草案

### 5.1 通用约定

| 项 | 契约 |
|---|---|
| Base URL | `https://api.openliri.com/v1` |
| 认证头 | `Authorization: Bearer <access_token>`；身份只从 token 取 |
| 租户标识 | 默认由 token `tid` 决定；不接受客户端自报作为授权依据；若有租户路径参数必须与 token 一致并再次校验 membership |
| 请求追踪 | 服务端生成并返回 `X-Request-Id`；日志/审计/错误响应关联该 ID |
| 幂等 | 创建/上传/写操作必须支持 `Idempotency-Key`；同一 key 重放返回一致结果；无幂等键的非幂等请求客户端不得自动重试 |
| 版本化 | 路径前缀 `/v1`；破坏性变更升版本；客户端显式声明版本 |
| 分页 | 游标分页：`limit`（建议默认 20、最大 100）+ `cursor`；响应返回 `nextCursor` |
| 限流 | 返回 429 时带 `Retry-After`；服务端对认证/租户/写操作分别限流 |
| 请求限制 | 服务端校验 body 大小、超时、字段长度与类型；超出返回 400/413 而非 500 |
| CORS | 仅允许精确来源白名单（控制台等）；禁止带凭据的 `*` |
| 安全响应头 | 控制台 HTML 使用 CSP、HSTS、`X-Content-Type-Options` 等；Cookie `HttpOnly; Secure; SameSite` |

### 5.2 Phase 1 最小端点草案

| 方法与路径 | 作用 | 关键约束 |
|---|---|---|
| `GET /v1/me` | 返回当前用户与 active tenant/成员关系摘要 | 身份只来自 token；不返回敏感凭据 |
| `GET /v1/tenants` | 返回当前用户所属租户与角色摘要 | 只返回 membership 范围内的租户 |
| `POST /v1/tenants` | 创建租户 | 创建者成为 owner；需登录；写审计 |
| `GET /v1/tenants/{tenantId}/members` | 查看成员 | owner/admin 可见；按权限过滤敏感字段 |
| `POST /v1/tenants/{tenantId}/invitations` | 创建邀请 | owner/admin；角色合法、过期时间、单次使用、审计 |
| `PATCH /v1/tenants/{tenantId}/members/{userId}` | 修改成员角色 | 禁止移除/降级最后 owner；不可越权提升；审计 |
| `DELETE /v1/tenants/{tenantId}/members/{userId}` | 移除成员/退出 | 禁止移除最后 owner；被移除成员刷新/新 token 被拒 |
| `GET/POST /v1/workspaces` | 云端工作区列表/创建 | 仅返回 token `tid` 范围内资源；创建/写入 + 幂等键 |
| `GET/POST /v1/sessions` | 云端会话列表/创建 | 租户+用户范围过滤；不以本地会话路径冒充云端会话 |

> Phase 3 的模型代理/配额计费/显式同步/上传路径在 Phase 1 契约稳定后再补充；不得先于认证与租户隔离落地。

### 5.3 错误响应契约

```json
{
  "error": {
    "code": "TENANT_FORBIDDEN",
    "message": "Requested resource is not available for the active tenant.",
    "requestId": "req_01J..."
  }
}
```

| HTTP 状态 | 典型 `code` | 客户端行为 |
|---|---|---|
| 400 | `VALIDATION_FAILED` | 展示输入问题，不自动重试 |
| 401 | `UNAUTHENTICATED` / `TOKEN_EXPIRED` | 单次刷新并重试；失败则要求重新登录 |
| 403 | `FORBIDDEN` / `TENANT_FORBIDDEN` | 展示无权限；不提示资源是否存在；不重试 |
| 404 | `NOT_FOUND` | 按统一策略展示；不泄露跨租户资源存在性 |
| 409 | `CONFLICT` | 展示冲突并让用户显式解决（如同步冲突） |
| 429 | `RATE_LIMITED` | 按 `Retry-After` 退避；不无限重试 |
| 5xx | `INTERNAL_ERROR` | 可有限重试幂等请求；本地功能不受影响 |

**错误响应禁止**：返回 token、授权码、客户端密钥、堆栈、跨租户资源信息或用户敏感数据。

---

## 6. 数据分类、审计与生命周期

### 6.1 数据分类

| 类别 | 示例 | 存放/边界 | 默认策略 |
|---|---|---|---|
| 本地数据 | 本地会话/项目/文件/设置 | `~/.pyapp`；当前 OS 用户边界 | 不因登录自动上传；默认离线可用 |
| 云端内容 | 云端会话/工作区/任务/工作区文件 | 云端权威；客户端按账号/租户/用户分桶缓存 | 服务端租户隔离；敏感缓存加密/受 ACL 保护；可导出/删除（按流程） |
| 凭据 | refresh/access token、授权码、client secret、签名密钥 | OS 安全存储 / 服务端密钥管理 | 最小暴露、不落日志/遥测、轮换与撤销；禁止明文 fallback |
| 审计 | 登录/刷新/撤销/租户/成员/敏感操作/拒绝事件 | 云端审计存储 | 不含 token/密码/PII 原文；按合规留存；完整性保护 |
| 公开内容 | 官网营销/文档/下载 | `liri-website` 静态产物 | 无密钥/数据库/认证后端；无 token 透传 |

### 6.2 审计事件最小字段

`eventId`、`occurredAt`、`actorType`、`actorId`、`tenantId`（适用时）、`action`、`resourceType`、`resourceId`（适用时）、`result`、`requestId`、`clientId`（适用时）、`reasonCode`（失败时）。

**最小必需动作**：登录成功/失败、token 刷新/撤销、租户切换、租户创建/删除、邀请创建/接受/撤销、成员添加/移除/角色变更、跨租户拒绝、敏感操作（如删除租户/转交所有权/撤销全部会话）。

### 6.3 生命周期与隐私

- 本地数据默认不上行；上传必须显式范围预览/脱敏/确认/可撤回。
- 删除本地不自动删除云端；删除云端不自动删除本地；跨域删除需明确范围并确认。
- 云端提供账号/租户数据导出、账号删除/退出租户、租户删除与备份留存期说明；删除请求有可验证状态与审计记录。
- 适用法域的隐私告知、同意、留存期限与数据驻留要求在上线前完成合规评审；未评审不得对外宣称合规结论。

---

## 7. 威胁模型

### 7.1 资产与攻击面

**资产**：refresh token、access token、授权码、签名密钥、client secret、租户数据、本地数据、本地 `/v1/*` 管理面、审计日志、静态官网完整性。

**攻击面**：系统浏览器/重定向、loopback 回调、本机多进程/本地 IPC、渲染进程、日志/遥测/崩溃报告、本地缓存、静态官网链接、控制台 BFF/CORS、云端 API 输入、内部服务调用、DNS/边缘代理配置。

### 7.2 威胁与缓解/验证矩阵

| ID | 威胁/攻击路径 | 影响 | 缓解（对应规则） | 验证（对应主方案 §9） |
|---|---|---|---|---|
| T1 | refresh token 被明文配置/日志/崩溃报告/渲染进程窃取 | 账号接管 | LF05/LF06：OS 安全存储、主进程独占、最小暴露、轮换/撤销、日志脱敏 | Token 存储与日志、登出与切换 |
| T2 | 授权码被拦截或重定向劫持；PKCE 降级/state 缺失 | 账号接管 | §3.3 精确 loopback、S256、state/nonce、短时一次性 code、禁止 WebView | 登录流程（负向）、Device Flow 安全 |
| T3 | 多进程并发刷新同一 refresh token 触发重放/会话撤销或令牌风暴 | 可用性/被迫登出 | LF06：单一 token owner、单飞、单次 401 重试、退避 | Token 生命周期 |
| T4 | 客户端伪造 tenant 头/路径参数/跨租户 ID IDOR | 跨租户数据泄露 | LF08：token `tid`、服务端统一 policy、数据层过滤、fail-closed | 云端租户隔离、租户切换 |
| T5 | 云端 token 被用于本地 `/v1/*` 或映射为本地管理员 | 本机权限提升 | LF02：两套认证中间件、令牌不互通、负向测试 | 本地 API 边界 |
| T6 | 切换账号/租户后旧缓存或迟到响应写回新作用域 | 跨账号/租户泄露 | LF09：不透明分桶键、清理/隔离、epoch 丢弃迟到响应 | 登出与切换、本地/云端数据边界 |
| T7 | 官网/控制台开放重定向、CSRF、CORS 配置过宽窃取授权码/token | 账号接管 | LF04：固定允许列表、BFF 会话、CSRF、精确 CORS、安全头 | 控制台安全、liri-website 部署 |
| T8 | 登录后自动上传本地数据/把密钥随会话上传 | 数据泄露/合规风险 | LF07：默认不上传、显式范围预览/脱敏/可撤回、云端权威冲突显式解决 | 本地/云端数据边界、同步冲突 |
| T9 | JWKS/签名密钥泄露或算法校验宽松（如接受 none） | 伪造 token/越权 | §3.1/§4.4：算法允许列表、JWKS 轮换重叠、短 TTL、撤销与事件响应 | Token 生命周期、Token 存储与日志 |
| T10 | 云服务故障/刷新失败导致本地功能不可用或重试风暴 | 本地不可用 | LF01/LF11：本地优先、错误区分、退避、非幂等不自动重试 | 本地单用户离线使用、云服务不可用 |
| T11 | 审计日志/错误消息泄露 token、授权码、PII | 隐私泄露/二次攻击 | §5.3/§6.2：最小字段、脱敏、禁止敏感错误详情 | 隐私与生命周期、Token 存储与日志 |
| T12 | 静态官网被逐步塞入认证后端/数据库/密钥 | 架构错位/安全边界失控 | LF04：静态构建/部署门禁、独立控制台、代码评审 | liri-website 部署、Issue 治理 |
| T13 | 邀请/最后 owner/角色变更滥用 | 租户劫持或失管 | LF08：最后 owner 不变量、邀请过期单次、敏感操作重认证、审计 | 租户不变量 |
| T14 | 本地功能新增租户约束扩散，本地单用户路径回归 | 本地可用性回退/改造面扩大 | LF03/LF12：默认单用户、范围标签、评审检查、例外登记 | Issue 治理 |

### 7.3 残余风险与实施前必验项

- 真实域名/DNS/证书/边缘代理配置：Phase 1/4 部署时验证，任何路径分流不得把认证后端放进静态官网。
- 平台安全存储可用性（尤其 Linux Secret Service）：Phase 2 在 Windows/macOS/Linux 实际环境验证 fail-closed 行为与明确提示。
- 法域合规/数据驻留：上线前由合规评审补充具体结论，不在本草案中虚构。
- 第三方依赖与供应链：认证/令牌/加密相关依赖进入 Phase 1 前完成版本锁定与安全评估。

---

## 8. Issue 范围标签与 triage 规则

### 8.1 标签定义

| 标签 | 含义 | 默认归属/处理 |
|---|---|---|
| `scope:local` | 仅本地单用户可达或本地安全性/正确性/数据丢失问题 | Liri 本机优先级修复/回归 |
| `scope:cloud-tenant` | 仅云端多用户/多租户可达的隔离、RBAC、计费/配额问题 | 云端服务 backlog，需云端 owner 与阶段 |
| `scope:both` | 本地与租户语义耦合，需要拆分本地保护和云端分支 | 先保本地安全边界，云端租户部分单独验收 |

### 8.2 Triage 流程

1. 新 issue 进入时按“不登录、单机、单用户”条件判断本地是否可达；可达即至少标 `scope:local`。
2. 若仅登录后/多租户云端路径可达，标 `scope:cloud-tenant` 并指定云端 owner/阶段；不阻塞本地发布。
3. 若两者都有影响，标 `scope:both`，拆成“本地保护验收”和“云端租户验收”两个完成条件。
4. 任何本地可达安全/正确性/数据丢失问题不得因存在租户标签而关闭或延期为云端 backlog。
5. 存量 open issues 在 Phase 0 尾项中按该流程标注；需要 GitHub 权限，执行时记录范围/日期/执行人，不伪造已完成数量。

### 8.3 评审与例外

- 代码评审新增本地 handler/service/config/storage 时核对 `LF01–LF10`；混合型变更必须说明本地默认路径与云端分支的边界。
- 规则例外须在 PR/评审记录登记：规则 ID、路径/范围、理由、负责人、到期/复核条件。
- 既有租户相关代码不删除；清理按 `tenant-scope-adjudication.md` 触发条件与 `code-deletion.md` CD01–CD07 执行。

---

## 9. Feature Flag、上线与回滚原则

- 云端入口与云账号功能必须可关闭（配置/feature flag/构建变体），默认不改变本地体验；Phase 2 完成前不默认开启。
- flag 关闭或云服务不可用时：本地功能保持可用；云端入口显示不可用/离线；不残留自动重试或启动阻塞。
- Phase 2 客户端入口 flag 名称已定为 `CLOUD_ACCOUNT`（默认 false）与 `CLOUD_SYNC`（默认 false），在 Phase 2 实现时登记到 `packages/kernel/src/core/featureFlags.ts` 单一事实源；env 覆盖遵循既有 `FEATURE_<NAME>` 约定。Phase 1 云端服务自身使用 `CLOUD_AUTH_*` 运行配置，不使用客户端 flag。
- 回滚：关闭云端入口即可恢复纯本地体验；回滚不得删除本地数据；不得破坏模型供应商 OAuth/API Key。
- 云服务上线前必须具备部署/回滚、密钥轮换与事件响应预案；认证/租户契约变更先更新本文件与主方案。

---

## 10. Phase 0 完成清单与移交

| 项 | 状态 | 说明 |
|---|---|---|
| 主方案 v2 落盘 | 已完成 | `local-first-cloud-multitenant-auth-solution-20270101.md` |
| 本地优先规则文件 `LF01–LF12` | 已完成 | `.trae/rules/local-first-boundary.md` |
| AGENTS.md 索引/速查/计数接入 | 已完成 | 见 `AGENTS.md` 第二层、快速索引、规则体系说明 |
| Phase 0 契约与威胁模型 | 已完成（草案） | 本文件；进入 Phase 1 前完成评审签署 |
| Phase 0 执行计划 | 已完成 | `local-first-cloud-phase0-plan-20270101.md` |
| 存量 Issue 范围标注 | 待执行（需 GitHub 权限） | 按 §8.2 流程执行；记录范围/日期/执行人 |
| 契约评审/威胁模型签核 | 首轮独立审查已完成（2027-01-01）；staging 前复核 | 独立 reviewer 对照契约/威胁模型审查 `services/cloud-auth`；Critical/Important 已修复并测试 |
| feature flag 名称登记 | 名称已定；待 Phase 2 登记 | `CLOUD_ACCOUNT` / `CLOUD_SYNC`，默认 false；见 §9 |

**移交 Phase 1 的输入**：本文件 §3–§6 的契约、§7 威胁矩阵、§8 triage 规则、§10 未完成项；Phase 1 实现与测试必须逐项映射主方案 §9 与本文 §7.2。
