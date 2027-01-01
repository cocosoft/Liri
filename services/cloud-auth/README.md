# @openliri/cloud-auth

openliri 云端认证与租户服务 MVP（主方案 Phase 1 的首个实现切片）。

## 边界

- 独立可部署的 Bun/TypeScript 服务，不依赖桌面端构建，不被 `app/` 或 `client/` 导入。
- 负责：OIDC/OAuth2 Authorization Code + PKCE、Device Flow、refresh token 轮换/重放撤销、JWKS、租户/成员/RBAC/邀请、审计事件。
- 不负责：静态官网、控制台 UI、云端模型代理/计费/同步（分别属于后续 Phase/独立服务）。
- 凭据：access token 短期 ES256 JWT；refresh token 仅以 SHA-256 哈希持久化；密码使用 scrypt 哈希；不记录 token/授权码/密码明文。

## 本地运行与验证

从本目录执行：

```bash
bun test
bun run typecheck
bun run start
```

环境变量：

- `PORT`：监听端口，默认 `8787`
- `HOST`：监听地址，默认 `127.0.0.1`
- `DB_PATH`：SQLite 路径，默认 `./data/cloud-auth.sqlite`
- `CLOUD_AUTH_KEY_FILE`：签名密钥文件路径；默认随 `DB_PATH` 目录的 `signing-keys.json`（`:memory:` 测试不落盘）。文件以 0600 权限原子写入，重启复用 active key；生产托管环境应通过 KeyProvider 接入云 KMS/Secret Manager。
- `CLOUD_AUTH_SIGNING_KEY_PASSPHRASE_FILE`：可选；配置后使用 `EncryptedFileSigningKeyStore`（scrypt 派生 + AES-256-GCM 加密）保存签名密钥文件，文件内容不包含 kid/私钥字段；未配置时仍使用 `0600` 明文 JSON 文件存储，并兼容读取 legacy v1 文件。
- `CLOUD_AUTH_KEY_STORE_COMMAND`：可选，优先级最高；使用 `CommandSigningKeyStore` 通过外部命令/包装脚本对接 KMS/Secret Manager CLI。服务启动调用 `<command> load`（stdout 返回 `{version:1,keys}` 或空输出），轮换调用 `<command> save`（stdin 传入 JSON）；命令非零退出即失败且不输出密钥材料。可用包装脚本封装 `vault`/`aws secretsmanager`/`gcloud` 等工具。
- `CLOUD_AUTH_ISSUER`：issuer，默认 `https://auth.openliri.com`
- `CLOUD_AUTH_AUDIENCE`：API audience，默认 `openliri-cloud-api`
- `CLOUD_AUTH_CONSOLE_CLIENT_SECRET`：confidential 控制台客户端密钥（仅服务端配置；不写入仓库）
- `CLOUD_AUTH_ADMIN_TOKEN`：可选，运维管理员令牌（仅服务端环境变量；启动时只保留 SHA-256 哈希）。配置后启用 `POST /admin/rotate-keys`，请求需 `Authorization: Bearer <admin token>`；未配置时该端点返回 503。
- `CLOUD_AUTH_EMAIL_WEBHOOK_URL` / `CLOUD_AUTH_EMAIL_WEBHOOK_TOKEN`：邀请邮件投递 webhook（POST JSON，`type=invitation`，携带受邀邮箱、租户名、邀请人、角色、一次性 token、过期时间）；未配置时创建邀请返回 `503 EMAIL_NOT_CONFIGURED`。
- `CLOUD_AUTH_EXPOSE_INVITATION_TOKEN`：仅本地开发/测试显式设为 `1` 时，创建邀请的 HTTP 响应才返回一次性 `token`；生产保持 `0`，通过邮件投递。
- `CLOUD_AUTH_REQUIRE_EMAIL_VERIFICATION`：服务端默认 `1`（未设置即要求邮箱已验证）；邀请接受前校验 `email_verified`；仅本地开发可设为 `0`。
- `CLOUD_AUTH_EXPOSE_EMAIL_TOKENS`：仅本地开发/测试显式设为 `1` 时，邮箱验证/密码重置响应返回一次性 `token`；生产保持 `0`，通过邮件投递。
- `CLOUD_AUTH_MFA_KEY_FILE`：TOTP 密钥加密数据密钥文件路径；默认随 `DB_PATH` 目录的 `mfa-key`（0600 权限，自动生成）。用于 AES-256-GCM 加密 TOTP secret，生产建议放入受控密钥卷或改为 KMS/Secret Manager。
- `CLOUD_AUTH_RATE_LIMIT_STORE`：限流存储，默认 `sqlite`（写入同一 SQLite 数据库，重启持久化并支持同机多进程共享）；`memory` 仅进程内固定窗口（单进程/测试）；`redis` 使用 `CLOUD_AUTH_REDIS_URL` 通过零依赖 RESP 客户端与 Redis Lua 原子计数跨主机共享限流，Redis 不可用时降级为本地固定窗口。会话/租户等业务数据仍存 SQLite，跨主机共享业务存储仍待后续。
- `CLOUD_AUTH_REDIS_URL`：`CLOUD_AUTH_RATE_LIMIT_STORE=redis` 时必填，形如 `redis://[:password@]host:6379[/db]` 或 `rediss://...`。
- `CLOUD_AUTH_DEFAULT_MONTHLY_TOKEN_LIMIT`：新租户默认月度 token 配额，默认 `1000000`；租户 owner 可通过 `PUT /v1/quota` 调整。
- `CLOUD_AUTH_MODEL_UPSTREAM_URL` / `CLOUD_AUTH_MODEL_UPSTREAM_API_KEY` / `CLOUD_AUTH_MODEL_PROXY_TIMEOUT_MS`：模型代理上游完整 URL、服务端上游凭据（仅服务端使用，不入日志）与超时（默认 `30000`ms）；未配置 URL 时模型代理返回 503。
- `CLOUD_AUTH_AUDIT_EXPORT_URL` / `CLOUD_AUTH_AUDIT_EXPORT_TOKEN` / `CLOUD_AUTH_AUDIT_EXPORT_INTERVAL_SECONDS`：审计批量外部导出 webhook、可选 Bearer token 与周期（默认 30s）；未配置 URL 时不启动导出任务。
- `CLOUD_AUTH_TOKEN_PRICE_MICROS_PER_1K`：token 计费单价（微单位/1K tokens），默认 `0`；用于在用量事件与汇总中估算 `costMicros`。
- `CLOUD_AUTH_WEBAUTHN_RP_ID` / `CLOUD_AUTH_WEBAUTHN_ORIGIN` / `CLOUD_AUTH_WEBAUTHN_RP_NAME`：Passkey/WebAuthn 依赖方配置；`RP_ID` 必须是控制台域名（如 `console.openliri.com` 的 `openliri.com`），`ORIGIN` 必须与实际浏览器 origin 完全一致。
- `CLOUD_AUTH_SIGNING_KEY_RETENTION_SECONDS`：非 active 签名密钥保留窗口，默认 `86400`；实际保留期至少覆盖 `accessTokenTtl + clockSkew`，避免在途 access token 无法验签。
- `CLOUD_AUTH_KEY_ROTATE_INTERVAL_HOURS`：可选定时轮换间隔（小时），默认 `0` 关闭；开启后按周期轮换签名密钥并写入审计。
- `CLOUD_AUTH_CORS_ORIGINS`：可选，逗号分隔的精确来源（如 `https://console.openliri.com`）；禁止 `*`，仅在这些来源启用带凭据 CORS
- `CLOUD_AUTH_TRUST_PROXY`：设为 `1` 时信任 `X-Forwarded-For`/`X-Real-IP` 作为限流 IP；仅当服务部署在可信反向代理后才可开启
- `CLOUD_AUTH_TRUSTED_PROXY_HOPS`：可信代理跳数，默认 `1`；开启 `CLOUD_AUTH_TRUST_PROXY` 时取 `X-Forwarded-For` 右起第 N 跳（校验为合法 IP），不信任客户端可伪造的最左项

> 当前 `createDefaultConfig()` 中控制台 confidential client 未配置密钥时会被拒绝；部署/测试时通过配置注入 `clientSecretHash`。

## 限流与密钥说明

- 限流为**进程内 fixed-window**：登录 10/分（邮箱+IP）、注册 5/分（IP）、Device 授权 10/分（client+IP）、token 60/分（client+IP）、authorize 30/分（user+IP）、租户写 30/分（user+IP），超限返回 `429` + `Retry-After`。
- 请求体默认上限 `maxBodyBytes = 64 KiB`（可覆盖），对 `Content-Length` 与流式读取累计字节都检查，超限返回 `413 PAYLOAD_TOO_LARGE`。
- 服务端默认使用 SQLite 持久化限流（`StoreRateLimiter`，同机多进程共享同一 DB 文件）；跨主机多实例/横向扩容前必须通过 `RateLimiter` seam 切换到共享存储（如 Redis）；`createHttpApp(core, { rateLimiter })` 与 `CloudAuthOptions.keyStore` 提供替换 seam。
- 签名私钥只存于 `CLOUD_AUTH_KEY_FILE` 指定的服务端文件或托管密钥服务；禁止写入数据库、日志、仓库或下发给客户端。生产托管部署优先接入云 KMS/Secret Manager（通过 `SigningKeyStore` 注入）。
- 浏览器 OAuth 授权未登录会跳转 `/login?return_to=...` 并回到授权请求；`/device` 提供 Device Flow 用户码确认页；邀请可通过 `DELETE /v1/tenants/{tenantId}/invitations/{invitationId}` 撤销。
- 所有 `openid` 授权码请求必须带 `nonce`；`/v1/*` 业务 API 强制要求 `cloud.api` scope；`/oauth/*` 错误使用 RFC 风格错误码。
- Cookie 认证的写操作需要 CSRF：`/login`、`/device` 页面使用双提交 cookie；JSON API 使用登录/注册响应返回的 `csrfToken`（`X-CSRF-Token` 请求头）或同源双提交 cookie。注册/登录响应新增 `csrfToken` 字段。
- 审计事件带 `requestId` 并按哈希链（`prev_hash`/`event_hash`）记录；`store.verifyAuditChain()` 可校验完整性。跨租户拒绝（`tenant.access.denied`）也会落审计。
- 运维/生命周期：`POST /v1/auth/revoke-all` 撤销当前账号全部会话；`/oauth/revoke` 传 access token 仅撤销该 `jti`（不影响 refresh/session），传 refresh token 撤销 family+session；`POST /admin/rotate-keys` 用 admin token 轮换签名密钥并写审计；服务启动及每 60 分钟执行 `store.purgeExpired()` 清理过期授权码/设备码/web session/refresh token/会话/jti 撤销记录。
- 邀请邮件投递：创建邀请默认通过 `EmailSender` 发送给受邀人，HTTP 响应默认不返回原始 token；未配置邮件且未显式打开 `exposeInvitationToken` 时返回 `503 EMAIL_NOT_CONFIGURED`；若直接注入的同步发送器投递失败，会撤销该邀请并返回 `502 EMAIL_DELIVERY_FAILED`。
- 邮件 outbox：服务端配置 webhook 时使用 `OutboxEmailSender`，将邮件载荷用 data key（AES-256-GCM）加密后写入 `email_outbox`，后台每 10 秒 flush，失败按 1/2/4/… 分钟指数退避重试，默认最多 5 次后标记 failed；已投递/失败记录按保留期清理。
- 实例统计（admin token）：`GET /admin/stats` 返回用户/租户/成员/活跃 OAuth 与 Web 会话/Passkey/待处理邀请/outbox 积压/审计/用量事件/账单数量；`GET /admin/users?q=&limit=&cursor=` 与 `GET /admin/tenants?q=&limit=&cursor=` 提供分页检索（仅返回安全字段，不含密码/token）。
- Outbox 运维（admin token）：`GET /admin/email-outbox?status=&limit=&cursor=` 分页查看消息摘要（不返回加密载荷/token）；`POST /admin/email-outbox/{id}/retry` 重置为待投递并等待下一轮 flush。
- Outbox 失败告警：配置 `CLOUD_AUTH_ALERT_WEBHOOK_URL` 后，每次 flush 产生 failed 消息会向该 webhook POST 最小摘要 `{type:"email_outbox.failed",failedCount,timestamp}`（不含邮箱/token/载荷），可选 `CLOUD_AUTH_ALERT_WEBHOOK_TOKEN` 以 `Authorization: Bearer` 发送。
- 密钥与审计运维：非 active 签名密钥按保留窗口裁剪，可配置定时轮换；`GET /admin/audit/export?tenantId=&limit=&cursor=`（admin token）分页导出跨租户审计事件（含 `prevHash`/`eventHash`），供外部留存与完整性校验。
- 审计外部留存：配置 `CLOUD_AUTH_AUDIT_EXPORT_URL` 后后台按固定间隔批量 POST `{type:"audit.export",events}` 到 webhook；游标状态存 `audit_export_state`（按 `rowid` 递增），失败不推进游标、下周期重试同一批次；可选 `CLOUD_AUTH_AUDIT_EXPORT_TOKEN` 以 Bearer 发送。
- 会话管理：`GET /v1/auth/sessions`（Bearer 或 Web 会话）列出当前用户 OAuth 会话；`DELETE /v1/auth/sessions/{sessionId}` 撤销指定会话及其刷新令牌（不能撤销他人会话，返回 404），用于账号安全页面。
- 云端资源：`GET/POST /v1/workspaces`（`name`，支持 Idempotency-Key）、`PATCH/DELETE /v1/workspaces/{id}`，以及 `GET/POST /v1/sessions`（`title`、可选 `workspace_id`、可选 JSON `content` 最大 32 KiB，支持 Idempotency-Key）、`PATCH/DELETE /v1/sessions/{id}`；更新需携带当前 `version`（乐观并发，冲突返回 `409 VERSION_CONFLICT`，不静默覆盖），删除工作区会将会话的 `workspace_id` 置空；严格按 token 当前租户隔离，云端会话按租户+用户过滤，viewer 仅可读，写入需 member/admin/owner。
- 配额与用量：`GET /v1/quota`（owner/admin 查看）、`PUT /v1/quota`（owner 设置 `monthly_token_limit`，0 表示不限）、`GET /v1/usage?limit=&cursor=`（owner/admin 查看用量事件，游标分页）、`GET /v1/usage/summary?from=&to=`（按时间范围聚合各指标数量、成本和事件数）；用量事件记录 `costMicros`，按 `CLOUD_AUTH_TOKEN_PRICE_MICROS_PER_1K` 估算 token 成本（默认 0）；
- 账单：`POST /v1/billing/invoices`（owner 按 `period_start`/`period_end` 生成用量成本快照，支持 `Idempotency-Key`，返回 `totalQuantity`/`totalCostMicros`，状态 `issued`）、`GET /v1/billing/invoices?limit=&cursor=`（owner/admin 分页）、`POST /v1/billing/invoices/{id}/mark-paid`（owner 标记 `paid` 并写审计，重复标记幂等返回已支付账单）、`POST /v1/billing/invoices/{id}/void`（owner 作废 `issued` 账单并写审计，重复作废幂等；已支付/已作废状态受保护）、`POST/GET /v1/billing/invoices/{id}/refunds`（owner 对已支付账单登记退款，校验累计退款不超过账单金额并写审计；owner/admin 可分页查看退款记录）；真实支付渠道与自动出账待后续接入。`QuotaService.recordUsage()` 由服务端记账，超出 30 天窗口配额时返回 `429 QUOTA_EXCEEDED`。
- 模型代理：`POST /v1/model-proxy/chat/completions`（Bearer `cloud.api`，member/admin/owner 可用，viewer 拒绝）；服务端使用 `CLOUD_AUTH_MODEL_UPSTREAM_URL`/`CLOUD_AUTH_MODEL_UPSTREAM_API_KEY` 转发上游，调用前检查配额，响应后按上游 `usage`（`total_tokens` 或 prompt+completion）记账；即使本次已真实消耗并超出配额也会记录用量（`allowOverQuota`），后续调用在配额预检阶段被 `429 QUOTA_EXCEEDED` 拦截；上游失败返回 `502 MODEL_UPSTREAM_ERROR`，未配置返回 `503 MODEL_PROXY_NOT_CONFIGURED`。
- 数据生命周期：`GET /v1/me/export` 导出当前账号资料、租户成员关系、MFA/Passkey 元数据（不含密码/token/secret）；`GET /v1/tenants/{tenantId}/export`（owner）导出租户资料、成员、邀请（不含 token 哈希）、工作区、云端会话、配额/用量汇总与账单；`DELETE /v1/tenants/{tenantId}`（owner 且 `confirm_name` 与租户名一致）删除租户并清理其邀请、成员、会话、授权码、设备码与刷新令牌；`DELETE /v1/account`（body `confirm: "DELETE"` + 密码，启用 TOTP 时需 `code`，Passkey-only 账号仅密码确认；支持 Bearer 或 Web 会话+CSRF）删除账号数据，若为共享租户唯一 owner 则返回 `409 TENANT_OWNERSHIP_CONFLICT`。
- 修改密码：`POST /v1/auth/password/change`（body `current_password` + `new_password`，支持 Bearer 或 Web 会话+CSRF）；校验当前密码与新密码长度（≥8），成功后更新哈希、撤销全部 OAuth 会话/刷新令牌/Web 会话并写入 `user.password.change` 审计。
- 认证入口页面：`GET /register`（注册后按安全 return_to 跳转，默认 `/account`）与 `GET /forgot-password`（调用密码重置请求并返回通用提示）；`/login` 页面提供注册与找回密码链接。
- 邮件链接页面：`GET /verify-email` 与 `GET /reset-password` 从 URL `#token=...` 读取一次性 token（不进入服务端访问日志），分别调用 `POST /v1/auth/email/verify` 与 `POST /v1/auth/password/reset/confirm` 并展示结果。
- 浏览器账户页：`GET /account`（需 Web 会话，否则重定向登录）展示资料/角色/成员数、OAuth 会话列表与撤销、Passkey 列表/注册/删除、修改密码表单与登出按钮；页面仅使用 HttpOnly 会话与双提交 CSRF，不在浏览器保存 token。
- Idempotency-Key：`POST /v1/tenants`、`POST /v1/tenants/{tenantId}/invitations`、`POST /v1/invitations/accept` 支持 `Idempotency-Key` 请求头（24 小时幂等窗口）；相同 key+相同请求负载重放原响应并带 `Idempotent-Replayed: true`，相同 key 不同负载返回 `409 IDEMPOTENCY_CONFLICT`。
- 游标分页：`GET /v1/tenants`、`GET /v1/tenants/{tenantId}/members`、`GET /v1/tenants/{tenantId}/audit` 支持 `limit`（默认 20，最大 100）与 `cursor`，响应返回 `nextCursor`（无更多时为 `null`）；非法 limit/cursor 返回 400。
- 邮箱验证与密码找回：`POST /v1/auth/email/verification`（cookie+CSRF，发送验证邮件）、`POST /v1/auth/email/verify`、`POST /v1/auth/password/reset/request`（恒返回 202，避免账号枚举）、`POST /v1/auth/password/reset/confirm`（重置成功后撤销该账号全部会话）。启用 `emailSender` 时注册会自动发送验证邮件；未验证用户按 `requireEmailVerification` 拒绝接受邀请（`403 EMAIL_VERIFICATION_REQUIRED`）。
- TOTP MFA：`POST /v1/auth/mfa/totp/enroll`（cookie+CSRF，返回 `secret`/`otpauthUri`）、`POST /v1/auth/mfa/totp/confirm`（返回一次性恢复码）、`POST /v1/auth/mfa/totp/disable`、`GET /v1/auth/mfa/status`；`POST /v1/auth/mfa/recovery-codes/regenerate`（Bearer 或 Web 会话+CSRF，校验密码 + 有效 MFA 码后替换旧恢复码并一次性返回新码）。登录时密码通过后若已启用 MFA 返回 challenge（API `/v1/auth/login` → `POST /v1/auth/mfa/login`；浏览器 `/login` → `/login/mfa`），支持 TOTP ±1 步窗口与一次性恢复码；TOTP secret 使用 AES-256-GCM 加密存储（密钥来自 `CLOUD_AUTH_MFA_KEY_FILE`）；同一 TOTP 时间步只能成功使用一次（`last_used_step` 持久化防重放），确认/登录/禁用/恢复码轮换均生效。
- Passkey/WebAuthn（第二因素与 passwordless 首因素）：`POST /v1/auth/passkeys/registration/options|verify`、`GET /v1/auth/passkeys`、`DELETE /v1/auth/passkeys/{credentialId}`；密码登录返回 challenge 后可通过 `POST /v1/auth/passkeys/authentication/options` 与 `POST /v1/auth/passkeys/authentication/login` 完成 passkey 断言登录；`POST /v1/auth/passkeys/login/options`（按邮箱返回通用挑战/allowCredentials，不泄露账号是否存在）与 `POST /v1/auth/passkeys/login` 支持无密码首因素登录（校验 RP ID hash、origin、challenge、UP 标志、签名与 signCount 回归）。当前支持 ES256/RS256 COSE 公钥；注册仅接受 `fmt=none` 且 `attStmt` 为空的 attestationObject（拒绝 packed 等未校验声明），仍不做正式 attestation statement 信任链校验。`/login` 内建“Sign in with Passkey”无密码登录脚本，`/login/mfa` 内建“Use Passkey”第二因素脚本（浏览器执行 `navigator.credentials.get` 并调用上述 JSON 接口）。

## 容器部署（Phase 1 单实例默认）

也可使用本目录的 `docker-compose.yml` 与 `nginx.conf.example`（替换证书路径后由反向代理终止 TLS，仅暴露 `127.0.0.1:8787`）：

```bash
docker compose -f services/cloud-auth/docker-compose.yml up -d --build
```

部署后自检（health / OIDC discovery / JWKS）：

```bash
CLOUD_AUTH_BASE_URL=https://auth.openliri.com bun run services/cloud-auth/src/smoke.ts
```

服务端收到 `SIGTERM`/`SIGINT` 时执行优雅关闭：尽力 flush 邮件 outbox，清理清理/邮件/密钥轮换定时器，停止 HTTP 监听并关闭 SQLite。

```bash
docker build -t openliri-cloud-auth ./services/cloud-auth
docker run -d --name cloud-auth \
  -p 127.0.0.1:8787:8787 \
  -v cloud-auth-data:/data \
  -e CLOUD_AUTH_ISSUER=https://auth.openliri.com \
  -e CLOUD_AUTH_AUDIENCE=openliri-cloud-api \
  -e CLOUD_AUTH_TRUST_PROXY=1 \
  openliri-cloud-auth
```

- 容器内 `HOST=0.0.0.0` 仅用于容器端口映射；对外应通过 `-p 127.0.0.1:8787:8787` 或私有网络暴露，由反向代理终止 TLS 并转发到 `/`（`/oauth/*`、`/.well-known/*`、`/jwks.json`、`/v1/*` 同源）。
- 持久卷 `/data` 同时保存 SQLite 数据库与签名密钥文件；`CLOUD_AUTH_KEY_FILE` 可指向外部密钥卷或通过部署适配器改为 KMS/Secret Manager。
- 反向代理需传递 `Host`、`X-Forwarded-For`、`X-Forwarded-Proto`；仅在代理可信时设置 `CLOUD_AUTH_TRUST_PROXY=1`。健康检查为 `GET /health`。
- 当前为单实例/进程内限流与 SQLite 部署；横向扩容前必须替换为共享限流/会话存储，并避免多实例各自写入不同密钥文件。
- `cloud-console` 尚未实现；官网仍保持静态，不在本服务镜像内。

## 契约

实现遵循：

- `.trae/specs/local-first-cloud-multitenant-auth-solution-20270101.md`
- `.trae/specs/local-first-cloud-phase0-contract-20270101.md`
- `.trae/rules/local-first-boundary.md`（LF01–LF12）
