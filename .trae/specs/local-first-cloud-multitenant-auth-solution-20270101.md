# Liri 本机单用户 + openliri.com 云端多租户与统一认证方案

> 日期：2027-01-01
> 版本：v2（2027-01-01 优化版）
> 状态：方案定稿，待按阶段实施；核心边界与默认决策已固化，部署细节在阶段门禁中验证，不得改变本方案边界
> 关联方案：[tenant-scope-adjudication.md](./tenant-scope-adjudication.md)、[session-isolation-solution-20270101.md](./session-isolation-solution-20270101.md)、[parallel-sessions-isolation-solution-20270101.md](./parallel-sessions-isolation-solution-20270101.md)
> Phase 0 产物：[契约与威胁模型](./local-first-cloud-phase0-contract-20270101.md)、[执行计划](./local-first-cloud-phase0-plan-20270101.md)；本地优先规则：[local-first-boundary.md](../rules/local-first-boundary.md)（LF01–LF12）
> 输入：2027-01-01 产品边界讨论结论 —— Liri 作为本机单用户应用；openliri.com 官网提供多租户支持；Liri 通过 openliri 统一认证登录并使用云端服务

---

## 0. 决策摘要

| 结论 | 内容 |
|---|---|
| Liri 本机定位 | 单用户、本机优先；本机 OS 用户即隔离边界，本地功能不要求登录、不做多租户强制隔离 |
| openliri.com 定位 | 云端多租户服务与官网入口；租户/组织/成员权限/计费/云端资源由云端服务端权威管理 |
| 统一认证 | Liri 通过 openliri 统一认证（OIDC/OAuth2 Authorization Code + PKCE，系统浏览器 loopback 回调；无浏览器场景 Device Code 兜底）登录；access token 绑定受众与当前租户，refresh token 轮换并可撤销 |
| 数据边界 | 本地数据在 `~/.pyapp`，默认不上传；云端数据权威源在云端；云端缓存按 `cloudAccountId/tenantId/userId` 分桶，登出/切换账号按范围清理或隔离；上传必须显式预览、授权、可撤回 |
| 官网模块归属 | **不把多租户认证后端塞进 `liri-website` 静态官网**；官网只保留静态展示与登录/控制台入口链接，认证、租户管理与控制台独立部署（默认使用独立子域，见 §10） |
| 现有租户代码 | 不推倒删除；停止在本地功能面继续扩展租户约束，把租户能力收敛为云端/可选远程模式使用 |
| Issue 治理 | 按本地可达性分级；纯跨租户问题归云端服务范围，本地可达的安全/正确性/数据丢失问题继续修；不得以“属于云端租户问题”为由关闭本地可达缺陷 |
| 凭据托管 | 同一 OS 用户下由单一 token owner 串行刷新；refresh token 仅存 OS 安全存储并由主进程/受保护 IPC 持有，渲染进程、日志、配置文件不得接触 refresh token |
| 默认部署拓扑 | `openliri.com` 保持静态官网；默认用 `auth.openliri.com`、`api.openliri.com`、`console.openliri.com` 分离动态服务；路径分流仅在存在反向代理/CDN 时采用 |

### 0.1 核心不变量（实施与评审硬约束）

1. **本地优先、登录不阻断**：未登录、云服务不可用、token 过期或刷新失败，都不得阻断本地会话、文件、工具和本地模型。
2. **身份边界分离**：本地身份与云账号不自动合并；云端 access token **不得**作为本地 `/v1/*` 管理面的通用身份凭证。
3. **服务端权威、fail-closed**：租户隔离、RBAC、计费、模型凭据与配额由云端服务端裁决；客户端只消费服务端返回的权限结论；鉴权或权限判定异常默认拒绝。
4. **静态官网边界**：`liri-website` 不持有密钥、不接数据库、不实现认证后端、不处理 OAuth 回调或 token。
5. **默认不上传**：本地数据不会因为登录自动上行；上传必须有显式范围、预览/脱敏确认与可撤回路径。
6. **凭据最小暴露**：不得把 client secret 放入桌面/CLI；refresh token 不写入明文配置、日志、崩溃上报、遥测或浏览器本地存储；渲染进程不接触 refresh token。
7. **令牌绑定租户**：租户权限以服务端校验后的 access token 中的 active tenant 为准，不信任客户端任意声明的 `tenant_id` 请求头或路径参数。
8. **切换即隔离**：登出、切换账号或切换租户时，必须取消/丢弃旧作用域的在途请求与迟到响应，并清理或隔离对应缓存，避免旧数据回写新作用域。

### 0.2 非目标

- 不在本机实现多租户存储隔离，也不因为云端登录给本地会话存储增加租户分区。
- 不在 `liri-website` 静态官网中添加认证后端、租户数据库、OAuth callback API 或密钥。
- 不把模型供应商 OAuth/API Key 与 openliri 云账号认证合并；两者在模块、存储键、UI 与生命周期上分离。
- 不首期实现“远程控制另一台机器的 Liri daemon”；如未来需要，另设配对授权模型，不复用云端租户 token。
- 不允许云端服务读取或执行用户本机文件/本地工具；本地能力仍由本机进程执行。
- 不自动把本地会话/项目同步到云端，也不强制本地功能登录后使用。

---

## 1. 背景与现状取证

### 1.1 当前产品与代码现状

- Liri 当前是桌面端/CLI 个人本机应用，本地数据默认位于 `~/.pyapp`（第三层用户数据），本地 daemon 以当前 OS 用户运行。
- 代码中已有 `Principal`、`ScopedStorageRegistry`、`resolveScopedDataDir`、`resolveScopedWorkspaceRoot`、`REQUIRE_BEARER` 等面向多身份/非回环暴露面的基础设施；但同时本地功能与测试普遍以“本地单用户”为默认路径，导致部分接口同时背负租户约束（例如外部导入 allowlist 会拒绝 `~/.codex` 等本机外部目录）。
- 现有认证相关实现主要是 **模型供应商 OAuth**（`app/src/cli/handlers/authHandler.ts` 注册 GitHub/Google OAuth Provider，`packages/infra/src/system/auth/AuthManager.ts` 管理 API Key/OAuth/CloudCredentials），并非 openliri.com 用户账号/租户统一认证。
- `.trae/specs/tenant-scope-adjudication.md` 已确认“单进程多租户当前不是实际部署形态”，因此继续以本地单用户为核心扩租户逻辑不符合当前产品目标。

### 1.2 liri-website 现状（评估结论的依据）

`liri-website` 是独立 git 仓库（`https://github.com/cocosoft/liri-website.git`），当前是 **Astro + Tailwind 静态官网**：

- `liri-website/package.json:6-20`：脚本只有 `astro dev/build/preview` 与文档/事实同步；依赖只有 `astro` / `@astrojs/markdown-remark` / `tailwindcss` / `@tailwindcss/vite`，无 SSR adapter、数据库、会话存储、OIDC/OAuth 服务端依赖。
- `liri-website/astro.config.mjs`：`site: 'https://openliri.com'`，未配置 Node/Cloudflare/Vercel 等 SSR adapter ⇒ 默认静态输出。
- `liri-website/.github/workflows/deploy.yml`：构建产物 `dist` 上传 GitHub Pages 部署，无服务端运行时。
- `liri-website/src/pages/**`：仅有首页、文档、演进、赞助、状态、sitemap 等静态页面；无 `/api`、登录回调、账户/租户管理路由。
- `liri-website/README.md`：明确说明“基于 Astro + Tailwind CSS 构建的静态官网”，推送 `main` 自动 GitHub Pages 部署。

**结论：`liri-website` 不适合直接添加多租户认证模块。** 它不是不能“展示登录入口”，而是不能承载租户数据库、OAuth token 签发/校验、租户成员 RBAC、计费/配额等需要服务端和密钥的组件。把这些逻辑放进静态官网仓库会导致架构错位与安全边界不可控。

---

## 2. 目标架构与职责边界

```
Liri Desktop / CLI
  ├─ 本地数据 ~/.pyapp（单用户，默认不上传；不要求登录）
  ├─ 1) OIDC/OAuth2 + PKCE（系统浏览器，loopback；CLI 可 Device Flow）
  │      └──────────────▶ auth.openliri.com（auth-service）
  └─ 2) Bearer access token（绑定受众与 active tenant，仅云端 API）
         └──────────────▶ api.openliri.com（cloud-gateway + cloud-api）

auth.openliri.com ↔ tenant-service（统一身份/租户/成员/RBAC 数据权威）

openliri.com（liri-website，静态官网）── 静态入口链接 ──▶ console.openliri.com（独立 SSR/BFF 控制台）
liri-website 不持有密钥、不存租户数据、不实现认证后端
```

| 层 | 负责 | 不负责 |
|---|---|---|
| Liri 本机 | 本地会话/项目/文件/工具/本地模型；本地 UI 与离线体验；云账号登录态与云端 API 客户端；令牌只由本机安全存储与单一 token owner 托管 | 本地多租户隔离、云端租户成员管理、计费结算、云端权威数据存储 |
| 云端认证与租户服务（`auth-service` / `tenant-service`） | 用户账号、OIDC/OAuth2 认证、PKCE、Device Flow、令牌签发/刷新/轮换/撤销、JWKS 与密钥轮换；租户/成员/邀请/RBAC/租户切换授权、审计 | 在客户端保存服务端密钥；维护与云端业务不一致的第二套用户/租户权威数据 |
| 云端业务服务（`cloud-gateway` / `cloud-api`） | 云端会话/工作区/任务、模型代理、配额/计费、限流；校验 token 并执行租户隔离与权限判定 | 在本机执行用户本地文件/本地工具；信任客户端自报的身份或租户 |
| `cloud-console`（独立部署） | 浏览器端账户/租户/计费管理页面；SSR/BFF 服务端会话、CSRF 防护、控制台交互 | 混入营销静态站；在浏览器本地存储 refresh token |
| `liri-website`（静态官网） | 官网/文档/下载/产品介绍、静态登录/控制台入口链接 | 认证后端、token 签发/处理、OAuth 回调、租户数据库、云端业务 API |

**信任边界**：只有 `auth-service` 签发云访问令牌；业务服务通过受信任的 JWKS/内省机制校验令牌并自行做租户授权；`cloud-console` 通过服务端会话/BFF 调用云端 API；`liri-website` 不处于认证或数据处理链路中。

---

## 3. 统一认证设计

### 3.1 协议与流程

- 标准 **OIDC / OAuth2 Authorization Code + PKCE**，默认走系统浏览器，不使用内嵌 WebView 收集云账号密码。
- 授权流程：
  1. Liri 生成 `code_verifier`、`state`、`nonce`，启动本机 loopback 临时端口监听；
  2. 通过系统浏览器打开 `auth.openliri.com` 授权端点（使用 OIDC discovery）；
  3. 认证服务完成用户认证/必要二次验证/授权同意后，重定向到已登记的精确回调地址，附带授权码与 `state`；
  4. Liri 校验 `state` 后，用授权码 + `code_verifier` 在 token 端点换取 token；桌面/CLI 为 public client，不携带 client secret；
  5. Liri 校验 ID token 的签名、`iss`、`aud`、`nonce`、`exp` 等；access token 由云端 API 按签名、受众、有效期和租户声明校验；
  6. refresh token 存入 OS 安全存储；access token 仅放内存，不落盘、不进日志；
  7. 访问令牌过期时按 §3.5 刷新；登出时撤销并清理本地凭据。
- **Loopback 回调**：默认 `http://127.0.0.1:{port}/callback`；认证服务按 RFC 8252 校验回环地址与固定路径，拒绝 `localhost`、通配符、非回环地址与未登记路径；授权码短时有效且一次性使用。
- **自定义 URI**：不作为默认方案；仅当目标平台已完成 scheme 独占注册并能防止回调劫持时作为兜底，不与 loopback 混用。
- **Device Authorization Grant**：用于无浏览器/无法监听回环的场景（优先 CLI/远程终端）；使用 `user_code` + `verification_uri`，设备码短时有效、一次性使用，轮询遵守 `interval`/`slow_down`，服务端对轮询和用户码尝试做限流。
- **令牌与密钥**：access token 短期有效（按策略配置，建议 5–15 分钟）；refresh token 轮换并设置空闲/绝对有效期；服务端记录 token family/jti，检测到已轮换 refresh token 重放时撤销整个 family 并要求重新登录。
- **JWT 校验**：业务服务通过 HTTPS 获取并缓存 JWKS，按 `kid` 支持密钥轮换重叠窗口；只接受允许的签名算法，拒绝 `none`；严格校验 `iss`/`aud`/`exp`/`nbf`（允许受控的少量时钟偏差）。
- **Scope 最小化**：仅申请必要 scope；refresh token 仅在需要时申请（如 `offline_access`）；不在 token 中放入不必要的个人敏感信息。
- **失败语义**：授权被拒、state/PKCE/nonce 校验失败、令牌过期、网络失败与云服务不可用必须区分处理；不得把网络失败静默当作“未登录”或“空结果”。

### 3.2 客户端类型与凭据边界

| 客户端 | 类型 | 授权方式 | 凭据持有 | 硬约束 |
|---|---|---|---|---|
| Liri Desktop | Public client | Authorization Code + PKCE + loopback | refresh token 仅存 OS 安全存储；由主进程/本地 token owner 持有 | 不内置 client secret；渲染进程不得读取 refresh token 或把 access token 写入 `localStorage` |
| Liri CLI | Public client | 有浏览器时 loopback；无浏览器时 Device Flow | 独立授权会话，或通过受 OS 用户 ACL 保护的本机 IPC 向 token owner 申请短期 access token | 不内置 client secret；不与其他进程并发刷新同一 refresh token |
| `cloud-console` | Confidential web/BFF client | 服务端 Authorization Code + PKCE | 会话 Cookie `HttpOnly; Secure; SameSite=Lax/Strict`；refresh token 仅服务端持有 | 浏览器 JS 不接触 refresh token；状态变更请求必须有 CSRF 防护 |
| 服务到服务 | Confidential / workload identity | client credentials、mTLS 或受管工作负载身份 | 服务端保存短期服务令牌/凭据 | 不使用用户 refresh token；权限按服务主体最小化 |

**单一 token owner**：同一 OS 用户下的桌面端、CLI、daemon 不得并发刷新同一 refresh token（轮换后的重放会被服务端判定为令牌复用并撤销会话）。默认由桌面主进程/本地 daemon 作为唯一 token owner，CLI 通过受 OS 用户边界保护的本机 IPC 获取短期 access token；无 owner 时，CLI 使用独立的 Device Flow 授权会话。禁止通过未认证的本地 HTTP 接口发放令牌。

### 3.3 令牌与租户绑定

- access token 至少包含：`iss`、`sub`、`aud`（云端 API）、`exp`、`iat`、`jti`、`scope`，以及对租户范围 API 必需的 active tenant（统一记为 `tid`，或项目约定的等价 claim）；不放入不必要的 PII。
- **服务端决定租户**：授权码换 token 时由服务端按用户成员关系选择/校验 active tenant；多租户用户需要切换租户时，客户端调用受控的租户切换接口，由服务端校验成员关系后**重新签发**带新 `tid` 的 access token。
- **不信任客户端声明**：不得仅凭 `X-Tenant-Id`、查询参数或请求体中的 `tenant_id` 决定权限；若 API 同时接收租户参数，必须与 token 中 `tid` 一致并再次校验成员关系，默认以 token `tid` 为准。
- 租户切换后，旧 access token 不再被客户端使用；敏感操作（删除租户、转交所有权、撤销全部会话、变更计费设置等）要求近期重新认证或服务端二次权限校验。

### 3.4 权限模型与租户不变量

- 核心实体：`User`（账号）— `Tenant`/`Organization`（租户/组织）— `Membership`（角色）— `Workspace`（云端工作区）— `CloudSession`（云端会话/任务）。
- 所有云端资源查询/写入必须按 `tenant_id` + 成员权限过滤，由服务端统一 policy 模块判定，数据访问层 fail-closed；客户端只消费服务端返回的权限结论。
- 角色默认矩阵（具体权限以服务端单一策略表为唯一事实，UI 只展示不裁决）：

| 角色 | 允许 | 明确禁止 |
|---|---|---|
| `owner` | 租户设置、计费、成员与管理员管理、全部业务资源、删除租户、转交所有权 | —（受“至少保留一个 owner”不变量约束） |
| `admin` | 管理普通成员/访客、工作区与租户设置、业务资源、查看计费 | 删除租户、转交所有权、移除/降级最后一个 owner |
| `member` | 在授权工作区内创建/使用云端会话、工作区与模型调用等业务资源 | 成员管理、租户设置、计费管理 |
| `viewer` | 只读查看被授权的云端资源 | 创建、修改、删除、上传、发起模型调用 |

- **租户不变量**：
  - 租户始终至少有一个 `owner`；最后一个 owner 不能被移除、降级或直接退出租户（必须先转交所有权）。
  - 邀请必须具备租户范围、角色、过期时间、单次使用和撤销能力；邀请接受时再次校验邀请人与被邀请人状态。
  - 成员被移除/角色被降级后，不能继续刷新令牌；其现有 access token 最多在短期 TTL 内失效，敏感操作必须重新校验当前成员关系。
  - 平台运维/支持角色独立于租户角色，不得通过授予租户角色实现平台级能力，也不得在租户 token 中携带平台权限。
  - 跨租户资源 ID 访问默认返回不存在或拒绝（按统一错误策略），不得泄露其他租户资源是否存在。
- 审计：记录登录成功/失败、令牌刷新/撤销、租户切换、租户创建/删除、邀请/成员角色变更、跨租户拒绝与敏感操作；审计事件包含 actor/tenant/action/resource/result/requestId，**不得包含 token、授权码、密码或完整个人敏感信息**；审计日志按合规保留要求留存并具备防篡改/完整性保护。

### 3.5 凭据存储、刷新与登出

- **OS 安全存储**：Windows Credential Manager、macOS Keychain、Linux Secret Service 等；按 `issuer + client_id + account_id` 隔离键，多账号之间不得相互回退读取。
- **禁止明文降级**：安全存储不可用时，云账号登录/云端能力显式失败并给出可操作提示；不得回退到配置文件、SQLite 明文表或环境变量；本地功能仍可正常使用。
- **令牌暴露面**：access token 仅保存在主进程/服务端内存；refresh token 仅由主进程/本地 token owner 读取；日志、错误堆栈、崩溃上报、遥测、HTTP 调试记录必须统一脱敏 `Authorization`、Cookie、授权码、refresh token 与 token 端点请求体。
- **刷新策略**：
  - 同一 token owner 内 refresh 必须单飞（single-flight），并发 401 只触发一次刷新并让等待请求复用结果；
  - 跨进程不得并发刷新同一 refresh token；CLI 与桌面端按 §3.2 的单 owner/独立会话约束处理；
  - 明确区分网络超时/5xx 与 `invalid_grant`/服务端撤销：前者保留凭据并退避重试，后者清除本地凭据并要求重新登录；不得无限重试形成风暴；
  - 业务请求收到 401 最多刷新并重试一次；非幂等请求没有幂等键时不得自动重试。
- **登出**：立即停止新请求、取消进行中的云端请求；尽量调用撤销端点；清除本地 token、账号态与对应范围缓存；离线登出同样必须清除本地凭据，并将远端撤销标记为待重试；重新登录前不使用旧 token。
- **账号/租户切换**：递增本地作用域代次（epoch/generation），取消并丢弃旧账号/旧租户的在途响应，清理或隔离其缓存；旧请求的迟到响应不得写入新作用域。

### 3.6 认证与本地 API 的关系

- 本地 daemon 的回环 `/v1/*` 仍以本地身份运行：**云端 access token 不作为本地 `/v1/*` 的通用身份凭证**，避免将云端认证扩大为本地管理面授权。
- 本地认证中间件与云端认证中间件分离：本地 API 不校验也不接受云端 issuer/audience 的令牌；云端 API 不接受本地令牌；不得建立“云端 token → 本地管理员”的隐式映射。
- 若未来需要“远程控制另一台机器的 Liri daemon”，应另设远程访问通道/配对授权模型，不复用云端租户 token 直通本机管理接口。
- 本地单用户模式不强制登录；不得因未登录、令牌失效或云端不可用而阻断本地任务、本地文件、本地模型。
- 若本地 daemon 代表用户调用云端 API，令牌仍由单一 token owner 管理并仅用于云端出站请求，不因此扩大本地 `/v1/*` 权限。

---

## 4. 数据边界与同步策略

1. **本地数据**：`~/.pyapp` 下本地会话、项目、设置默认只属于本机，不因登录自动上传；本地会话存储保持单用户语义，不新增租户分区。
2. **云端数据**：云端会话、云端工作区、云端任务、云端模型调用；权威源在云端，Liri 仅作为客户端与缓存。
3. **缓存命名空间**：云端缓存目录/存储键按 `cloudAccountId/tenantId/userId` 分桶，使用稳定不透明 ID 并做路径安全校验，不用邮箱/租户名直接拼路径；不复用本地单用户会话存储路径。缓存至少受 OS 用户 ACL 保护，敏感云端内容应额外加密；账号/租户切换、登出或租户成员被移除时，按对应范围清理或隔离缓存。
4. **ID 命名空间**：本地会话与云端会话分开标识（如本地 `sessionId` / 云端 `cloudSessionId + tenantId` 或前缀命名空间），避免切换/同步/清理冲突；UI 明确区分本地与云端对象。
5. **显式同步**：上传本地会话/项目到云端必须由用户显式触发，展示上传范围与预览/脱敏结果，排除凭据、环境变量密钥、本机路径等敏感内容；默认不上行，允许取消与撤回/删除云端副本。多设备同步冲突采用服务端版本/ETag/修订号检测，云端为共享权威；冲突必须显式解决，禁止静默覆盖或无条件 last-write-wins。
6. **删除与导出的生命周期**：删除本地数据不自动删除云端副本，删除云端数据不自动删除本地数据；需要跨域删除时必须明确展示范围并二次确认。云端提供账号/租户数据导出、账号删除/退出租户、租户删除与备份留存期说明；删除请求应有可验证状态与审计记录。
7. **审计与隐私**：云端记录必要审计事件；token、租户密钥、授权码、用户隐私不写本地日志；遥测/崩溃报告同样执行脱敏。按适用法域落实隐私告知、同意、导出/删除、留存期限与数据驻留要求，openliri.com 上线前完成合规评审。
8. **本地备份与恢复**：本地备份不包含云账号凭据；云端备份与本地数据分开管理；恢复操作不能绕过登录态、租户边界或成员权限校验。

---

## 5. 云端服务模块设计（不在静态官网内）

### 5.1 模块职责

云端独立服务/仓库（或主仓中独立可部署的 `services/` 模块），部署为 `openliri.com` 的后端/子域服务，而非 Astro 静态构建产物：

| 模块 | 职责 | 关键要求 |
|---|---|---|
| `auth-service` | OIDC/OAuth2 授权、PKCE、Device Flow、登录/刷新/登出、令牌签发/轮换/撤销、JWKS 与密钥轮换、登录限流/暴力破解防护 | 不把 client secret 放 Liri 客户端；授权码短时有效且一次性；refresh 轮换与重放检测；不维护第二套用户/租户权威数据 |
| `tenant-service` | 用户/租户/组织/成员关系、邀请、RBAC、租户切换授权、审计 | 所有读写按 tenant 过滤；权限判定单一入口；与 `auth-service` 共享同一身份/租户数据权威，不各自保存副本 |
| `cloud-gateway` / `cloud-api` | 云端会话、工作区、任务、模型代理、配额/计费、限流 | 服务端鉴权 + 租户隔离 + 版本化 API + 幂等与限流；不信任客户端自报身份/租户 |
| `cloud-console` | 浏览器端账户/租户/计费管理页面（独立 SSR/BFF 应用） | 服务端会话、CSRF 防护、安全 Cookie、CSP/CORS；不混入营销静态站，不在浏览器持久化 refresh token |
| `liri-website` | 官网营销/文档/下载；后续增加静态登录/控制台入口链接 | 保持静态构建；不存密钥、不接数据库、不实现认证后端/OAuth 回调 |

### 5.2 认证与 API 契约

- 认证服务提供标准 OIDC/OAuth2 端点：`/.well-known/openid-configuration`、`/jwks.json`、`/authorize`、`/token`、`/revoke`、`/device_authorization`，按需提供 `/userinfo`；token 响应与错误码遵循协议规范，令牌/授权码不得出现在 URL 或日志中。
- 云端 API 使用版本化前缀（如 `/v1`）；统一错误结构包含 `code`/`message`/`requestId`，区分 401（未认证）与 403（已认证但无权限）；返回 429 时携带 `Retry-After`；创建/上传等写操作支持 `Idempotency-Key`。
- 接口必须有服务端请求大小、超时、分页、速率限制与输入校验；客户端不得依赖错误消息文本做状态判断。
- 浏览器调用需配置精确的 CORS 来源白名单（`cloud-console` 等可信来源），禁止带凭据的 `*`；Cookie 使用 `HttpOnly; Secure; SameSite`；配合 CSRF token/双提交、CSP、HSTS 等安全响应头。
- 内部服务调用使用 mTLS/workload identity 或短期服务令牌；边缘代理必须剥离外部传入的 `X-User-Id`/`X-Tenant-Id` 等身份头，业务服务不得信任未经自身验证的身份头。
- 认证/租户/API 必须有契约测试与 OpenAPI/OIDC 配置校验，客户端与服务端按同一契约联调。

### 5.3 部署拓扑与域名默认

| 域名/位置 | 承载 | 约束 |
|---|---|---|
| `openliri.com`（及静态官网 CDN/Pages） | `liri-website` 静态构建产物 | 继续静态部署；无服务端运行时、无认证后端 |
| `auth.openliri.com` | `auth-service` | HTTPS/HSTS；仅暴露认证与令牌端点；与租户数据权威共享受控后端 |
| `api.openliri.com` | `cloud-gateway` / `cloud-api` | 仅接受有效 access token；执行租户授权、限流与审计 |
| `console.openliri.com` | `cloud-console`（独立 SSR/BFF） | 服务端会话与 CSRF 防护；与官网分离构建/部署 |
| 路径分流（`openliri.com/console`、`/auth`、`/api`） | 可选方案 | 仅在静态站前增加反向代理/CDN 并把对应路径分流到动态服务时采用；不能假设 GitHub Pages 自身支持反向代理 |

> 默认采用独立子域以保持静态官网部署形态不变；最终域名/证书/DNS 配置在 Phase 1/4 的部署验证中确认，但任何配置都不得改变“静态官网不承载动态认证服务”的边界。

### 5.4 `liri-website` 的具体建议

- **不要**在 `liri-website` 添加 `auth`/`tenant` 服务端模块、OAuth callback API、数据库 schema 或 token 处理逻辑。
- 若需要统一入口，官网只加：
  - 顶部/页脚“登录/控制台”链接，跳转到云端账号控制台（默认 `https://console.openliri.com`，或由独立服务承接的等价入口）；
  - 静态登录引导/文档页（纯展示，无敏感逻辑）。
- 跳转目标必须来自固定的允许列表，禁止把 `return_to`、`redirect` 等查询参数直接当作跳转目标；外链使用安全的 `rel` 属性；官网不接收或转发授权码/token。
- 如果后续确实需要动态账户页面：
  - 方案 A（默认）：独立部署 `cloud-console` 到 `console.openliri.com` 或同域下路径，由反向代理分流 `/console/*`、`/auth/*`、`/api/*` 到云端服务，`liri-website` 继续静态；
  - 方案 B：另建 SSR 站点/应用仓库；不要直接把静态官网改成承载多租户认证的单体。
- 在官网构建/部署检查中确认产物为静态文件、无服务端运行时/密钥/数据库连接配置、无认证回调路由。

---

## 6. Liri 客户端接入设计（后续实施）

- 新增独立 **Cloud Account / Auth** 模块（与模型供应商 OAuth 分离）：
  - 登录/登出/刷新/切换账号/切换租户、token 安全存储、auth state 单例；
  - 复用现有 OAuth/PKCE 基础设施中可复用部分，但新增 `openliri-cloud` 认证提供方与独立 token 生命周期、存储键和 UI 命名，不混用模型供应商凭据；
  - 云端入口由配置/feature flag 控制，默认不改变本地使用体验。
- **令牌托管**：refresh token 只由主进程/本地 token owner 与 OS 安全存储持有；渲染进程通过受控 IPC 使用云端能力或仅获取短期内存 access token；禁止将 refresh token 暴露给渲染进程、CLI 参数、URL、日志或 `localStorage`。
- **认证状态机**（至少覆盖）：
  - `unauthenticated`：本地功能正常，云端入口提示登录；
  - `authorizing`：进行系统浏览器/Device Flow 授权，可取消且不影响本地；
  - `authenticated`：持有有效会话并按需刷新；
  - `degraded/offline`：网络/云服务不可用或刷新暂时失败，显式提示，保留本地能力；
  - `logging_out`：取消在途请求、清理凭据与对应范围缓存。
- **Cloud API Client**：统一 base URL、Bearer 注入、401 单次刷新重试、错误映射、租户/账号上下文传递；仅对有幂等键或明确幂等的请求自动重试；超时/取消使用统一请求上下文；账号/租户切换/登出时取消在途请求；不把 token 放入 URL、查询参数或日志。
- **离线与失败语义**：离线时云端读取可展示明确降级/只读提示，写操作显式失败而非无限排队重试；本地任务、本地文件、本地模型不受影响；区分“网络不可用”“云服务 5xx”“登录过期”“无权限”。
- **UI**：
  - 本机模式默认体验不变；设置/标题栏显示云账号登录状态与租户切换；
  - 云端会话/工作区与本地会话/项目在列表中明确分组/标识；
  - 租户切换/账号切换展示当前作用域，并清理/隔离旧作用域视图与缓存；
  - 登录/刷新/无权限/离线错误有明确反馈，不把云端失败伪装成空结果。
- **本地存储边界**：本地会话系统（`SessionGateway`/本地存储/本地控制流）保持单用户语义，不因云端登录引入租户分区到本机会话存储；云端缓存独立命名空间，并按 §3.5 的作用域代次丢弃迟到响应。

---

## 7. Issue 分级与治理规则

给现有/新增 Issue 增加范围判定（可用标签 `scope:local` / `scope:cloud-tenant` / `scope:both`）：

| 分类 | 处理策略 | 示例 |
|---|---|---|
| 本地可达安全/正确性/数据丢失 | 按本地应用优先级修复；即使同时存在租户语义问题，也先修本地可达缺陷 | 任意路径读取、活跃会话误删、输入队列丢失/重复、消息持久化损坏、缓存幽灵会话 |
| 仅云端多用户可达的租户隔离问题 | 归云端服务端范围，单独排期；不再阻塞 Liri 本机发布 | 检查点跨租户读取、剪枝跨租户分区、云端租户成员权限 |
| 混合型（本地与租户语义耦合） | 保留本地保护（如路径/活跃检查），租户部分收敛到云端模式；避免继续在本地 handler 复制租户判定 | 外部导入路径边界、SessionPruner |

原则：
- 不删除现有 principal/scoped 基础设施（可能服务云端/远程模式，且删除属高风险关键域）；但**停止在本地新功能上继续扩展租户要求**。
- 本地单用户问题修复不再以“多租户可能存在”为默认理由扩大改造面。
- 禁止用 `scope:cloud-tenant` 作为不修本地可达缺陷的理由；本地可达安全/数据丢失问题必须保留本地验收与回归测试。
- 混合型问题的本地保护与云端租户能力分开验收；租户部分不得回流到本机默认路径。
- 现有租户代码清理属于独立高风险工作：按 `tenant-scope-adjudication.md` 的触发条件与代码删除安全流程评估，不随本方案推倒删除；本方案只做范围收敛与模式开关。
- Phase 0 完成存量 Issue 的分类标注与 backlog 拆分；每个 `scope:cloud-tenant` Issue 必须有云端 owner/阶段归属，避免游离。

---

## 8. 分阶段实施路线

### Phase 0 — 决策固化与边界收敛（当前）

- 本方案落盘；明确 Liri 本机单用户 / openliri.com 云端多租户 / 统一认证边界与 §0.1 核心不变量。
- 形成可实施契约：OIDC/OAuth2 配置、Token/租户声明、云 API v1 草案、错误/审计/数据分类与威胁模型。
- 给现有 open issues 做租户分类标注，拆分本地修复与云端服务 backlog。
- 在本地代码评审中冻结“新增本地 handler 租户约束”的扩张，保留既有必要保护；确认 feature flag/配置开关与回滚方式。
- **退出条件**：本方案与契约草案评审通过；威胁模型覆盖令牌、租户、缓存、静态官网边界；Issue 分类规则落地；无阻塞 Phase 1 的未决核心边界。

### Phase 1 — 云端认证与租户服务 MVP

- 实现独立云端 `auth-service`（OIDC/OAuth2 PKCE + Device Code、refresh 轮换/重放检测、登出撤销、JWKS/密钥轮换、限流）与 `tenant-service`（租户/成员/邀请/RBAC/租户切换授权/审计）。
- 部署到 staging（按 §5.3 的域名/反向代理规划），完成服务端租户隔离测试、负向安全测试与审计落盘。
- 完成 Liri 客户端登录契约联调（先 CLI/开发版）；不对本地功能引入登录依赖。
- **实施进度（2027-01-01）**：首个可运行切片已落盘于 [services/cloud-auth/README.md](../../services/cloud-auth/README.md)（认证/租户核心、OIDC/Device Flow/refresh 轮换、持久签名密钥、限流、请求体上限、HTTP API、容器部署产物，并完成首轮独立审查修复；101 项测试通过、类型检查通过；详见 [Phase 1 执行计划](./local-first-cloud-phase1-plan-20270101.md)）。staging 部署、KMS 适配器、共享限流、邮件发送与控制台/CLI 联调尚未完成。
- **退出条件**：授权码/PKCE/state/nonce/重定向校验、Device Flow、refresh 重放撤销、跨租户访问拒绝、越权角色/最后 owner 不变量、令牌与日志脱敏测试通过；契约测试与 OIDC 配置校验通过。

### Phase 2 — Liri 客户端云账号模块

- 进展（2027-01-01）：客户端核心 SDK 已落地于 `services/cloud-auth-client`（PKCE 登录 URL/换码、刷新令牌串行 single-flight、租户切换、Device Flow 含 `slow_down`、CloudApiClient 401 单次刷新重试与错误信封映射；`PlatformTokenStore` 提供 Linux `secret-tool`、macOS `security`、Windows DPAPI 适配；`CloudAccountManager` 按账号隔离存储、切换账号中止在途请求并丢弃迟到响应；`redactForCloudUpload` 本机脱敏预览（凭据字段/本地路径/令牌/循环引用）与 `CloudSyncClient` 显式确认上传/撤回（更新需 version）；`CloudResourceApi` 类型化封装 workspace/session/配额/用量接口；`ScopedCloudCache` 按账号/租户/用户分桶并通过租约拒绝迟到写入；Device Flow 联调 CLI 只打印账号摘要不输出 token；16 项测试通过）；`CLOUD_ACCOUNT`/`CLOUD_SYNC` 已在 `packages/kernel/src/core/featureFlags.ts` 登记（默认 false，env 覆盖契约测试通过）；认证服务提供部署自检 `smoke.ts`（77 项服务测试通过）；Liri 客户端模块接入、登录/账号/租户切换 UI 与跨进程 token owner 约束验证待后续。
- 新增 Cloud Account/Auth 模块、OS 安全存储、单一 token owner/跨进程刷新约束、Cloud API Client、登录/登出/刷新/账号与租户切换 UI。
- 保持本地功能默认离线可用；完成认证失败/网络失败/离线/取消/多账号隔离/切换代次测试；feature flag 可关闭云端入口。
- **退出条件**：无明文 token/配置/日志泄露；并发刷新单飞与跨进程约束验证通过；云端 token 被本地 `/v1/*` 拒绝；登出/切换清凭据、取消请求、隔离缓存；模型供应商 OAuth 不回归。

### Phase 3 — 云端业务能力与数据边界

- 云端会话/工作区/模型代理/配额计费服务；本地缓存按云账号/租户分桶；显式上传/同步、预览脱敏、冲突解决、删除/导出与审计。
- 多设备/多租户隔离集成测试与安全测试；覆盖离线、冲突、迟到响应、缓存串号与云端故障降级。
- **退出条件**：默认不上传验证通过；跨租户读写拒绝；缓存切换/登出清理与迟到响应隔离验证通过；同步冲突显式解决；删除/导出范围与审计符合 §4。

### Phase 4 — 官网入口与云端控制台

- `liri-website` 仅增加静态登录/控制台入口链接与必要文案，跳转目标使用允许列表。
- 上线独立 `cloud-console` 并通过子域/受控反向代理提供账户管理；不改变官网静态部署形态。
- **退出条件**：官网仍为纯静态构建/部署，无认证后端/数据库/密钥/回调路由；控制台 BFF 会话、CSRF/CORS/安全头测试通过；官网无开放重定向或 token 透传。

### 跨阶段门禁

- 每个阶段必须通过对应的单元/集成/安全/负向测试，并完成文档、契约与威胁模型增量更新。
- 任何阶段不得引入“明文凭据回退”“本地功能依赖登录”“静态官网承载认证”“客户端自报租户即授权”四类回退。
- 需要变更 §0.1 核心不变量或本方案职责边界时，先修订本方案，再进入实现。
- 云端服务上线前须完成部署/回滚、密钥轮换与事件响应预案；客户端功能须有可关闭的 feature flag。

---

## 9. 验收与测试矩阵

| 场景 | 验收标准 |
|---|---|
| 本地单用户离线使用 | 不登录即可启动 daemon/CLI/桌面功能；本地会话、文件、本地模型调用可用 |
| 云服务不可用 | 云端入口显示明确降级/错误，不阻断本地功能；不产生无限重试或崩溃 |
| 登录流程（成功） | Authorization Code + PKCE 成功回调；无浏览器场景 Device Flow 成功；系统浏览器/loopback 符合 §3.1 |
| 登录流程（负向） | `state`/`nonce` 不匹配、PKCE 校验失败、授权码重用、重定向 URI 不匹配、错误 `iss`/`aud`、未允许签名算法、嵌入 WebView 均被拒绝；不泄露敏感错误细节 |
| Device Flow 安全 | 用户码/设备码过期、拒绝授权、轮询间隔/`slow_down` 生效；用户码与轮询受限流保护 |
| Token 生命周期 | access 过期自动刷新（401 单次重试）；并发刷新单飞；refresh 轮换生效；重放旧 refresh token 触发 family 撤销；网络失败与 `invalid_grant` 处理不同；不无限重试 |
| Token 存储与日志 | token 不落日志/崩溃上报/遥测/明文配置；refresh token 仅在 OS 安全存储与 token owner；渲染进程无法读取；密钥轮换期间 JWKS 校验正常 |
| 登出与切换 | 登出撤销（在线）或待撤销（离线）生效；本地凭据与对应缓存清理；账号/租户切换取消在途请求并丢弃迟到响应；旧作用域数据不泄露到新作用域 |
| 云端租户隔离 | 租户 A 的 token 不能读取/写入租户 B 资源；跨租户 ID 不泄露存在性；成员角色越权被服务端拒绝；客户端伪造 tenant 头/参数无效 |
| 租户不变量 | 最后 owner 不能被移除/降级/退出；邀请过期/单次使用/撤销生效；被移除成员的刷新被拒；敏感操作要求有效成员关系/必要时近期重认证 |
| 租户切换 | 切换时服务端校验成员关系并重新签发带新 `tid` 的 access token；旧 token 不被继续使用；无权限租户切换被拒 |
| 本地/云端数据边界 | 默认不把本地会话上传；上传范围预览/脱敏且可取消/撤回；云端缓存按账号/租户分桶；登出/切换清理或隔离；删除本地/云端互不隐式影响 |
| 同步冲突 | 云端版本检测有效；冲突显式提示/解决；无静默覆盖或无条件 last-write-wins |
| 本地 API 边界 | 本地 `/v1/*` 仍使用本地身份；云端 token 被本地 API 拒绝；本地 token 被云端 API 拒绝；云端 token 不自动获得本地管理权限 |
| 控制台安全 | BFF 会话 Cookie 属性正确；CSRF 防护生效；CORS 无带凭据通配；安全头/CSP 生效；浏览器本地存储无 refresh token |
| liri-website 部署 | 继续静态构建/部署；不含认证后端/数据库/密钥/OAuth 回调；登录入口仅允许列表链接跳转，无开放重定向/token 透传 |
| Issue 治理 | 纯租户问题标注 `scope:cloud-tenant` 并归云端排期；本地可达缺陷按本地优先级修复，不因租户标签被关闭；混合型拆分验收 |
| 隐私与生命周期 | 审计事件不含 token/授权码/密码；账号/租户数据导出、删除/退出、留存期与备份说明可验证；合规评审通过 |

---

## 10. 默认决策、风险与待验证项

> 本版将原“开放决策”收敛为默认决策；实施中如发现部署/法务约束需要调整，只验证实现细节，不得静默改变 §0.1 边界。

### 10.1 默认决策

| 项 | 默认决策 | 说明/验收 |
|---|---|---|
| 域名与部署 | `openliri.com` 静态官网；`auth.openliri.com` 认证；`api.openliri.com` 云端 API；`console.openliri.com` 控制台 | 保持官网静态部署；路径分流仅在反向代理/CDN 前置时采用 |
| 认证服务实现位置 | 独立可部署服务（独立仓库优先；若放主仓则位于 `services/` 且独立部署） | 必须独立于 Liri 客户端构建与 Astro 静态站；`auth-service`/`tenant-service` 共享单一身份/租户数据权威 |
| 云账号与本地账号关系 | 支持多账号隔离缓存；本地 OS 身份不与云账号自动合并；切换账号需隔离作用域 | 本地功能不要求登录；多账号不共享缓存/令牌 |
| 令牌形态 | access token 短期、受众绑定、携带 active tenant；refresh token 不透明、轮换、可撤销 | 业务服务通过 JWKS 校验并做租户授权；不信任客户端声明的租户 |
| 刷新并发控制 | 同一 OS 用户单一 token owner 串行刷新；CLI 无 owner 时使用独立授权会话 | 禁止多进程并发刷新同一 refresh token |
| 同步冲突 | 默认本地不上行；显式同步时云端为共享权威，冲突显式解决 | 不得静默覆盖；上传前可预览/脱敏 |
| 已有租户代码清理 | 暂不删除；范围收敛、模式开关隔离，后续按代码删除安全流程与触发条件评估 | 不阻塞 Phase 1/2；不在本地默认路径扩展租户 |
| 模型 OAuth 与云账号 | 分离 provider OAuth 与 openliri 云账号授信；模块、存储键与 UI 命名分开 | 不混用 refresh token/凭据存储 |
| 数据合规与驻留 | 上线前按适用法域完成隐私/合规评审，明确数据驻留区域、留存与导出/删除流程 | 纳入 Phase 1/3 门禁 |

### 10.2 主要风险与缓解

| 项 | 风险/影响 | 缓解/验证 |
|---|---|---|
| 跨进程刷新竞争 | 桌面/CLI 同时刷新触发 refresh 重放检测，导致用户被强制登出 | 单一 token owner / 独立 Device Flow 会话；并发刷新测试 |
| 凭据泄露 | refresh token 被渲染进程/日志/配置文件窃取，造成账号接管 | OS 安全存储、主进程隔离、最短暴露、轮换/撤销、日志脱敏测试 |
| 租户混淆/越权 | 客户端伪造 tenant 或跨租户 ID 访问，造成数据泄露 | token `tid` + 服务端统一 policy + 数据层过滤 + 跨租户负向测试 |
| 缓存串号 | 切换账号/租户后旧缓存或迟到响应写回新作用域 | 不透明 ID 分桶、epoch 丢弃迟到响应、切换/登出清理测试 |
| 静态官网漂移 | 为图方便把认证/密钥/数据库塞进静态站，破坏部署与安全边界 | 独立子域/独立仓库/CI 静态产物检查；本方案硬约束 |
| 云服务故障/抖动 | 刷新失败或云端不可用影响本地体验，或重试风暴放大故障 | 本地不依赖云端；错误区分与退避；不自动重试非幂等请求 |
| 密钥/令牌被盗 | 签名密钥泄露或 token 被重放 | 短 TTL、JWKS 轮换、refresh family 撤销、敏感操作重认证、事件响应预案 |
| 开放重定向/CSRF/CORS | 官网或控制台被利用窃取授权码/token | 固定允许列表、BFF 会话、CSRF 防护、精确 CORS 白名单与安全头测试 |
| 合规/隐私 | 未明确数据驻留、留存、删除与用户同意，导致上线受阻 | 数据分类、审计最小化、导出/删除/留存流程、上线前法务评审 |
| Issue 治理失效 | 租户标签被当作关闭本地缺陷的理由，或本地 handler 继续扩散租户逻辑 | 分级规则、评审检查、本地可达回归测试、Phase 0 分类落盘 |

### 10.3 Phase 1 尾项默认裁决（2027-01-01 按建议确定）

| 项 | 默认裁决 | 当前落地/门禁 |
|---|---|---|
| 签名密钥托管 | 自托管默认文件密钥库：`CLOUD_AUTH_KEY_FILE`（默认随 DB 目录的 `signing-keys.json`），原子写、权限 0600、重启复用并保留轮换重叠密钥；托管生产优先接云 KMS/Secret Manager 的 KeyProvider；私钥禁止进入 DB/日志/仓库 | 文件密钥库已实现并测试（`tests/keyStore.test.ts`）；KMS 适配器为后续工作 |
| 限流/暴力破解 | 进程内固定窗口（60 秒）：登录 10/分（邮箱+IP）、注册 5/分（IP）、Device 授权 10/分（client+IP）、token 60/分（client+IP）、authorize 30/分（user+IP）、租户写 30/分（user+IP）；返回 429 + `Retry-After`；仅 `CLOUD_AUTH_TRUST_PROXY=1` 时信任 `X-Forwarded-For` | 已实现并测试（`tests/rateLimit.test.ts`）；多实例上线前必须改为共享限流存储（如 Redis），不得直接横向扩容 |
| 邀请与邮件投递 | Phase 1 保留一次性邀请 token 仅返回给已认证的 owner/admin（不写日志/审计）；生产公开发布前必须接入邮件投递并默认关闭 HTTP 明文 token 返回，该切换为上线门禁 | 当前仍为 HTTP 返回 token；邮件发送/outbox 未实现 |
| MFA/Passkey/密码找回/邮箱验证 | 不纳入 Phase 1 首切片，Phase 2/3 补齐；公开发布前必须具备邮箱验证与密码找回，MFA/Passkey 按合规要求启用（建议默认启用） | 后续阶段；未实现 |
| 数据驻留/合规 | 默认中国大陆境内（`cn`）部署与存储，默认禁止跨境传输；上线前完成 PIPL/隐私告知/留存/导出删除评审；其他区域需单独评估后按单区域驻留配置 | 上线门禁；不在方案中虚构法律结论 |
| 部署形态 | 单容器/进程 + SQLite 持久卷 + 密钥文件卷（或 KMS），TLS 在反向代理终止；服务默认绑定 `127.0.0.1`，健康检查 `/health`；多实例前先替换限流/会话共享存储 | 部署清单与镜像构建为后续工作 |
| Feature flag 名称 | Phase 2 在 `packages/kernel/src/core/featureFlags.ts` 单一事实源登记 `CLOUD_ACCOUNT`（默认 false）与 `CLOUD_SYNC`（默认 false）；env 覆盖按既有 `FEATURE_<NAME>` 约定；Phase 1 不修改客户端 | 已登记（默认 false，env 覆盖 true-only，契约测试通过） |
| 契约/威胁模型评审 | 以当前契约 + Phase 1 实现/负向测试为基线，进入 staging 前完成独立评审并登记结论；不阻塞本地开发 | 待签核 |
| 存量 Issue 范围标注 | 维持需 GitHub 权限的 Phase 0 尾项；不在无权限环境下伪造完成 | 待执行 |

---

## 11. 关联证据索引

- 静态官网事实：`liri-website/package.json:6-20`、`liri-website/astro.config.mjs`、`liri-website/.github/workflows/deploy.yml`、`liri-website/README.md`、`liri-website/src/pages/**`（无 API/auth 路由）；独立仓库远端 `cocosoft/liri-website`。
- 既有租户裁定：`tenant-scope-adjudication.md`（单进程多租户当前非真实部署形态；租户化改造需触发条件）。
- 现有认证实现：`app/src/cli/handlers/authHandler.ts`（模型供应商 GitHub/Google OAuth）、`packages/infra/src/system/auth/AuthManager.ts`（API Key/OAuth/CloudCredentials）；不是 openliri 用户统一认证。
- 本地会话隔离边界：`session-isolation-solution-20270101.md`、`parallel-sessions-isolation-solution-20270101.md`。
- 法域与合规评审材料：按 §10.3 默认裁决（中国大陆境内默认驻留、默认禁止跨境），上线前由合规评审补充具体结论，不在本方案中虚构法律结论。

---

## 12. 变更记录

| 日期 | 变更 |
|---|---|
| 2027-01-01 | 初版：固化 Liri 本机单用户 + openliri.com 云端多租户 + 统一认证边界；评估 liri-website 为静态 Astro 官网，不建议在其中实现多租户认证后端；给出云端模块、客户端接入、数据边界、Issue 分类与分阶段路线 |
| 2027-01-01 | v2 优化：新增核心不变量/非目标；明确 public/confidential 客户端凭据边界、系统浏览器与 loopback/Device Flow 安全要求、单一 token owner 与跨进程刷新约束；明确 access token 绑定 active tenant、租户切换重签与服务端权限不变量；补齐凭据存储/登出/切换代次/缓存隔离、数据删除导出与合规边界；收敛域名/部署/令牌/同步冲突等默认决策；补齐负向安全验收矩阵、阶段退出条件与风险缓解 |
| 2027-01-01 | Phase 1 首切片：新增独立服务 `services/cloud-auth`（ES256 JWT/JWKS、PKCE 授权码、refresh 轮换/重放撤销、Device Flow、租户/RBAC/邀请/审计、HTTP API），24 项测试与类型检查通过；staging/生产密钥管理/限流/CLI 联调仍待完成 |
| 2027-01-01 | Phase 1 尾项裁决与实现：固化签名密钥托管、限流、邀请/邮件、MFA、数据驻留、部署形态、feature flag 名称等待决策项；实现持久化文件签名密钥库、登录/OAuth/租户端点限流、请求体上限与容器部署产物（30 项测试、类型检查通过） |
| 2027-01-01 | Phase 1 独立审查修复：浏览器授权登录接续、可信代理 IP/限流修复、scope 强制、OAuth 错误码、nonce 强制、`/device` 确认页、邀请撤销端点、CSRF 防护、租户不变量与会话撤销、统一 policy、refresh/audit 异常语义、审计 requestId 与哈希链、流式请求体限制、CORS 配置（44 项测试、类型检查通过） |
| 2027-01-01 | Phase 1 生命周期与运维补齐：过期数据清理任务、账户级 `revoke-all`、access token 单 `jti` 撤销、admin token 触发的签名密钥轮换端点（47 项测试、类型检查通过） |
| 2027-01-01 | Phase 1 邀请邮件投递：`WebhookEmailSender`、`exposeInvitationToken` 默认关闭、未配置邮件返回 503、投递失败撤销邀请并返回 502（50 项测试、类型检查通过） |
| 2027-01-01 | Phase 1 邮箱验证与密码找回：验证/重置 token、注册自动发验证邮件、密码重置撤销全部会话、邀请接受前校验邮箱已验证（54 项测试、类型检查通过） |
| 2027-01-01 | Phase 1 TOTP MFA：加密 secret 存储、恢复码、enroll/confirm/disable/status、API 与浏览器登录二次验证（58 项测试、类型检查通过） |
| 2027-01-01 | Phase 1 共享限流：SQLite `StoreRateLimiter` 重启持久化/同机多实例共享，服务端默认 sqlite 可配 memory（59 项测试、类型检查通过） |
| 2027-01-01 | Phase 1 邮件 outbox：加密载荷落库、后台 flush、指数退避重试与失败标记，服务端 webhook 默认走 outbox（60 项测试、类型检查通过） |
| 2027-01-01 | Phase 1 Passkey/WebAuthn：CBOR/COSE 解析、注册/断言验签、passkey 第二因素登录与 signCount 回归保护（62 项测试、类型检查通过） |
| 2027-01-01 | Phase 1 Idempotency-Key：租户创建/邀请创建/邀请接受支持 24h 幂等重放与冲突检测（64 项测试、类型检查通过） |
| 2027-01-01 | Phase 1 游标分页：租户/成员/审计列表支持 limit/cursor/nextCursor 与非法参数校验（66 项测试、类型检查通过） |
| 2027-01-01 | Phase 1 outbox 运维与部署产物：admin outbox 查询/重试端点、docker-compose 与 nginx 示例（67 项测试、类型检查通过） |
| 2027-01-01 | Phase 1 密钥保留/轮换与审计导出：按年龄裁剪非 active 签名密钥、定时轮换配置、admin 审计分页导出（含哈希链字段）（69 项测试、类型检查通过） |
| 2027-01-01 | Phase 1 Passkey 无密码首因素登录：通用挑战选项（不泄露账号存在性）+ 断言登录会话创建（70 项测试、类型检查通过） |
| 2027-01-01 | Phase 1 数据生命周期：账号数据导出与 owner 确认删除租户并清理关联会话/邀请/令牌（71 项测试、类型检查通过） |
| 2027-01-01 | Phase 1 账号注销：密码/MFA/确认串校验、共享租户唯一 owner 冲突保护、个人租户与用户数据清理（73 项测试、类型检查通过） |
| 2027-01-01 | Phase 1 浏览器 Passkey 胶水：`/login` 无密码登录与 `/login/mfa` 第二因素 WebAuthn 脚本（74 项测试、类型检查通过） |
| 2027-01-01 | Phase 1 outbox 失败告警：可选 webhook 上报失败批次最小摘要（无邮箱/token/载荷），5s 超时（75 项测试、类型检查通过） |
| 2027-01-01 | Phase 1 签名密钥加密文件存储：可选 passphrase 文件，scrypt+AES-256-GCM 加密落盘并支持 legacy v1 读取（76 项测试、类型检查通过） |
| 2027-01-01 | Phase 2 客户端核心 SDK：`services/cloud-auth-client` 实现 PKCE、刷新 single-flight、租户切换、Device Flow 与 CloudApiClient（3 项 SDK 测试通过） |
| 2027-01-01 | Phase 2 OS 安全存储适配：`PlatformTokenStore` 支持 Linux secret-tool / macOS security / Windows DPAPI（加密文件），命令运行器可注入并覆盖跨平台单测（6 项 SDK 测试通过） |
| 2027-01-01 | Phase 2 Feature flag 登记：`CLOUD_ACCOUNT`/`CLOUD_SYNC` 默认 false、`FEATURE_*` true-only 覆盖契约测试通过 |
| 2027-01-01 | Phase 1 部署自检：`smoke.ts` 校验 health/discovery/JWKS（77 项服务测试通过） |
| 2027-01-01 | Phase 2 CLI 联调：Device Flow CLI 打印用户码/账号摘要、不输出 token，调用 /v1/me 后撤销（7 项 SDK 测试通过） |
| 2027-01-01 | Phase 2 多账号隔离：`CloudAccountManager` 按账号分桶存储凭据，切换账号中止在途请求并丢弃迟到响应（9 项 SDK 测试通过） |
| 2027-01-01 | Phase 1 认证加固：Passkey 仅接受 none attestation（拒绝 packed 等未校验声明）；Passkey-only 账号注销不再误要求 TOTP code（79 项服务测试通过） |
| 2027-01-01 | Phase 1 跨主机共享限流：零依赖 Redis RESP 客户端 + Lua 原子固定窗口 + 故障本地降级（81 项服务测试通过） |
| 2027-01-01 | Phase 1 会话管理：`GET /v1/auth/sessions` 与 `DELETE /v1/auth/sessions/{sessionId}` 支持查看/撤销指定会话及刷新令牌（82 项服务测试通过） |
| 2027-01-01 | Phase 1 KMS/Secret Manager 外部命令适配：`CommandSigningKeyStore` 以 load/save 子命令 + stdin/stdout JSON 对接密钥管理 CLI（84 项服务测试通过） |
| 2027-01-01 | Phase 1 运维稳定性：限流存储配置校验、SIGTERM/SIGINT 优雅关闭（flush outbox 后停监听/关库），本地进程 smoke 自检通过 |
| 2027-01-01 | Phase 1 云端资源契约：`GET/POST /v1/workspaces` 与 `/v1/sessions`，租户+用户隔离、角色权限、审计与幂等键（85 项服务测试通过） |
| 2027-01-01 | Phase 3 配额/用量基础：30 天窗口租户配额、`GET/PUT /v1/quota`、`GET /v1/usage`、服务端用量记账与超配额 429（86 项服务测试通过） |
| 2027-01-01 | Phase 3 同步冲突基础：workspace/cloud session 版本号乐观并发更新（`409 VERSION_CONFLICT`）与删除接口（86 项服务测试通过，764 expect） |
| 2027-01-01 | Phase 3 上传预览脱敏：客户端 `redactForCloudUpload` 本机遮蔽凭据/本地路径/令牌/循环引用，不修改原对象（11 项 SDK 测试通过） |
| 2027-01-01 | Phase 3 显式上传/撤回：cloud session 支持 32KiB `content` 与版本冲突，`CloudSyncClient` 强制确认、脱敏后上传、更新带 version、可撤回（13 项 SDK 测试通过，86 项服务测试/766 expect） |
| 2027-01-01 | Phase 1 密码修改：`POST /v1/auth/password/change` 重新验证当前密码、撤销全部会话（含 Web 会话）与刷新令牌并审计（87 项服务测试通过/775 expect） |
| 2027-01-01 | Phase 3 模型代理：`POST /v1/model-proxy/chat/completions` 服务端凭据转发、角色权限、配额预检与上游 usage 记账（89 项服务测试通过/793 expect） |
| 2027-01-01 | Phase 1 审计外部留存：按 rowid 游标批量 webhook 导出、失败不推进游标可重试、可配周期任务（91 项服务测试通过/811 expect） |
| 2027-01-01 | Phase 3 配额补偿：模型代理响应后超配额仍记账避免丢账，后续调用配额预检 429 拦截（92 项服务测试通过/820 expect） |
| 2027-01-01 | Phase 1 MFA 恢复码轮换：密码 + 有效 MFA 码校验后替换旧恢复码并审计（93 项服务测试通过/830 expect） |
| 2027-01-01 | Phase 2 浏览器账户页：`/account` 展示资料/会话并提供撤销、改密、登出入口，CSRF 双提交、不持久化 token（94 项服务测试通过/841 expect） |
| 2027-01-01 | Phase 3 用量汇总接口：`GET /v1/usage/summary?from=&to=` 按指标聚合数量/事件数并校验范围与权限（95 项服务测试通过/851 expect） |
| 2027-01-01 | Phase 3 用量成本账本：按配置单价估算 `costMicros` 并随事件/汇总统计（95 项服务测试通过/853 expect） |
| 2027-01-01 | Phase 2/3 类型化资源 API：`CloudResourceApi` 封装资料、workspace/session、配额与用量查询（15 项 SDK 测试通过/109 expect） |
| 2027-01-01 | Phase 2 作用域缓存：`ScopedCloudCache` 按账号/租户/用户隔离，失效后拒绝迟到写入（16 项 SDK 测试通过/124 expect） |
| 2027-01-01 | Phase 3 账单基础：按周期生成用量成本快照账单、列表与标记已支付（owner/admin 权限、跨租户隔离、审计）（96 项服务测试通过/873 expect） |
| 2027-01-01 | Phase 2/3 账单客户端接入与幂等：发票创建支持 Idempotency-Key，SDK `CloudResourceApi` 增加账单生成/列表/支付方法（96 项服务/876 expect，17 项 SDK/130 expect） |
| 2027-01-01 | Phase 3 账单作废：`POST /v1/billing/invoices/{id}/void` 仅 issued 可作废并幂等、审计，SDK 增加 `voidInvoice`（96 项服务/881 expect，17 项 SDK/132 expect） |
| 2027-01-01 | Phase 1 运维统计：admin token 保护的 `GET /admin/stats` 汇总核心资源计数（97 项服务测试通过/896 expect） |
| 2027-01-01 | Phase 1 TOTP 防重放：持久化已用时间步并拒绝同一步重复验证码（97 项服务测试通过/898 expect） |
| 2027-01-01 | Phase 1 管理目录：admin 用户/租户分页检索（关键字过滤、游标分页、安全字段）（98 项服务测试通过/915 expect） |
| 2027-01-01 | Phase 3 账单退款：已支付账单退款记录、累计退款上限校验、退款列表与 SDK 方法（98 项服务/926 expect，17 项 SDK/135 expect） |
| 2027-01-01 | Phase 1 租户数据导出：owner 导出成员/邀请/工作区/云端会话/配额用量/账单（去敏感字段）（99 项服务测试通过/945 expect） |
| 2027-01-01 | Phase 2 邮件链接页面：`/verify-email` 与 `/reset-password` 使用 URL hash token 调用验证/重置接口（100 项服务测试通过/955 expect） |
| 2027-01-01 | Phase 2 认证入口页面：`/register`、`/forgot-password` 与登录页链接，`/account` 纳入 return_to 白名单（101 项服务测试通过/964 expect） |
| 2027-01-01 | Phase 2 账户页 Passkey 管理：`/account` 支持列出/注册/删除 Passkey（96 项服务/885 expect） |
