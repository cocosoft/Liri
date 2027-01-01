# openliri 云端认证与租户 Phase 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** 按主方案 Phase 1 在独立可部署目录 `services/cloud-auth` 实现认证/租户 MVP 的首个可运行切片，并通过负向安全测试锁定 PKCE、refresh 轮换/重放撤销、租户隔离与最后 owner 不变量。

**Architecture:** 独立 Bun/TypeScript 服务：`bun:sqlite` 持久化用户/租户/成员/邀请/会话/授权码/refresh token/设备码/审计；`node:crypto` 实现 ES256 JWT/JWKS、scrypt 密码哈希与 PKCE 校验；HTTP app 以纯 Request→Response 可测形态承载 OIDC 与 `/v1` 端点，`Bun.serve` 只做运行时包装。不依赖桌面端/静态官网，不引入外部运行时依赖。

**Tech Stack:** Bun 1.4 / TypeScript / `bun:sqlite` / `node:crypto` / `bun:test`；目录 `services/cloud-auth`。

**Spec:** `.trae/specs/local-first-cloud-multitenant-auth-solution-20270101.md`、`.trae/specs/local-first-cloud-phase0-contract-20270101.md`

## Global Constraints

- 不修改 `app/`、`client/`、`liri-website`；不把云 token 接入本地 `/v1/*`；不引入本地租户分区（LF01–LF04）。
- access token 通过 ES256 JWT 签发，必须校验签名、`iss`、`aud`、`exp`/`nbf` 与允许算法；拒绝 `none` / 未知算法 / 未注册 `kid`。
- refresh token 只存哈希，轮换；旧 token 重放必须撤销整个 family 与会话；token/授权码/密码不得进入日志/审计事件。
- 租户权限服务端权威：所有租户资源按 active tenant 与成员角色校验，跨租户拒绝；最后 owner 不可移除/降级/退出。
- 不引入 Mock 生产逻辑；测试使用真实内存 SQLite、真实 ES256 签名与真实密码哈希。
- 只在独立服务目录新增文件；不改仓库锁文件/不追加第三方依赖。

## Review Focus

- 授权码 PKCE 降级或重放：`code_challenge_method` 非 `S256`、错误 `code_verifier`、授权码第二次使用都必须被拒绝并保持一次性语义。
- 并发/重放 refresh token：旧 token 再次使用必须撤销 family 与会话，使已签发 access token 也失效（通过 session 校验），而不是只返回错误。
- 跨租户/越权：客户端伪造 `tenant_id`、访问未加入租户、admin 提升 owner、移除最后 owner 都必须被服务端拒绝。
- 凭据泄露面：任何响应/审计/错误都不得返回或记录 token、授权码、密码；refresh token 不得在数据库中明文存储。
- 本地—云端边界：服务新增的 `/v1` 端点属于云端 API，不得被 `app/` 本地 `/v1` 复用或导入；服务测试路径不得写真实 `~/.pyapp` 数据。

---

### Task 1: 脚手架、配置、密码学与 JWT/JWKS

**Files:**
- Create: `services/cloud-auth/package.json`
- Create: `services/cloud-auth/tsconfig.json`
- Create: `services/cloud-auth/bunfig.toml`
- Create: `services/cloud-auth/README.md`
- Create: `services/cloud-auth/src/types.ts`
- Create: `services/cloud-auth/src/errors.ts`
- Create: `services/cloud-auth/src/config.ts`
- Create: `services/cloud-auth/src/crypto.ts`
- Create: `services/cloud-auth/src/jwt.ts`
- Create: `services/cloud-auth/tests/jwt.test.ts`

**Interfaces:**
- Consumes: Node built-ins `node:crypto`；Bun test。
- Produces: `CloudAuthConfig`/`OAuthClient`、`HttpError`、`createDefaultConfig()`、`JwtKeyRing`（`sign`/`verify`/`jwks`/`rotate`）、密码/PKCE/随机 token 工具。

- [x] **Step 1: 写失败测试验证 PKCE/JWT/JWKS 安全语义**

覆盖：S256 校验、错误 verifier 拒绝、JWT 签名/验签、拒绝 `alg=none`/未知 `kid`/错误 `iss`/`aud`/过期 token、`rotate()` 后旧 token 仍可验、新 token 使用新 `kid`。

- [x] **Step 2: 实现配置/错误/加密/JWT 模块**

实现 `src/types.ts`、`src/errors.ts`、`src/config.ts`、`src/crypto.ts`、`src/jwt.ts`。

- [x] **Step 3: 运行测试验证通过**

Run（cwd `services/cloud-auth`）：`bun test tests/jwt.test.ts`
Expected: PASS。

---

### Task 2: SQLite 持久化与租户/RBAC/邀请

**Files:**
- Create: `services/cloud-auth/src/store.ts`
- Create: `services/cloud-auth/src/tenantService.ts`
- Create: `services/cloud-auth/tests/tenantService.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `crypto`/`errors`/`types`。
- Produces: `CloudAuthStore`（schema、users/tenants/memberships/invitations/sessions/auth_codes/refresh_tokens/device_codes/audit CRUD、事务）、`TenantService`（createTenant/listMembers/invite/accept/updateRole/remove/assertMembership/listAudit）。

- [x] **Step 1: 写失败测试覆盖租户不变量**

覆盖：创建租户即 owner、邀请单次使用/过期/撤销、admin 不能提升 owner、最后 owner 不可降级/移除/退出、成员移除后 membership 查询失败、跨租户资源查询拒绝、审计不含敏感信息。

- [x] **Step 2: 实现 store 与 tenantService**

SQLite 表全部使用参数化查询；refresh token 只存 SHA-256 哈希；审计事件只落最小字段。

- [x] **Step 3: 运行测试验证通过**

Run（cwd `services/cloud-auth`）：`bun test tests/tenantService.test.ts`
Expected: PASS。

---

### Task 3: OIDC 授权码/PKCE、刷新轮换、撤销、Device Flow、租户切换

**Files:**
- Create: `services/cloud-auth/src/authService.ts`
- Create: `services/cloud-auth/src/cloudAuth.ts`
- Create: `services/cloud-auth/tests/authService.test.ts`

**Interfaces:**
- Consumes: Task 1/2 的 `JwtKeyRing`、`CloudAuthStore`、`TenantService`。
- Produces: `AuthService`：`registerUser`/`loginWithPassword`/web session、`issueAuthorizationCode`/`exchangeAuthorizationCode`、`refreshToken`、`revokeToken`、`verifyAccessToken`、`switchTenant`、Device Flow（start/approve/deny/poll）；`CloudAuth` 组合根。

- [x] **Step 1: 写失败测试覆盖协议与安全负向**

覆盖：PKCE 成功、错误 verifier/redirect 拒绝、授权码一次性；refresh 轮换、旧 refresh 重放撤销 family+session（access token 同时失效）；登出撤销；租户 A/B 隔离；租户切换重签 `tid` 并拒绝非成员；Device Flow pending/approve/token/slow_down/denied/expired。

- [x] **Step 2: 实现 AuthService 与 CloudAuth 组合根**

所有敏感状态进入 SQLite；token 不写入审计；时钟可通过构造参数注入以便测试过期/轮换。

- [x] **Step 3: 运行测试验证通过**

Run（cwd `services/cloud-auth`）：`bun test tests/authService.test.ts`
Expected: PASS。

---

### Task 4: HTTP 端点、错误契约与端到端测试

**Files:**
- Create: `services/cloud-auth/src/httpApp.ts`
- Create: `services/cloud-auth/src/server.ts`
- Create: `services/cloud-auth/tests/httpApp.test.ts`

**Interfaces:**
- Consumes: `CloudAuth`。
- Produces: `createHttpApp(core)`，暴露 OIDC discovery/JWKS/device_authorization/token/revoke/tenant switch/authorize、`/login` 最小表单、`/v1/auth/*`、`/v1/me`、`/v1/tenants*`、`/v1/invitations/accept`、`/health`；`Bun.serve` 启动入口。

- [x] **Step 1: 写失败端到端测试**

覆盖：discovery/JWKS、register/login cookie、authorize→token→/v1/me、跨租户 `/v1/tenants/{id}/members` 拒绝、错误 envelope/OAuth error 格式、`Cache-Control: no-store`、响应不泄露 token/密码。

- [x] **Step 2: 实现 HTTP app 与 server**

按方法/路径注册路由表；统一 `X-Request-Id`；OAuth 端点使用 OAuth 错误格式，`/v1` 使用错误 envelope；Cookie `HttpOnly; Secure; SameSite=Lax`。

- [x] **Step 3: 运行全部测试与类型检查**

Run（cwd `services/cloud-auth`）：`bun test`、`bun run typecheck`
Expected: 全部 PASS / typecheck 0 errors。

---

### Task 5: 文档与阶段记录

**Files:**
- Modify: `.trae/specs/local-first-cloud-phase1-plan-20270101.md`
- Modify: `.trae/specs/local-first-cloud-phase0-contract-20270101.md`（仅在契约有增量时）
- Modify: `.trae/specs/local-first-cloud-multitenant-auth-solution-20270101.md`（Phase 1 进度/证据）

- [x] **Step 1: 记录实现证据与未完成项**

如实记录测试/类型检查输出；未实现的外部部署、邮件发送、console UI、生产密钥管理列入后续。

- [x] **Step 2: 自检并汇报**

核对边界：未修改 `app/`、`client/`、`liri-website`；未引入本地租户分区；未提交无关改动。

---

## 实现记录（2027-01-01，Phase 1 首切片与尾项加固）

- 新增独立服务 `services/cloud-auth`（非 workspace 包，不被 `app/`/`client/` 导入；不触碰 `liri-website`）。
- 已实现：
  - ES256 JWT 签发/验签/JWKS 与密钥轮换重叠；PKCE S256、授权码一次性、redirect 精确/loopback 校验；scrypt 密码哈希与 web session。
  - refresh token 仅存 SHA-256 哈希、轮换、重放检测撤销 family+session、access/refresh 撤销、租户切换重签 `tid`。
  - Device Flow（pending/slow_down/approve/deny/expired/单次使用）、租户/成员/邀请/RBAC/最后 owner 不变量、最小字段审计。
  - HTTP 端点：OIDC discovery/JWKS/authorize/token/revoke/device_authorization/tenant switch、最小 `/login`、`/v1/auth/*`、`/v1/me`、`/v1/tenants*`、错误格式与 `Cache-Control: no-store`。
  - 持久化文件签名密钥库（`src/keyStore.ts`）：原子写、0600 权限、重启复用同一 active key、轮换后保留重叠密钥；生产托管可替换为 KMS/Secret Manager。
  - 固定窗口限流（`src/rateLimit.ts`）：登录/注册/Device 授权/token/authorize/租户写；429 + `Retry-After`；仅显式 `CLOUD_AUTH_TRUST_PROXY=1` 时信任代理头。
  - 请求体上限 `maxBodyBytes=64KiB`（对 Content-Length 与流式读取累计字节都检查，413）；容器部署产物 `Dockerfile` + `.env.example`；`SigningKeyStore`/`RateLimiter` 注入 seam 供 KMS 与共享限流适配。
  - 独立代码审查修复：浏览器 `/oauth/authorize` 未登录跳转 `/login` 并回跳；可信代理右起 hop 取 IP、服务端传入真实 peer IP；`/v1/*` 强制 `cloud.api` scope；OAuth 错误码 RFC 映射；`openid` 强制 `nonce`；`/device` 确认页；邀请撤销 HTTP 端点；Cookie-auth 写操作 CSRF（session `csrfToken` + 双提交兜底）；Device 审批/撤销/租户切换限流；统一 `policy.ts` 权限矩阵；邀请人失权/成员移除会话撤销/最后 owner/邀请 TTL 上限/并发接受校验；refresh 异常不误撤销、审计失败不影响令牌轮换；审计 `requestId` + 哈希链 + 跨租户拒绝审计；流式请求体限制；CORS 环境配置。
  - 生命周期与运维补齐：`store.purgeExpired()` + server 启动/每小时清理；`POST /v1/auth/revoke-all` 账户级撤销；`/oauth/revoke` access token 单 `jti` 撤销且不误伤 refresh/session；`POST /admin/rotate-keys`（admin token 哈希校验）触发密钥轮换并写审计。
  - 邀请邮件投递：`EmailSender`/`WebhookEmailSender`；`exposeInvitationToken` 默认 false，未配置邮件且未显式暴露时创建邀请返回 503，投递失败撤销邀请并返回 502。
  - 邮箱验证与密码找回：`users.email_verified/email_verified_at`（含旧库列迁移）、`email_tokens` 一次性验证/重置 token；注册自动发验证邮件（配置 sender 时）；`POST /v1/auth/email/verification|verify`、`POST /v1/auth/password/reset/request|confirm`；密码重置撤销全部会话；`requireEmailVerification` 可配置并在邀请接受前校验；`exposeEmailTokens` 默认 false。
  - TOTP MFA：带加密的 TOTP secret（AES-256-GCM + `mfa-key` 文件）、恢复码（一次性 hash 存储）、enroll/confirm/disable/status 端点；API `/v1/auth/login` → `/v1/auth/mfa/login` 与浏览器 `/login` → `/login/mfa` 二次验证；RFC 6238 向量与窗口测试。
  - 共享限流：`StoreRateLimiter` 基于 SQLite `rate_limit_buckets`，重启持久化、同机多实例共享；服务端默认 `sqlite`，可配 `memory`。
  - 邮件 outbox：`OutboxEmailSender` + `flushEmailOutbox`，邮件载荷用 data key AES-256-GCM 加密落 `email_outbox`，后台每 10 秒 flush，指数退避重试（默认 5 次，失败标记 failed）；服务端 webhook 邮件默认走 outbox。
  - Passkey/WebAuthn：CBOR/COSE 解析、ES256/RS256 公钥转换、注册与断言验签（RP ID/origin/challenge/UP/signCount）、passkey 第二因素登录与删除；WebAuthn 配置环境变量。
  - Idempotency-Key：`idempotency_keys` 表 + 24h 幂等窗口，租户创建、邀请创建与邀请接受支持同负载重放（`Idempotent-Replayed`）与不同负载冲突（409）。
  - 游标分页：租户/成员/审计列表支持 `limit`（默认 20，最大 100）+ `cursor`/`nextCursor`，非法 cursor/limit 返回 400，跨页无重复。
  - Outbox 运维与部署产物：admin token 保护的 outbox 分页摘要/单条重试端点；`docker-compose.yml` 与 `nginx.conf.example` 反向代理示例。
  - 密钥保留/轮换与审计导出：非 active 签名密钥按保留窗口裁剪（至少覆盖 access TTL+skew）；服务端可配定时轮换；admin `GET /admin/audit/export` 分页导出跨租户审计（含哈希链字段）。
  - Passkey passwordless 首因素登录：`POST /v1/auth/passkeys/login/options` 通用挑战（不泄露账号存在性）+ `POST /v1/auth/passkeys/login` 断言登录并创建会话。
  - 数据生命周期接口：`GET /v1/me/export` 账号数据导出（不含密钥/token）；`DELETE /v1/tenants/{tenantId}` owner 名称确认删除并清理关联数据。
  - 账号注销：`DELETE /v1/account` 校验密码/确认串（MFA 启用时校验 code），阻止共享租户唯一 owner 注销（409），自动清理个人租户及用户关联数据与会话。
  - 浏览器端 Passkey 胶水：`/login` 内建无密码 Passkey 登录脚本，`/login/mfa` 内建 Passkey 第二因素脚本（base64url 编解码、`navigator.credentials.get`、JSON 接口调用与 return_to 跳转）。
  - Outbox 失败告警：可选 `CLOUD_AUTH_ALERT_WEBHOOK_URL`/`TOKEN`，失败批次上报最小摘要（无邮箱/token/载荷），5s 超时。
  - 签名密钥加密文件存储：可选 `CLOUD_AUTH_SIGNING_KEY_PASSPHRASE_FILE`，`EncryptedFileSigningKeyStore` 使用 scrypt+AES-256-GCM 加密签名密钥文件，支持读取 legacy v1 文件并在下次保存时加密。
  - 部署自检脚本：`src/smoke.ts` 检查 `/health`、`/.well-known/openid-configuration` 与 `/jwks.json`（含 ES256 公钥与无私有字段校验）。
  - Passkey 注册仅接受 `fmt=none` 且 `attStmt` 为空（拒绝 packed 等未校验格式）；Passkey-only 账号注销仅需密码+确认串（TOTP 启用时才要求 code）。
  - 跨主机共享限流：`RateLimiter` 支持异步，`CLOUD_AUTH_RATE_LIMIT_STORE=redis` 使用零依赖 RESP 客户端（支持 redis/rediss、AUTH/SELECT）与 Redis Lua 原子固定窗口；Redis 不可用时降级本地固定窗口。
  - 会话管理：`GET /v1/auth/sessions` 列出用户 OAuth 会话；`DELETE /v1/auth/sessions/{sessionId}` 撤销指定会话及刷新令牌，拒绝跨用户撤销。
  - KMS/Secret Manager 外部命令适配：`CommandSigningKeyStore` 通过 `<command> load|save` 子命令与 stdin/stdout JSON 同步加载/持久化签名密钥，可用包装脚本对接 Vault/AWS/GCP CLI。
  - 服务运维：非法 `CLOUD_AUTH_RATE_LIMIT_STORE` 启动校验；SIGTERM/SIGINT 优雅关闭（flush outbox、清理定时器、停止监听、关闭 SQLite）；本地真实进程启动 + 部署自检脚本通过（health/discovery/JWKS）。
  - 云端资源端点：`GET/POST /v1/workspaces`、`GET/POST /v1/sessions`，租户+用户隔离、viewer 只读权限、审计与 `Idempotency-Key` 支持。
  - 配额/用量基础：`GET/PUT /v1/quota`、`GET /v1/usage`、30 天窗口重置、服务端 `recordUsage` 原子记账与超配额 429；owner 管理、admin 查看角色边界。
  - 乐观并发版本：workspaces/cloud_sessions 增加 `version` 字段与迁移；`PATCH` 更新携带 `version`，冲突返回 409 `VERSION_CONFLICT`；`DELETE` 工作区/会话并处理租户用户归属与审计。
  - 会上传内容：cloud_sessions 增加 `content_json`（最大 32KiB JSON），`POST/PATCH /v1/sessions` 存取内容；SDK `CloudSyncClient` 强制确认、先脱敏再上传、更新需 version、可撤回删除。
  - 密码修改：`POST /v1/auth/password/change` 校验当前密码/新密码长度，更新哈希并撤销 OAuth 会话、刷新令牌与 Web 会话，写入审计；保留 `/v1/auth/revoke-all` 仅撤销 OAuth 会话语义。
  - 模型代理：`POST /v1/model-proxy/chat/completions` 服务端凭据转发、`useModel` 角色权限、配额预检、按上游 usage 记账、错误/未配置归一化。
  - 审计外部留存：`exportAuditBatch` 按 `rowid` 游标分批导出到 webhook，失败不推进游标可重试；服务端可配 `CLOUD_AUTH_AUDIT_EXPORT_*` 定时任务。
  - 配额补偿：模型代理响应后允许超配额记账（`allowOverQuota`）避免已消耗用量丢账，后续调用由配额预检 429 拦截。
  - MFA 恢复码轮换：`POST /v1/auth/mfa/recovery-codes/regenerate` 校验密码与有效 MFA 码，事务内替换旧恢复码并写审计，新恢复码仅返回一次。
  - 浏览器账户页：`/account` 需 Web 会话，展示资料与会话、支持撤销会话/改密/登出，使用双提交 CSRF 且不持久化 token。
  - 用量汇总：`GET /v1/usage/summary?from=&to=` 按指标聚合数量/事件数，校验时间范围与角色权限。
  - 用量成本账本：`usage_events.cost_micros` + `CLOUD_AUTH_TOKEN_PRICE_MICROS_PER_1K` 估算 token 成本，汇总返回 `totalCostMicros` 与各指标 `costMicros`。
  - 账单：`POST/GET /v1/billing/invoices`、`POST /v1/billing/invoices/{id}/mark-paid`、`POST /v1/billing/invoices/{id}/void`，owner 生成/标记/作废、admin 查看、跨租户隔离与审计；发票创建支持 `Idempotency-Key`。
  - 账户页 Passkey 管理：`/account` 支持列出/注册/删除 Passkey（复用 WebAuthn options/verify 接口与双提交 CSRF）。
  - 运维统计：`GET /admin/stats`（admin token）返回用户/租户/成员/会话/Passkey/邀请/outbox/审计/用量/账单计数。
  - TOTP 防重放：`mfa_totp.last_used_step` 记录已用时间步，确认/登录/禁用/恢复码轮换均拒绝同一步重复验证码。
  - 管理目录：`GET /admin/users` 与 `GET /admin/tenants`（admin token）支持关键字检索与游标分页，仅返回安全字段。
  - 账单退款：`POST/GET /v1/billing/invoices/{id}/refunds` 登记/分页查询退款，已支付账单累计退款不可超过账单金额，owner/admin 权限与审计。
  - 租户导出：`GET /v1/tenants/{tenantId}/export` owner 导出成员/邀请(去 tokenHash)/工作区/云端会话/配额用量/账单并写审计。
  - 邮件链接页：`GET /verify-email` 与 `GET /reset-password` 使用 URL hash token 调用验证/重置确认接口。
  - 认证入口页：`GET /register`、`GET /forgot-password`，登录页增加注册/找回密码链接，`/account` 加入 return_to 白名单。
- 验证（cwd `services/cloud-auth`）：
  - `bun test` → **101 pass / 0 fail**（46 files，964 expect）
  - `bun run typecheck` → **0 errors**
  - SDK：**17 pass / 0 fail**（9 files，135 expect）
  - 本地服务进程 + `smoke.ts`：`ok: true`（health / discovery / jwks 全部通过）
- 明确未完成/后续（不得在汇报中声称已完成）：
  - 云厂商原生 SDK KMS/KeyProvider 适配器按部署补充（外部命令适配器与 `keyStore` seam 已就绪）；跨主机共享的会话/租户/业务数据存储（当前业务数据仍 SQLite，仅限流已支持 Redis）。
  - 正式 attestation statement 信任链校验（当前政策为 none attestation）；实际 staging 环境部署待执行（自检脚本已就绪）；投递告警仅 webhook 摘要，未接告警平台去重/升级策略。
  - 密钥定时轮换与按年龄裁剪、Idempotency-Key/游标分页完整实现、审计日志外部留存/防删除。
  - staging 部署、TLS/DNS/反向代理、CLI/客户端联调（Phase 2）、控制台 UI（Phase 4）。
  - 存量 Issue 范围标注需 GitHub 权限，仍为 Phase 0 尾项。
