---
alwaysApply: true
---
# Liri 项目规则文档
**版本**: 7.33.0 | **更新**: 2026-11-18

## §1 基础规则

### 1.1 安全与合规
- 严禁硬编码敏感信息；禁止出现 Anthropic/CLAUDE 相关内容；严禁删除数据库结构（仅允许新增/修改字段）

### 1.2 开源协议规范
**MIT License**：Rust `.rs` 文件 **必须添加** 协议头，TS/TSX 建议添加。模板见 `.license-header.txt`。
检查命令：
```powershell
# Rust/TS 文件协议头检查
gci -Recurse -Include *.rs | % { if ($(gc $_.FullName -Raw) -notmatch "MIT License") { "Missing: $($_.FullName)" } }
gci -Recurse -Include *.ts,*.tsx | % { if ($(gc $_.FullName -Raw) -notmatch "MIT License") { "Missing: $($_.FullName)" } }
```

### 1.3 开发规范
- 技术栈：TypeScript + Rust；禁止模拟数据；方法禁止重复；禁止 `any` 类型——**新代码零 any**（2026-09-14 校正：本行原写 `@typescript-eslint/no-explicit-any: error`，与实际不符；实际为 `client/eslint.config.js#L32` 的 `'warn'`，且同文件 L59-L63 对部分文件关闭该规则。存量 `any` 11 处 / 8 文件待专项清理，清理后应提升为 `error`）
- **向后兼容策略**：当前应用无正式用户，所有重构/迁移**无需考虑向后兼容**。旧类型、旧文件、旧接口可直接删除或重写，无需保留兼容层或 deprecation 过渡期。待有用户后重新评估此策略。

### 1.4 环境变量规范
前缀分类：`DEEPSEEK_*`(AI)、`SECURITY_*`(安全)、`LOG_*`(日志)、`DATABASE_*`(数据库)、`PERMISSION_*`(权限)、`TOOL_*`(工具)、`CHANNEL_*`(通道)、`A2A_*`(对外 Agent 协议：`A2A_ENABLED` / `A2A_API_KEYS` / `A2A_PUBLIC_URL` / `A2A_DELEGATE_MAX_WAIT_MS`)

**环境变量命名与读取规范（CFG-5，2027-01-02）**：
- **命名归属**：`LIRI_*`（核心运行时 / 配置 / 开关）、`FEATURE_*`（功能开关，映射 `featureFlags` 的 `FEATURE_<NAME>`）、`SECURITY_*`（安全策略）、`LOG_*`（日志）、`CHANNEL_*`（通道）、`A2A_*`（对外 Agent 协议）、`OTEL_*`（OpenTelemetry 标准）、`PROVIDER_<NAME>_*`（模型供应商动态发现）；供应商标准凭据名（`DEEPSEEK_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` 等）属生态兼容例外，用于读取 `.env`。
- **存量遗留**：`PYAPP_*`、`Liri_*`（混合大小写）等历史前缀**只减不增**，新配置一律用 `LIRI_*` / `FEATURE_*`；旧别名 / 运行时回退按 CFG-3 清理，不保留双读。**2027-01-02（CFG-5）**：注册表 321 个 envVar 已全部标准化为大写 `LIRI_*` 等标准前缀（`Liri_*` 21 个改名、`PYAPP_*`/`PY_APP_*` 7 个改名；`plugins.dir`/`analytics.telemetryDisabled` 两个重复别名已删除并入 `plugins.overrideDir`/`telemetry.disabled`；Performance 5 个动态键登记注册表、慢操作阈值改走 `getRuntimeConfig`），注册表层遗留前缀 = 0；直读/动态名中的核心遗留名已清理（CACHE_DIR/STREAM_JSON/TELEMETRY_LEVEL/PROFILE_QUERY/WRITE_SAFE_ROOT/SLO_VERSION/bridge 11/SIMPLE_MODE 等改 `LIRI_*`）；hooks env 注入已改 `LIRI_HOME`/`LIRI_SESSION_ID`/`LIRI_PLATFORM`/`LIRI_SKILL_ROOT`/`LIRI_PLUGIN_*`；ConfigLayers CLI env layer 改 `LIRI_LAYERS_*`（profile 选择 `LIRI_LAYERS_PROFILE`）。生产代码功能性遗留 env 名已清零，剩余仅历史注释/代码常量/迁移门禁（`PYAPP_PROJECT_DIR` 裸读阻断）引用。命名登记表（生成物）见 `.trae/architecture/env-naming-registry.md`，由 `scripts/gen-env-naming-registry.ts` 生成/校验。
- **平台 env（非应用配置）**：`NODE_ENV`、`PATH`、`PATHEXT`、`ComSpec`、`SHELL`、`HOME`、`USERPROFILE`、`APPDATA`、`LOCALAPPDATA`、`ProgramFiles*`、`SystemRoot`、`TERM*`、`TMUX`、`WT_SESSION` 等 OS / shell / 终端环境事实单列在 `scripts/envAccessCore.ts#PLATFORM_ENV_KEYS`（大小写不敏感），不进注册表、不计入 `configManager.env` 字面量 key 基线；新增此类平台 key 须先在此声明。Liri 自有配置仍须登记注册表。
- **读取入口**：业务代码禁止直接 `process.env`（新增直读被 `bun run lint:env-access` 阻断）；新配置 key 先在 `packages/infra/src/config/runtimeConfigDefinitions/part1–part4.ts` 登记（注册表入口仍是 `runtimeConfigRegistry.ts`），再经 `getRuntimeConfig` 读取；批量 / 动态名读取走 `configManager.env(name)` / `configManager.envSnapshot()`；infra 低层 utils 走 `readUtilEnv` / `readUtilEnvSnapshot`；结构性边界（路径 / 启动 / 凭据适配器 / 插件宿主 / 功能开关适配器）集中登记在 `scripts/envAccessCore.ts#DEFAULT_ENV_ACCESS_ALLOWLIST`，每条必须带 reason。
- **新 key 门禁**：`configManager.env('LITERAL')` 的新增未登记字面量 key 会被 `lint:env-access` 阻断；`configManager.env` 存量字面量 key 已清零（2027-01-02，基线 0 个；平台 env 36 个单列 `PLATFORM_ENV_KEYS`），新增未登记字面量 key 一律阻断；直接 `process.env` 冻结基线 0 处 / 0 文件（仅 44 个结构性 allowlist 文件）。基线见 `.trae/architecture/env-access-baseline.json`。
- **路径类 env**：`OUTPUT_DIR` / `DOWNLOADS_DIR` 等由 `main.ts` 运行时注入、供子进程继承；源码内路径解析统一走 `@openliri/infra/environment` 的 resolver（`resolveOutputDir` / `resolveDownloadsDir` / `resolveAttachmentsDir` 等），不直接读这些 env。

**运行时注入（main.ts 自动设置，子进程继承）**：
| 环境变量 | 对应函数 | 路径 | 用途 |
|----------|---------|------|------|
| `OUTPUT_DIR` | `resolveOutputDir()` | `~/.pyapp/output/` | AI 生成文件 |
| `DOWNLOADS_DIR` | `resolveDownloadsDir()` | `~/.pyapp/downloads/` | AI 下载材料 |

**安全相关功能开关（默认值 / 生效语义 / 回退方式）—— R07-2 清单（2026-10-07）**

> **唯一事实源约定**：本表与 `packages/kernel/src/core/featureFlags.ts` 的**字面默认值**必须一致，由
> `bun run lint:doc-code`（`scripts/check-doc-code-consistency.js` 的 `SAFETY_SWITCHES`）**逐项断言**
> —— 任一侧改单边即 **CI 阻断**（防「误翻转安全开关」静默改变安全姿态）。
> **例外一行**：`LIRI_PLUGIN_REQUIRE_SIGNATURE` 的默认值**不是字面量**，而是「信任锚目录里有没有 `*.pem`」
> （随包官方钥随安装包分发 ⇒ 安装版默认开），故 `SAFETY_SWITCHES` 无法覆盖；它由
> `PLUGIN_SIGNATURE_ASSERTIONS` **单独断言**（env 名 + 「信任锚即意图」默认语义 + 随包公钥真实存在）。
> 改这一行的口径时，须同批更新该断言表。
> 改默认值时必须**同批**更新本表 + 断言表，并在台账登记理由。
>
> 清单规模：**22 项**（21 项字面默认值断言 + 1 项自动默认 `LIRI_PLUGIN_REQUIRE_SIGNATURE`；2027-01-02 CFG-3 删除死别名 `PERMISSION_CHECKS` / `SANDBOX` / `BASH_APPROVED_REVALIDATE`；2026-11-14 D2+ 新增 `GOAL_STARTUP_RESUME`、D3 新增 `PLAN_STARTUP_RESUME`、`PLAN_SYSTEM_RESUME`；A4/A5 Bash 灰度；PR2 新增 `EXECUTION_TWO_PHASE_CANCEL`；**P0-3 新增 `CODE_RUN_DEEP_SCAN_STRICT`、P0-2 新增 `CLIENT_STREAM_EXECUTION`；§6-#11 新增 `REQUIRE_BEARER`；T25-07 新增 `CHANNEL_UNTRUSTED_TAINT`；T25-08 新增 `PLUGIN_THIRD_PARTY_INPROCESS` 与 `PLUGIN_HOST_PROCESS`；T25-08 P2 新增 `LIRI_PLUGIN_REQUIRE_SIGNATURE`（**信任锚存在即开**，第三方插件清单签名闸）**）。

| 开关 | 默认 | 生效语义 | 回退方式 | 触发条件（何时重开） |
|------|:----:|---------|---------|:----:|
| `VERIFIER_FAIL_CLOSED` | `true` | 验证器失败即判失败（**不静默通过**） | `FEATURE_VERIFIER_FAIL_CLOSED=false`（灰度回退旧行为） | — |
| `SECURITY_SCAN` | `true` | 输入安全扫描 | `FEATURE_SECURITY_SCAN=false` | — |
| `SECURITY_AUDIT` | `true` | 安全审计留痕 | `FEATURE_SECURITY_AUDIT=false` | — |
| `UNATTENDED_MODE` | `false` | 无人值守（**默认关**，须显式开启） | `FEATURE_UNATTENDED_MODE=true` | §2-#6 |
| `OUTPUT_GUARD` | `false` | 输出侧护栏（PII 打码 / 注入回显观测） | `FEATURE_OUTPUT_GUARD=true`；**翻转前须满足 [guardrails-dual-side.md §9.2](../specs/guardrails-dual-side.md) 的 P1–P5 前置**（MIT 协议头邮箱与密钥字段 FP、静默改写、不可逆落盘） | §2-#1 |
| `OUTPUT_GUARD_BLOCK` | `false` | 护栏改为**阻断**（仅 `OUTPUT_GUARD=true` 时生效） | `FEATURE_OUTPUT_GUARD_BLOCK=true` | §2-#2 |
| `OUTPUT_GUARD_KEEP_ORIGINAL` | `false` | 护栏**改写审计**（`validation/output_guard_applied`）是否连**原文**一起落盘；**默认只记元数据**（动作/护栏名/原文长度/原文 SHA-256） | `FEATURE_OUTPUT_GUARD_KEEP_ORIGINAL=true`；**开 = 未打码内容落入本地事件日志**（P26-2 P4 隐私取舍） | §2-#3 |
| `RESOURCE_GOVERNOR` | `false` | 跨会话准入 / 抢占 / 排队（P26-1） | `FEATURE_RESOURCE_GOVERNOR=true` | §2-#4 |
| `PRO_SECURITY_SUITE` | `false` | 高级安全套件 | `FEATURE_PRO_SECURITY_SUITE=true` | §2-#5 |
| `BASH_INTERPRETER_GUARD` | `false` | 高能力**解释器命令**人工确认（node/bun/npm/python/pwsh 等；A4） | `FEATURE_BASH_INTERPRETER_GUARD=true` | §2-#8 |
| `BASH_APPROVAL_STRICT` | `true` | 批准**严格模式**（禁用命令名级放行，仅精确 hash；A5）—— 2026-10-31 翻为**安全基线**（B3 已把命令名级放行收窄为结构化签名；真实日志「命令名级放行命中」= 0 ⇒ 实用摩擦 ≈ 0） | `FEATURE_BASH_APPROVAL_STRICT=false`（灰度回退旧行为） | — |
| `EXECUTION_TWO_PHASE_CANCEL` | `false` | 两段式取消（`CANCEL_REQUESTED`→`abort()`→grace→`CANCELLED`；**未确认则保留 lease**，后续消息排队；PR2） | `FEATURE_EXECUTION_TWO_PHASE_CANCEL=true` | §2-#10 |
| `CODE_RUN_DEEP_SCAN_STRICT` | `false` | code_run **深扫未完成即拒绝**（SWC 原生 CallExpression 深扫 `skipped`/`failed` ⇒ `security-rejected`；**默认关时保留"跳过"行为但结果带出 `scanStatus`**；P0-3） | `FEATURE_CODE_RUN_DEEP_SCAN_STRICT=true` | §2-#12 |
| `CLIENT_STREAM_EXECUTION` | `false` | 客户端 `/v1/chat/stream` **接入 Execution**（SSE 入口 `acquire` + 注入 `executionId` ⇒ 工具写前记账 + fail-closed；终态 `complete`/`fail`；P0-2） | `FEATURE_CLIENT_STREAM_EXECUTION=true` | §2-#13 |
| `PLAN_SYSTEM_RESUME` | `true` | **计划续跑走系统级**（D3 三期）：开 ⇒ 启动期唤醒命中时调用 `PdcaLaunchCoordinator.resumePlan`，由 `PlanDrivenLoop` 采纳既有计划继续执行（不新建计划、已完成步骤不重做、失败/取消步骤不重跑）；**2026-11-16 用户裁定翻为默认开**（21 模式 #6） | `FEATURE_PLAN_SYSTEM_RESUME=false`（回退 = 一期"消息注入"式续跑） | §2-#19 |
| `PLAN_STARTUP_RESUME` | `true` | **重启后计划续跑**（D3）：启动期扫描 `running` 且**心跳过期**（>10min）但仍在 24h 内推进过的计划（按心跳倒序、单次最多 5 个），各登记一次 `plan-startup:<planId>:<heartbeatMs>` 唤醒；到点由既有 selfWake 执行器注入「计划续接」指令（剩余步骤 + 依赖，要求不新建计划）并续跑会话，同时把崩溃残留的 `running` 步骤复位为 `pending`；触发前二次校验「仍可续且心跳未变」；**2026-11-16 用户裁定翻为默认开**（21 模式 #6） | `FEATURE_PLAN_STARTUP_RESUME=false`（不扫描 / 不登记 / 不解析） | §2-#18 |
| `GOAL_STARTUP_RESUME` | `true` | **重启后目标续接**（D2+）：启动期扫描"最近 24h 内推进过"的 `active`/`blocked` 目标（按最近更新倒序、单次最多 5 个），各登记一次 `goal-startup:<goalId>:<updatedAt>` 唤醒；到点由既有 selfWake 执行器注入 `continue_goal` 并续跑会话。触发前二次校验"仍非终态且期间无推进"（陈旧唤醒作废）；**2026-11-16 用户裁定翻为默认开**（21 模式 #11） | `FEATURE_GOAL_STARTUP_RESUME=false`（不扫描 / 不续跑，历史遗留唤醒也作废） | §2-#17 |
| `REQUIRE_BEARER` | `true` | **非回环暴露面必须带登录态**（`LIRI_HTTP_HOST` 非回环 或 `headless` 变体 ⇒ 无有效 `Bearer` 一律 401，不再回落本机身份；`/v1/health*`、`/v1/a2a*` 豁免；桌面/CLI 回环不受影响） | `FEATURE_REQUIRE_BEARER=false`（灰度回退旧行为） | — |
| `CHANNEL_UNTRUSTED_TAINT` | `true` | **渠道来源 Taint**：通道入站驱动的会话打标 `origin='channel'`（只升不降）⇒ `sideEffect !== 'none'` 的工具（bash/写文件/子代理/网络发送…，判定复用 `tools/toolEffects.ts`；未声明效果 fail-closed）一律拒绝；桌面/REPL/CLI 零变更（T25-07） | `FEATURE_CHANNEL_UNTRUSTED_TAINT=false`（灰度回退旧行为） | — |
| `PLUGIN_THIRD_PARTY_INPROCESS` | `false` | **第三方插件准入闸**：`~/.pyapp/plugins/installed/**` 等文件/安装型插件默认**不在主进程内加载**（它们在主进程 `import` 执行 ⇒ 可读 `.env` / spawn 子进程）；单插件放行走 `LIRI_PLUGIN_TRUSTED_IDS`；第一方 bundled 插件不受影响（T25-08 P0） | `FEATURE_PLUGIN_THIRD_PARTY_INPROCESS=true`（整体回到旧行为，自担风险） | §2-#16 |
| `LIRI_PLUGIN_REQUIRE_SIGNATURE` | **自动**（信任锚含 `*.pem` ⇒ 开） | **第三方插件清单签名闸**（T25-08 P2）：「信任锚即意图」—— 信任锚 = 随包 `app/trusted-keys/` ∪ `<plugins 根>/trusted-keys/` ∪ `LIRI_PLUGIN_TRUSTED_KEYS_DIR`（**并集**，任一目录真正含 `*.pem` 即启用）；启用后未签名 / 非受信任钥签名的第三方插件**拒绝安装与加载**；第一方 bundled 插件（`BundledPluginManager`）不受影响 | `LIRI_PLUGIN_REQUIRE_SIGNATURE=false`（灰度回退旧行为：过了准入闸即加载，不验证来源） | — |
| `PLUGIN_HOST_PROCESS` | `true` | **第三方插件子进程宿主**：获授权的第三方插件由 `plugins/host/PluginHostSupervisor` 拉起独立进程（env 白名单 ⇒ 读不到宿主 `.env`；崩溃有界重启；工具经 RPC 回主进程执行并留审计）；关 = 回到主进程内 `import(entryPath)`（仍受上面准入闸约束）；逃生 `PLUGIN_THIRD_PARTY_INPROCESS=true` 优先于本开关（T25-08 P1） | `FEATURE_PLUGIN_HOST_PROCESS=false`（回到进程内执行） | — |

> **「触发条件」列口径（2026-10-09）**：`§2-#N` 指向「**默认关项 · 触发条件登记表**」[`default-off-switches-review-gates.md §2`](../specs/default-off-switches-review-gates.md) 的第 N 行（含**可观测信号 + 阈值 + 窗口 + 复评节奏**）；`—` = **默认开**（无"何时重开"之问）。本列**只放指针**，**不把散文触发条件塞进规则表**（见 `development-workflow.md §2.14 规则 5` / R12-1）。登记完整性由 `bun run lint:doc-code` 断言（`scripts/check-doc-code-consistency.js` 的 `REGISTRATION_ASSERTIONS`）**强制** —— 新增默认关项而漏登记即 CI 阻断。

### 1.5 文件存储规范

#### 三层分离架构
| 层级 | 根路径 | Git 跟踪 | 定位 |
|------|--------|---------|------|
| 第一层：代码文档 | `app/docs/` | ✅ | 知识库、帮助文档（跟随安装目录） |
| 第二层：项目数据 | `~/.pyapp/data/` | ❌ | 运行时数据 — 部署安全，Program Files 安装也具备写入权限 |
| 第三层：用户数据 | `~/.pyapp/` | ❌ | 配置、记忆、技能（跨项目） |

**细目**：详见 [paths.ts](file:///E:/PY/Documents/CODES/PY_APP/packages/kernel/src/core/paths.ts)。命名统一 `~/.pyapp/`，禁用 `~/.Liri/`。

#### 数据库统一约定

**本地身份（桌面 / CLI / 后台）**：所有模块共用唯一 `app.db`，通过 `resolveDbPath()` 获取。

```typescript
import { resolveDbPath } from '@openliri/infra/environment';
constructor(dbPath: string = resolveDbPath()) { this.dbPath = dbPath; }
```

**已认证身份（租户级，2026-10-24 拍板）**：库按**租户**分（`<data>/tenants/<tenant>/app.db`），
租户内用户靠行的 `owner_key`（`<tenant>:<user>`）隔离 —— 通过 `resolveTenantDbPath()` 获取；
**每条读都必须带 `owner_key` 过滤**（漏一处即租户内跨用户越权），并配「漏过滤」门禁。

```typescript
import { resolveTenantDbPath } from '@openliri/infra/environment';
constructor(dbPath: string = resolveTenantDbPath()) { this.dbPath = dbPath; }
```

- 实例缓存键 = **`tenantId`**（同租户共用一个连接/实例），不再按用户分实例。
- 跨用户**维护动作**（过期清理 / 保留裁剪 / 重复行折叠）可不带 owner 过滤，但必须在代码注释中显式说明。
- `resolveScopedDbPath()`（`tenants/<t>/users/<u>/app.db`）**已停用**；仍需按用户**物理**隔离的非 DB 资产
  （`credentials.json`、工作区/会话目录）继续走 `resolveScopedDataDir()`。

### 1.6 Write-Ahead Persistence（写前持久化）规范

**核心原则**：渲染所依赖的数据必须先落盘，再从持久层读取后渲染。禁止"内存优先 → 异步落盘"模式。

#### 适用范围
所有流式数据、会话状态、消息数据、Block 数据。

#### 具体规则

1. **关键节点即时落盘**：以下节点必须立即（immediate=true）触发持久化，不可依赖防抖：
   - tool_call 完成/失败时（`status === 'completed' | 'failed'`）
   - 输出截断/流结束时（`finishReason === 'length'`）
   - 会话切换前（`flushPendingSaves` 必须 await 完成，超时保护 3 秒）

2. **非关键节点防抖**：中间文本 chunk 等非关键变更可用 200ms 防抖，减少写放大。

3. **前端渲染从持久层读**：切换会话时必须从后端 HTTP `getSessionMessages()` 读取完整数据再渲染，禁止依赖内存缓存。当前实现：
   - `sessionStore.switchSession()` → `sessionService.getMessages(id)` → `chatCoordinator().setMessages(messages)`

4. **读一致性保证**：落盘操作完成（HTTP 响应返回）后，切换会话的读取操作才能开始。`stopMessage()` 和 `flushPendingSaves()` 必须在 `getMessages()` 之前完成。

5. **超时保护**：所有 flush/落盘操作必须有超时保护（上限 3 秒），防止 HTTP 挂起阻塞用户体验。

6. **后端消息持久化**：`ChatManager.streamMessage()` 中生成的助手消息必须在 yield `done` chunk 之前完成 `_addAndPersistMessage()` 持久化。`CoreAPIImpl.chatStream()` 从 `result.value` 中读取已持久化的消息 ID 构建最终响应。

#### 违反示例
```typescript
// ❌ 禁止：切换会话前不等待落盘完成
chatCoordinator().stopMessage();
// 直接切换到新的会话 — flushPendingSaves 未调用

// ✅ 正确：先停止流，再落盘，确认后切换
chatCoordinator().stopMessage();
await chatCoordinator().flushPendingSaves();  // 超时保护 3 秒
const session = await sessionService.switch(id);
const messages = await sessionService.getMessages(id);  // 从盘读
chatCoordinator().setMessages(messages);
```

#### 「模型可见 ⇔ 已落盘」红线（强制，2026-09-22 新增；对标 deepseek-harness）

**任何进入模型请求的内容，都必须能从事件日志（`events.jsonl`）重建。新增"模型可见输入"必须同批新增一个 session 事件。**

- **事实源**：`packages/service/src/session/types/events.ts` 的 `LiriEventType`（类型联合）与 `LiriEventMap`（载荷）；读取/写入校验在 `packages/service/src/session/types/knownEventTypes.ts`。（2026-10-01 B11 本体：原 `app/src/chat/types/` 整目录迁入 `app/src/session/types/`，**拍平**；2026-11-13 P1：session 并入 `packages/service/src/session`；见 [layer-inversion-service-app-app-ui.md](../specs/layer-inversion-service-app-app-ui.md) 的 B11 执行记录）
- **三处必须同批同步**（现由**编译期**强制，不依赖人工记得）：
  1. `LiriEventType` 联合；
  2. `LiriEventMap` 载荷 —— 由 `LiriEvent<T>.data: LiriEventMap[T]` 的泛型索引强制；
  3. `ALL_SESSION_EVENT_TYPES` 登记清单 —— 由 `knownEventTypes.ts` 末尾的**穷尽断言**强制（漏登记 ⇒ `TS2322: Type 'true' is not assignable to type 'never'`）。
- ❌ 禁止：把提示词、工具/技能清单、注入上下文、检索结果等**模型可见输入**只写进内存或投影（`messages.jsonl`），而不落为事件。
- ❌ 禁止：事件类型变更只改类型联合/载荷而不改登记清单（或反之）。
- **事件 `seq` 必须传 `0`**（2026-11-15 新增，实证 11 处返工）：由 `EventLog.append` 在 **mutex 内原子分配**；
  ❌ 禁止自行 `getStreamTailSeq() + 1` —— 同一会话的事件写入者是**并发**的（流式主循环 / 工具轮 / 空闲期复核 /
  后台标题 / PDCA），自行取尾号会在并发下撞号，而 `append` 对 `duplicate-seq` 按**幂等丢弃且不告警** ⇒ 事件静默丢失。
  历史坑：`streamMessageToolLoop` 的 P3-7a（`tool/result` 并发）与 2026-11-15 的 11 处批量收敛（`e24f4dbda` / `5d25223fb` / `bd8cdc56c` / `9a9826b98`）。
- **缓冲合并 ≠ 丢弃**（2026-11-18 补登，审计见 [event-drop-audit.md](../specs/event-drop-audit.md) §2-D6）：允许把连续
  正文 chunk 合并写盘、把相邻 `thinking` 合并为一行，但**合并后必须仍可从 `events.jsonl` 重建**；
  任何"合并即丢弃"（不落行、也不留替代事件）的实现按丢事件处理。
- **为什么需要**：这是轨迹视图、回放与审计"可复现"的前提 —— 缺了它，"模型当时看到了什么"无法回答，且新增输入可绕过事件日志而**不被任何机制发现**（本约束在参照仓库以仓库级 `AGENTS.md` 红线强制同一语义）。

**验收**：`bun run typecheck` 必须能捕获漏登记（改 ①/② 而不改 ③ ⇒ 编译失败，已实测：移除一个登记项即报 `TS2322`）；涉及模型可见输入的功能变更，须在方案/PR 中给出对应的事件类型。

#### 1.4.1 文件上传规范（强制执行）
上传入口统一：client 端使用 `fileService.upload()`/`uploadBase64()`，app 端使用 `AttachmentManager` 保存到 `~/.pyapp/attachments/`。
禁止 `path.resolve(process.cwd(), 'uploads')` 或任何项目目录下的自定义 upload 目录。

### 1.5 模型数据一致性规范（数出同源）

**核心原则**：数据库是模型/Provider 的**唯一事实来源**，运行时必须从 DB 同步。禁止"数据库有但运行时无"或"UI 显示但实际不可用"。

**强制规则**：
1. `handleListModels()` 返回的 Provider 必须在 `ProviderRegistry` 中已注册（`syncDBProvidersToRegistry()` 确保）
2. 所有创建/更新/删除操作必须通过 `ProviderManager`（写 DB `providers` 表），再通过 `ProviderSyncService` 同步到运行时
3. 启动入口不得 `providerRegistry.getOrCreate()` 手动注册，必须从 `syncDBProvidersToRegistry()` 获取
4. 环境变量回退仅当 DB 中无对应记录时作为 fallback

**实现管线**：`用户配置 → ProviderManager（写 DB providers 表） → ProviderSyncService.syncDBProvidersToRegistry() → ProviderRegistry（运行时） → getByModel() / getByType()`

**红线**：
- ❌ `repl.ts`/`main.ts` 中手动 `getOrCreate('ollama', ...)` ❌ 返回的 Provider 在运行时不存在 ❌ 绕过 `ProviderManager` 直接修改 `ProviderRegistry`

### 1.6 规则文件索引
| 文件 | 生效 | 用途 |
|------|------|------|
| `project_rules.md` | 始终 | 本文件，编码规范 |
| `PY_APP.md` | 始终 | 通用行为准则（先思考再编码、简洁优先、外科手术式修改、目标驱动、证据驱动） |
| `coding-standards.md` | 始终 | 编码铁律（CS01-CS08，AI 可执行） |
| `task-execution.md` | 始终 | 任务执行行为（TE01–TE10：调用上限、静默报告、完成总结、路径收敛、中断恢复） |
| `code-deletion.md` | **删除/清理代码** | 代码删除安全流程（CD01–CD07；关键模块禁以"无静态引用"为删依据） |
| `session-budget.md` | 长任务 / 台账写入 | 会话预算与交接纪律（SB01–SB11：单写入点、检查点、降回显） |
| `paths.md` | 磁盘IO时 | 路径使用规范 |
| `frontend.md` | 前端开发 | 前端规则 |
| `architecture.md` / `architecture-compliance.md` | 架构/重构/审查 | 架构原则 + 合规规则（R00–R15）；物理包边界门禁 **R1–R34** 见 `bun run lint:infra` |
| `model-usage.md` | 模型/AI 相关 | 模型使用规则（DB 唯一事实源、禁止硬编码模型名/属性表） |
| `development-workflow.md` | 开发任务 | 开发流程 |
| `versioning.md` | 版本规划 | 版本管理 |
| `version-consistency.md` | 发版 / 改版本号 | 版本号一致性检查（多文件同源） |
| `operations.md` | 部署/安全 | 运维Checklist |
| `benchmark-rules.md` | 手动`#Rule` | 对标分析规范 |

> 架构合规规则配套检查脚本 `bun run lint:arch` 与物理包边界门禁 `bun run lint:infra`。涉及基础设施复用、数据模型统一、模块边界控制时必须查阅。
>
> **分层模型唯一事实源**：`scripts/modules-to-layers.json`（`layerOrder` / `allowedDependencies` / `modules`）。层序 `entry > ui > app > service > infra > core`；任何规则文档中的层表若与之冲突，**以事实源为准**（层表与判据见 `architecture-compliance.md#R06-008`，2026-10-01 已按事实源重写）。

#### 1.6.1 前后端接口清单（强制）

接口唯一事实来源为 **[api-spec.md](file:///E:/PY/Documents/CODES/PY_APP/.trae/docs/api-spec.md)**。涉及新增/修改 HTTP/IPC 调用、调试数据不一致、PR 跨端变更时必须先查阅。

**核心原则**：
1. 后端 HTTP 路由和 Rust IPC 命令必须在清单中有对应条目
2. 前端服务方法必须与清单 §4 映射表一致
3. 新增接口优先 HTTP（`/v1/*`），Rust IPC 仅 fallback
4. 清单中标注的已知缺口（§5），新增功能时应同步补齐

### 1.7 前端规范
详见 [frontend.md](file:///E:/PY/CODES/Liri/.trae/rules/frontend.md)。React 19 + TS + Tauri 2 + TailwindCSS + Zustand；禁止 Mock；PascalCase + `.tsx`。（2026-09-15 校正：本行原写 "React 18"，与实测不符——`client/package.json` 实际为 `react` / `react-dom` **19.3.0**（校正前实测 19.2.8）、`@testing-library/react` **16.3.3**、`@types/react(-dom)` 19.3.0。同批已同步：`frontend.md §3.1` 技术栈表、`AGENTS.md` 第二层规则表。）

### 1.8 日志规范
**唯一入口**：`monitoring/logs/Logger.ts`。❌ 禁止 `utils/log`、`utils/logger`（已删除）、`utils/monitoring`、`console.log`。

**优先使用门面 `getLogger(module)`**，命名约定 `<大模块>:<子模块>`（如 `channels:registry`、`session:gateway`）。

```typescript
import { getLogger } from '@modules/monitoring';
const logger = getLogger('channels:registry');  // ✅ 推荐（默认 INFO/json，同 module 复用单例）

// 仅当需**自定义配置**（level / format / source / colorize / otelTraceEnabled 等）时才直接构造，
// 并注明理由：
import { Logger, LogLevel } from '@modules/monitoring/logs/Logger';
const logger = new Logger({ level: LogLevel.DEBUG, module: 'channels:registry' });  // ✅ 例外（需注明理由）
const logger = new Logger({ level: LogLevel.INFO });  // ❌ 缺 module
```

> 架构门禁 **R11-001** 会扫描任何直接构造（`new Logger(`）并记 warning：**默认形态（INFO/json）一律走 `getLogger(module)`**；
> 自定义配置属"存量回退清单"，需人工确认。2026-09-24 已按此收敛 `monitoring/memProfile.ts`、`monitoring/memoryPressure/MemoryPressureMonitor.ts`。

### 1.9 错误处理规范
**唯一入口**：`error/types.ts` 的 `AppError`。**所有 catch 块必须通过 `handleError()` 统一处理**，禁止手写 `logger.error + tracker.record`。

```typescript
import { handleError } from '@modules/error/handleError';
try { await riskyOperation(); }
catch (e) { await handleError(e, { module: 'channels:web', action: 'connect' }); }

// ❌ 禁止：手写分散处理 + 空 catch
catch (e) { logger.error(e.message); tracker.record(e); }
try { nonCriticalOp(); } catch { /* @ignore-catch 缺注释 */ }
```

**`handleError()` 内部职责**：非 `AppError` 自动包装 → Logger 记录 → `ErrorTracker.record()` → 可选 `rethrow`。不做 EventBus publish（由桥接层订阅 ErrorTracker 事件后转发）。

**`@ignore-catch` 注释规范**：非关键路径 catch 块如不调 `handleError()` 必须标注原因。

**自动门禁（2026-12-12 起）**：`bun run lint:error-handling:check`（`ci` + pre-commit，阻断新增）—— catch 必须命中「统一入口 / 重抛 / 结构化失败 / 本地包装 / `@ignore-catch`」五类之一；存量按 `.trae/architecture/error-handling-baseline.json` 冻结，判据见 [architecture-compliance.md R17](./architecture-compliance.md)。

**工具失败归因（2026-12-12 起）**：`bun run lint:tool-failure:check`（`ci` + pre-commit，阻断新增）—— 工具返回 `success:false` 的对象字面量必须带 `failureKind`（取值 ∈ `TOOL_FAILURE_KINDS`，唯一事实源在 `packages/infra/src/utils/toolContract/ToolResult.ts`）；非 ToolResult 信封的中间载荷（`createToolResult(data, …)` 的 data、驱动/生成器的中间结果）须用 `@tool-failure-exempt <原因>` 显式登记，空原因不算。判据见 [architecture-compliance.md R18](./architecture-compliance.md)。

**错误子模块接线（2026-12-12 起）**：`bun run lint:error-consumers:check`（`ci` + pre-commit，阻断新增）—— `packages/infra/src/error/**` 的导出若在定义文件之外零引用，必须标 `@deprecated` 并写明"未接线 + 现役替代 owner + 观察期"（整模块未接线用文件头标注）；标注 ≠ 删除，退役仍须走 `code-deletion.md` CD01–CD06。判据见 [architecture-compliance.md R19](./architecture-compliance.md)。

#### 1.9.1 其他关键规则
- **业务异常必须 `throw new AppError()`**，禁止 `logger.warning` 替代（错误到不了 ErrorTracker）
- **failure-logs JSON schema** 必须包含 AppError 核心字段（`error`、`category`、`severity`、`errorCode`、`errorStack`、`context`、`retryCount`/`maxRetries`、`startedAt`/`failedAt`）
- **发现问题自动提交 GitHub Issue**（与 `PY_APP.md` §5「发现即记录」配套；Liri 开发默认执行）
  - **触发范围**：分析/实现/排查中发现的预存 bug、缺陷、不一致、安全隐患、技术债或未覆盖缺口，且具备代码位置（`文件:行`）、日志/复现/测试等证据；纯猜测、风格偏好、无证据推测不提交。
  - **先去重**：创建前先 `gh issue list --state open --search "<模块/关键错误词>"`；已有同类 issue ⇒ 追加证据评论（`gh issue comment <N>`），不重复创建；当前正在处理的源 issue 本身不重复创建。
  - **创建命令与模板**（默认仓库 `cocosoft/Liri`，可用 `--repo` 显式指定）：
    ```
    gh issue create --repo cocosoft/Liri \
      --title "[bug|enhancement][模块] <一句话现象/目标>" \
      --body $'## 现象\n...\n\n## 代码依据\n- path/file.ts:line ...\n\n## 影响\n...\n\n## 建议与验收\n...'
    ```
    标题前缀用 `[bug]` 或 `[enhancement]` 并带模块标签；按证据定级标签（`P0`/`P1`/`P2`/`P3`，证据不足时先不强行定级），不得夸大或粉饰；正文不得包含密钥/token/个人信息/用户隐私数据。
  - **失败回退**：`gh` 未安装/未登录/网络失败/权限不足时，回退记录到 `dev_docs/error_repairs/预存错误与待处理问题.md`（**仅本地草稿，禁止 `git add/commit/push`**）并在本次交付说明中明确告知用户，禁止静默跳过。
  - **后续闭环**：修复提交信息引用 `resolve #N`；关闭前附证据评论（验证命令/结果/遗留边界）；顺手修复的同类问题也先建 issue 再关联提交关闭，避免问题只留在会话里。
- **全局异常兜底**：main.ts 必须注册 `unhandledRejection` + `uncaughtException`，调 `handleError()` 处理
- **顶层 catch**：`AppError` 仅 CRITICAL/HIGH 级别 publish 到 globalEventBus

### 1.10 入口与启动规范
- 编译入口：`src/pyapp.ts`（`process.chdir()` + 根目录解析）
- 模块入口：`src/main.ts`（`launch()` 统一分发）
- ❌ 禁止直接调用 `main.tsx` / `main_with_modules.tsx` / `index.ts`
- 启动模式：`CLI | REPL | MCP | DAEMON | TEST`

### 1.11 MCP 模块架构
- 标准层：`services/mcp/`（核心类型、客户端、传输层）
- 增强层：`mcp/`（引用标准层，不重复实现）
- ❌ 禁止两套实现重复定义相同类型

### 1.12 术语规范（歧义消除）
| 术语 | 中文 | 含义 | 涉及模块 |
|------|------|------|---------|
| token (LLM) | **词元** | 文本最小单位，按词计费 | `TokenTracker`, `CostTracker` |
| token (Security) | **令牌** | 安全凭据 | JWT, OAuth, API Key |
| memory (Knowledge) | **记忆** | 持久化上下文 | `memory/` 模块 |
| memory (RAM) | **内存** | 运行时资源 | 堆检查、`StorageFactory` |

### 1.13 路径与依赖管理规范

**路径注册表唯一入口**：`packages/infra/src/environment/paths.ts`，所有路径通过 `@openliri/infra/environment` 获取。❌ 禁止 `@modules/config/paths`（已删除）、`path.join(homedir(), '.pyapp')`、`process.cwd()` 拼路径、`join(resolveDataDir(), 'xxx')` 绕过已有函数、在 constants.ts 中自建路径常量。

```typescript
import { resolveOutputDir, resolveDbPath } from '@openliri/infra/environment';  // ✅
```

**三层路径**：
| 层级 | 函数 | 路径 |
|------|------|------|
| 第一层（代码文档） | `resolveDocsDir()` | `{root}/app/docs/` |
| 第二层（项目数据） | `resolveDataDir()` / `resolveDataSubDir()` | `~/.pyapp/data/` |
| 第三层（用户数据） | `resolvePyappHome()` | `~/.pyapp/` |
| DB / 缓存 | `resolveDbPath()` / `resolveCacheDir()` | `~/.pyapp/data/`（DB: `~/.pyapp/data/app.db`；缓存: `~/.pyapp/data/cache/`） |
| 输出 / 下载 / 临时 / 附件 / 媒体 | `resolveOutputDir/DownloadsDir/TempDir/AttachmentsDir/MediaDir()` | `~/.pyapp/{output,downloads,temp,attachments,media}/` |

完整函数列表见 [paths.ts](file:///E:/PY/Documents/CODES/PY_APP/packages/kernel/src/core/paths.ts)。命名统一 `~/.pyapp/`，禁用 `~/.Liri/`。

**环境变量语义**（⚠️ 2026-09-11 O11 修正：此处原写作 `PYAPP_*`，与代码不符，按文档配置会**静默失效**）：`LIRI_PROJECT_DIR`（项目根目录）、`LIRI_DATA_DIR`（第二层）、`LIRI_HOME`（第三层），均由 `pyapp.ts` 设置。代码常量定义见 [paths.ts](file:///E:/PY/Documents/CODES/PY_APP/packages/kernel/src/core/paths.ts)（`ENV_LIRI_PROJECT_DIR` / `ENV_LIRI_DATA_DIR` / `ENV_LIRI_HOME`）。

**目录变更步骤**：①搜索 `backend/` 等旧路径 ②更新 `environment/paths.ts` ③更新健康检查/监控引用 ④更新文档/Docker/`.gitignore` ⑤`bun run typecheck` ⑥验证健康报告

**红线（一票否决）**：❌ `join(homedir(), '.pyapp')` ❌ `process.cwd()` 拼路径 ❌ 硬编码相对路径 ❌ 自建 fallback ❌ 新建 `.db` 文件 ❌ 表名冲突

### 1.14 通道系统规范

**唯一真相源**：`packages/channels/src/channels/` 为通道**唯一实现层**。（⚠️ 订正 2026-10-12：`core/gateway/` **已移除** —— 该目录于 2026-08-06 下线，**不存在**"遗留兼容层"。）

**注册唯一入口**：`channelBootstrapper`（单例）→ `channelRegistry.register()`。❌ 绕过 Registry 直接注册 ❌ 新增对**已移除的** `core/gateway/` 的依赖。`register()` 内置双重注册守卫。

**消息路由统一**：所有入站消息必须走 `routeChannelMessage()`。管线：`①帧验证(非空/时间戳/格式/大小/安全) → ②去重(channels/dedup/index.ts) → ③共享会话写入 → ④会话创建/复用 → ⑤CoreAPI.chat() → ⑥出站回调`。❌ 绕过 `routeChannelMessage()` 直调 `CoreAPI.chat()` ❌ 自建去重 ❌ 适配器自建帧验证。

**事件总线分层**：`ChannelEventBus`（独立实例）与 `globalEventBus` 选择性桥接：
- **不上桥**：`heartbeat`、`streaming_token`（高频，通道内部）
- **上桥**：`message_inbound → task:created`、`error → channel:critical_error`、`connected_count_changed`、`registered`、`config_changed/app:shutdown/app:initialized` 向下桥接
- **红线**：❌ `globalEventBus` 上发布高频通道事件 ❌ 通道模块直接依赖 `globalEventBus`

**通道上限**：环境变量 `CHANNEL_MAX_COUNT`，默认 **10**（非 Infinity）。启动日志输出配额比率，超限输出 warning。

**废弃代码**：（⚠️ 订正 2026-10-12）`ChannelManager` / `GatewaySetup` / `GatewayTool` 在本仓**已无实体**（曾记录的 `process.emitWarning` 要求**不适用**）；通道管理工具统一为 `tools/ChannelTool`（原 `GatewayTool` 已并入它）。

**DevicePairingService**：归属 `channels/`，通过 `ChannelEventBus` 通信，不依赖具体通道实现。

**Logger module 命名约定**：`channels:<子模块>`（如 `channels:registry`、`channels:web`、`channels:routing`、`channels:setup`）。

### 1.15 技能系统规范（来源归一化）

**三来源唯一模型（物理目录隔离，禁止混放）**：

| 来源 | 唯一事实源 | 位置 |
|------|-----------|------|
| 内置 | `BundledSkillLoader`（程序化数组，以 `BUNDLED_SKILL_NAMES` 为准；当前 22 个 prompt 型） | `packages/skills/src/skills/loaders/sources/BundledSkillLoader.ts`，启动经 `initBuiltinSkills` 注册到 `skillRegistry` 单例 |
| 用户 | SKILL.md（YAML front matter） | `~/.pyapp/skills/<name>/SKILL.md` |
| 第三方 | ClawHub 等市场安装 | `~/.pyapp/skills/vendor/<safeId>/`（`resolveVendorSkillsDir()`，`LocalSkillStore` 默认路径，`getSkillInstallPath` 做 `[:\/\\]→_` 映射） |

**强制规则**：
1. ❌ 禁止重建 `packages/skills/src/skills/builtin/` 目录——内置唯一来源是 BundledSkillLoader，SKILL.md 目录从未存在
2. ❌ 禁止把第三方技能存到 `~/.pyapp/skills/` 根目录（用户目录）——物理隔离是来源识别的唯一依据
3. ❌ 禁止用 `path.join(homedir(), '.pyapp', 'skills')` 等拼路径——统一 `resolveUserSkillsDir()` / `resolveVendorSkillsDir()`
4. **verify 不是技能**：机械验证是工具函数 `packages/query/src/query/verifyProject.ts`（TAORLoop/PDCA reviewStep 直连），禁以 skill 形式重造；BundledSkillLoader 中的 `verify` 仅为 prompt 型指导技能
5. **启动自动加载**：已安装第三方技能由 `init.ts` `adapter.loadSkills()` 注册进 registry（仅安装时实时注册不够）
6. **技能执行边界（2026-12-08 P2 起，用户裁定方案 A）**：**提示词技能**仅注入提示词，❌ 禁止 shell 执行（SkillPreprocessor 无 execSync、`SkillTool` 无 shell 分支）；**可执行技能包**（`~/.pyapp/skills-executable/<name>/skill.json`，默认关 `EXECUTABLE_SKILLS=false`）只能经**受治理的 `skill_run` 工具**在平台沙箱内运行（`sandboxLevel='execution'` ⇒ `shell` 风险档 + 审批；环境变量白名单、cwd 固定为包根、输出截断、超时强杀；不注册进 prompt 技能 registry）。危险能力（shell/paths/allowed-tools/hooks）必须用户确认
7. **文件操作入口**：删除/克隆/列表/关联内容/启用禁用/导入一律 `validateSkillId`（safeSkillId.ts 在 `skills/loaders/adapter/`）
8. **文档一致性**：`app/docs/SKILLS.md` 与 `插件系统/skills.md` 列出的内置技能必须与 BundledSkillLoader 实际数组一致，禁止虚构技能名
9. **统一来源契约（SkillProvider）**：新增技能来源必须实现 `SkillProvider`（`skills/loaders/SkillProvider.ts`：name/list/get/invalidate，候选含 rank/locator）；Bundled/File/MCP/Plugin 四加载器 + ClawHub 适配器已实现。❌ 禁止新增"只实现 loadSkills 的来源"——统一经 `collectSkillsFromProviders` 聚合
10. **技能注入索引全量（2026-09-01 根源修复）**：`<available_skills>` 注入必须列出**全部** prompt 型启用技能名（渐进披露仅列名，token 极小）；❌ 禁止按数量截断注入列表（曾致用户新增技能按注册顺序靠后被挤出、模型永不可见——"添加的技能死活找不到"根因）。`SkillInjectionService.maxActiveSkills` 仅作历史兼容字段，不再参与截断
11. **`impl` 为必填（2026-10-06 订正；原「可选」表述失实）**：`skills/types/index.ts` 的 `Skill.impl: SkillImplementation` **必填** —— 全部 **5 处生产构造点**均提供 `impl`（`skills/services/SkillInjectionService.ts` · `skills/utils/skillParser.ts` · `skills/loaders/sources/BundledSkillLoader.ts` · `skills/loaders/adapter/RemoteSkillHubAdapter.ts` · `skills/loaders/adapter/clawhub/{ClawHubConverter,ClawHubAdapter}.ts`；2026-10-06 取证）。**原第 6 处 `skills/services/skillService.ts` 已于 2026-10-07 随 P2-8 ② B 类复核删除**（全仓零消费者；连带其专用的 4 个 Track C 桥接类型 `SkillInfo`/`SkillExecutionResult`/`SkillServiceConfig`/`SkillDefinition`）。**不存在「合法的无 `impl` 技能」**：无 `impl` 既不能展示也不能执行，无对应语义 ⇒ 读取点**无需**写缺失回退（CS03：不为生产中不可达的形态加防御）。`SkillRegistry.register` 内的 `skill.impl?.kind` **仅**为历史测试 mock 的容错（其注释所指回归用例现已不存在）。❌ 禁止 `!` 非空断言、`as any`、`@ts-ignore` 绕过类型；新增读取点以 `impl` 必填为准，`bun run typecheck` 是强制检查点
    > ⚠️ **订正依据**：原表述（"2026-09-13 V-14 类型契约收敛：`Skill.impl?` 可选 + 所有读取方必须处理缺失 + 改回必填即编译失败"）**在代码与台账中均无落地证据**（类型始终为必填；台账无 V-14 记录）⇒ 按**代码事实**订正。取证见 `dev_docs/任务计划-20261004.md §17.4-B`。

**前端展示**：`GET /v1/skills/system` 的 `source` 按真实来源映射（builtin/official/third_party/user）；`handleListSystemSkills` 用户扫描必须 `exclude:['vendor']` 避免用户/第三方混淆。

### 1.16 工具注册表与生命周期规范（归一化 2026-09-01）

**工具注册表单一（唯一写入口）**：
- 唯一写入口：`getToolRegistry()`（`src/tools/ToolRegistry.ts` 全局单例）
- `ToolManager` 为兼容门面：构造统一 `options.registry || getToolRegistry()`。❌ 禁止 `new ToolRegistry()` + `setToolRegistry()` 覆盖全局（曾致 MCP/插件注册目标分裂）
- `globalToolManager`（`tools/core/ToolManager.ts`，**Proxy 包装层**，暴露 `getInner(): EnhancedToolManager`）与 `getToolManager()`（`tools/ToolManager.ts`，**增强层本体**，暴露 `loadBuiltinTools()` / `getRegistry()`）是**两个同名类**、**不是同一实例** —— 包装层经 `getInner()` 取到增强层。
  - ⚠️ **2026-10-02（D-229）订正**：本行原文写「二者为同一实例」，**与实测不符**（D-227 依赖反转改造时实际抛 `TypeError: this.toolManager.getInner is not a function`）。需要「加载内置工具 + 取注册表」时须经 `getInner()`；`getCoreAPI().getToolManager()` 门面返回的是**包装层**。取证见 `dev_docs/error_repairs/预存错误与待处理问题.md`（§1.16 表述不准条）

**注册 → disposer 约定（EffectScope 模式）**：
- skill/plugin/MCP 三方统一：注册返回 disposer，注销按 LIFO 逆序执行
- MCP：`MCPToolBridge.registerServerTools` 返回 disposer（ToolManager 注销 + mcpToolRegistry 清理 + dependencyRegistry.withdraw）

---

## §2 版本历史
- **v7.33.0**: §1.6「模型可见 ⇔ 已落盘」红线补 **「缓冲合并 ≠ 丢弃」**（纯文档，**无行为变更**）—— 承接 `event-drop-audit.md` §2-D6 / §3-F3：允许连续正文 chunk 合并写盘、相邻 `thinking` 合并为一行，但合并后必须仍可从 `events.jsonl` 重建；"合并即丢弃"按丢事件处理。
- **v7.32.0**: §1.6 新增**事件 `seq` 约定**（纯文档，**无行为变更**）—— 事件写入必须传 `seq: 0`，由 `EventLog.append` 在 mutex 内**原子分配**；❌ 禁止 `getStreamTailSeq() + 1`（同一会话写入者并发：流式主循环 / 工具轮 / 空闲期复核 / 后台标题 / PDCA）⇒ 撞号后 `duplicate-seq` 按**幂等丢弃且不告警**，事件静默丢失。来源：2026-11-15 实测收敛 **11 处**同类写法（`e24f4dbda` / `5d25223fb` / `bd8cdc56c`，随后 `9a9826b98` 删掉 4 个无消费者注入口）；更早的 `streamMessageToolLoop` P3-7a 已记录同一坑。
- **v7.30.0**: 文档治理（物理包化后的地址订正，**纯文档，无行为变更**）—— §1.6 规则文件索引补齐 5 行（`PY_APP.md` / `task-execution.md` / `session-budget.md` / `version-consistency.md` / `model-usage.md`，索引此前与 `.trae/rules/` 实际 16 个文件不一致），`coding-standards` 范围 `CS01-CS07` → **`CS01-CS08`**，架构合规范围 `R01–R06` → **`R00–R15`** 并注明物理包边界门禁 **R1–R34**（`bun run lint:infra`）；§1.14 通道唯一实现层 `src/channels/` → `packages/channels/src/channels/`；§1.15 `BundledSkillLoader` / `skills/builtin` 与 `verifyProject.ts` 路径 → `packages/skills` / `packages/query`
- **v7.29.0**: §1.4 **`BASH_APPROVED_REVALIDATE` 语义订正（如实）** —— 该项自 **2026-11-06（P0-3）** 起为 **legacy 别名（全仓无读取点）**：硬拦截层自 S1-2（2026-10-11）已恒定执行，而「批准只免审批交互」现由 `BashTool` 直接按 `isApproved` 判定。旧实现把默认值 `true` 读成"再弹一次 ask"，导致**批准后立刻重弹同一张卡**（真机 `session_mw4sdx7ma4abe32ea4`：批准 → 30ms 后 `security_analyzer_ask` → 再弹卡，无限审批环）。**默认值与 `SAFETY_SWITCHES` 断言不变**，仅订正文档语义（`lint:doc-code` 通过）。
- **v7.28.0**: §1.4 安全开关清单 **21 → 22 项**，新增 **`LIRI_PLUGIN_REQUIRE_SIGNATURE`**（默认值**由信任锚存在性决定**：随包 `app/trusted-keys/*.pem` 随安装包分发 ⇒ 安装版默认开）—— 承接 **T25-08 P2**：插件清单签名闸此前已默认生效（「信任锚即意图」），但**未进本表、不受 `lint:doc-code` 断言保护**（其默认值非 `featureFlags.ts` 字面量，`SAFETY_SWITCHES` 覆盖不到）。同步：新增 `PLUGIN_SIGNATURE_ASSERTIONS` 3 条断言（env 名 / 「信任锚即意图」默认语义 / 随包公钥真实存在）
- **v7.27.0**: §1.4 安全开关清单 **17 → 18 项**，新增 **`REQUIRE_BEARER`**（默认 `true` = 安全基线）—— 承接 **§6-#11**：HTTP 绑定**非回环**地址（`LIRI_HTTP_HOST`，如 Docker `0.0.0.0`）或 `headless` 变体时，**无有效 `Bearer` 登录会话一律 401**，不再回落 `LOCAL_PRINCIPAL`（共享密钥为空时 `verifyRequestAuth` 对任何请求都通过 ⇒ 远端可拿本机特权身份）；`/v1/health*`、`/v1/a2a*`（自带鉴权）豁免；桌面/CLI 回环绑定**零行为变更**。同步：`featureFlags.ts` + `SAFETY_SWITCHES` 断言（17 → 18）+ 本文表（触发条件 `—` = 默认开）
- **v7.26.0**: §1.5「数据库统一约定」补**租户级**口径 —— 已认证身份走 `resolveTenantDbPath()`（`tenants/<t>/app.db`），租户内靠 `owner_key` 行级隔离且**每条读必须过滤**；实例缓存键改 `tenantId`；`resolveScopedDbPath()` 停用（非 DB 的按用户资产仍走 `resolveScopedDataDir()`）。同步：`app/src` 内 `resolveScopedDbPath` 归零、14 个仓储迁移完成（基础设施专项 §6.1）
- **v7.25.0**: §1.4 安全开关清单 **16 → 17 项**，新增 **`CLIENT_STREAM_EXECUTION`**（默认 `false`）—— 承接 **P0-2**（客户端 `/v1/chat/stream` 接入 Execution 生命周期）：开 ⇒ SSE 入口 `acquire(sessionId)` 注入 `executionId`，与渠道路径**同一记账链路**（工具执行前 `await beginToolCall()` ⇒ 写前记账 + fail-closed），终态 `complete`/`fail`；关（默认）⇒ 零行为变更。同步：`featureFlags.ts` + `SAFETY_SWITCHES` 断言（16 → 17）+ 本文表 + 登记表 `default-off-switches-review-gates.md §2-#13`。设计见 [`.trae/specs/client-stream-execution.md`](../specs/client-stream-execution.md)
- **v7.24.0**: §1.4 安全开关清单 **15 → 16 项**，新增 **`CODE_RUN_DEEP_SCAN_STRICT`**（默认 `false`）—— 承接 **P0-3**（统一安全决策词汇 + 消除 `INDETERMINATE → ALLOW` 折叠）：code_run 的 SWC 原生 CallExpression **深扫未执行/失败**（`scanStatus='skipped'|'failed'`）时，开 ⇒ 按 fail-closed **拒绝**（`security-rejected`），关（默认）⇒ 保留既有"跳过"行为但结果**如实带出 `scanStatus`**（可观测，未扫描 ≠ 通过）。同步：`featureFlags.ts` + `SAFETY_SWITCHES` 断言（15 → 16）+ 本文表 + 登记表 `default-off-switches-review-gates.md §2-#12`。设计见 [`.trae/specs/security-decision-verdict.md`](../specs/security-decision-verdict.md)
- **v7.23.0**: §1.4 **`BASH_APPROVED_REVALIDATE` 默认 `false` → `true`**（**安全基线**；第九轮审查 §七 用户裁定）—— 关闭时"已批准命令**跳过整套安全拦截层**"，与审批哈希语义问题叠加风险最高。同步：`featureFlags.ts` + `SAFETY_SWITCHES` 断言（`def: true`，防静默翻回）+ 本文表（触发条件列改 `—`）。`BASH_INTERPRETER_GUARD` / `BASH_APPROVAL_STRICT` **维持默认关**（灰度；启用条件/回滚/迁移期限见 `default-off-switches-review-gates.md`）
- **v7.22.0**: §1.4 安全开关表新增 **「触发条件（何时重开）」列** —— 默认关项以 `§2-#N` **指针**指向新建的单一事实源登记表 [`.trae/specs/default-off-switches-review-gates.md`](../specs/default-off-switches-review-gates.md)（含**可观测信号 + 阈值 + 窗口 + 复评节奏**；默认开项为 `—`）。**本列只放指针，不把散文触发条件塞进规则表**。配套：新增 CI 断言 `REGISTRATION_ASSERTIONS`（`check-doc-code-consistency.js`，断言 23 → **35**）**强制"默认关项必须有登记"**（防"永久搁置"，`development-workflow.md §2.14 规则 5` / **R12-1**）。**默认值/生效语义/回退方式三列不变**（`SAFETY_SWITCHES` 断言不受影响）
- **v7.21.0**: §1.4 安全开关表 **`SANDBOX` 行语义订正（如实）** —— 该 flag **全仓无读取点**（仅出现在 flag 注册表 `featureflags/index.ts` 的 legacy 映射）；**实际驱动 bash / code_run 沙箱的是 `sandbox.landlock.{enabled,bashEnabled}`**（默认 `true` / **`false`**，见 `.trae/specs/ast-family-phased-plan.md` §8 · R25）。**默认值与 `SAFETY_SWITCHES` 断言不变**（仅订正文档语义，`lint:doc-code` 通过）；台账 **L-19**
- **v7.20.0**: §1.6 规则文件索引新增 **`code-deletion.md`**（代码删除安全流程 CD01–CD07）—— 承接第九轮外部审查 §6.2 与**沙箱误删事故复盘**：以"`lint:arch` 静态零引用"为唯一依据删除沙箱"未接线"组件（`c693698db`/`da37b9df4`/`9305397a2`）⇒ v0.4.71 整体回滚（`4356706bf`）。规则固化**删除前六步核查**（静态/动态/配置 → 构建/插件/运行时发现 → DI/反射/协议 → 测试/变体/运行模式 → 先摘入口 → 独立提交留回滚），并**禁止**对沙箱/安全/权限/会话恢复等关键模块以"无静态引用"为删除依据
- **v7.19.0**: §1.4 安全开关清单 **11 → 15 项** —— 批次 A 新增三个默认关的 Bash 安全姿态灰度开关 **`BASH_APPROVED_REVALIDATE`**（已批准命令复检）/ **`BASH_INTERPRETER_GUARD`**（高能力解释器确认）/ **`BASH_APPROVAL_STRICT`**（批准严格模式），PR2 新增 **`EXECUTION_TWO_PHASE_CANCEL`**（两段式取消；未确认则保留 lease）。同批已按 R07-2 机制更新 `SAFETY_SWITCHES` 断言（11 → 15）
- **v7.18.0**: §1.4 安全开关清单 **10 → 11 项**，新增 **`OUTPUT_GUARD_KEEP_ORIGINAL`**（默认 `false`）—— 承接 **P26-2 P4**（护栏改写审计）：`validation/output_guard_applied` 事件**默认只记元数据**（动作/护栏名/原文长度/原文 SHA-256），**开 = 未打码内容落入本地事件日志**（用户裁定 2026-10-07「默认元数据 + 开关放行原文」）。同批已按 R07-2 机制更新 `SAFETY_SWITCHES` 断言（10 → 11）
- **v7.17.0**: §1.4 `A2A_*` 清单中 `A2A_API_KEY` → **`A2A_API_KEYS`**（**多钥清单**，逗号分隔；每项 `key` 或 `key@<ISO-8601>` 过期时刻）—— 承接用户裁定「零中断轮换」（2026-10-07；`A2A_ENABLED` 仍默认关闭、**无有效钥 ⇒ 401** 不变）。设计与流程见 `.trae/specs/a2a-multikey-rotation.md`（§8.4 原为"不做"占位，本批改为已实施）
- **v7.16.0**: §1.4 新增「**安全相关功能开关**」清单（**10 项**默认值 + 生效语义 + 回退方式），并由 `bun run lint:doc-code` 的 `SAFETY_SWITCHES` **逐项断言**（代码 `featureFlags.ts` 字面值 **∩** 本表）—— 单边改动（尤其**误翻转 `OUTPUT_GUARD`**）即 CI 阻断。来源：台账 §24-**R07-2**（外部报告 §五-P1-3）
- **v7.15.0**: §1.15-11 **订正** —— 「`impl` 为可选（V-14 契约收敛）」**表述失实**（类型始终必填、台账无 V-14 记录、6 处生产构造点全部提供 `impl`）⇒ 改为如实表述「**`impl` 为必填**；无合法的无 `impl` 技能，读取点无需缺失回退」。取证：`dev_docs/任务计划-20261004.md §17.4-B`（来源 `.pyapp/output/技能系统缺陷排查报告.md` 复核）
- **v7.14.0**: §1.4 增补 `A2A_*` 环境变量前缀（对外 Agent 协议：`A2A_ENABLED` / `A2A_API_KEY` / `A2A_PUBLIC_URL` / `A2A_DELEGATE_MAX_WAIT_MS`）—— 承接 A2A 对外面（P3-1 / F2，2026-09-29；分发=OS 环境变量、轮换=单钥文档化，见 `.trae/specs/a2a-external-exposure.md` §8）
- **v7.13.0**: §1.8 日志规范口径与门禁 R11-001 对齐 —— 优先 `getLogger(module)`（默认 INFO/json，同 module 复用单例）；仅需自定义配置（level/format/source/colorize/otelTraceEnabled）时才直接构造并注明理由。同批已按此收敛 `memProfile.ts`、`MemoryPressureMonitor.ts` 两处默认形态
- **v7.12.0**: §1.6 新增「模型可见 ⇔ 已落盘」红线（事件类型三处同步改为**编译期强制**：`ALL_SESSION_EVENT_TYPES` 清单 + 穷尽断言；`KNOWN_SESSION_EVENT_TYPES` 从清单派生）—— 对标 deepseek-harness 仓库级约束，补齐"可重建性"的制度落点（轨迹对标 P0-2）
- **v7.11.0**: §1.15 技能来源契约（SkillProvider：list/get/invalidate + rank/locator，四加载器 + ClawHub 收敛）与技能注入索引全量（根治用户技能被截断不可见）；§1.16 工具注册表单一 + 注册→disposer 生命周期约定（MCPToolBridge 对齐 EffectScope）
- **v7.10.0**: §1.9 错误处理强化（handleError 统一入口、@ignore-catch、全局兜底）；§1.14 通道规范（双轨制收敛、注册/路由/事件总线/上限/废弃标记）；§1.6 Write-Ahead Persistence 规范；§1.15 技能系统规范（来源归一化：BundledSkillLoader/用户/第三方 vendor 三源隔离，verify 降级工具函数）
- **v7.9.0**: §1.5 模型数据一致性规范（数出同源）
- **v7.8.0**: §1.5 第二层数据目录移至 `~/.pyapp/data/`
- **v7.7.0**: §1.13 路径注册表迁移至 `environment/paths.ts`，全项目统一 `@modules/core/paths`（原文存证；该别名已于 2026-10-23 更名 `@openliri/kernel`）
- **v7.6.0**: §1.6.1 前后端接口清单（api-spec.md）
- **v7.5.0-v4.x**: 数据库约定、Logger 唯一入口、规则文件拆分、MCP/通道/安全/测试规范
