/**
 * 统一功能标志管理
 * 提供条件编译能力，控制可选功能的加载和行为
 *
 * 使用方式：
 *   import { feature } from '@modules/core';
 *   if (feature('AGENT_TRIGGERS')) { ... }
 *
 * 设计原则：
 *   - 集中定义，统一管理（唯一数据源）
 *   - feature() 签名与 bun:bundle 兼容，支持未来编译期 DCE 升级
 *   - 命名约定参考 CC 源码
 *
 * P3（2026-10-23，core 独立包）：**变体层改为宿主注入**。
 * 原先是内核 `import { BUILD_VARIANT_FLAGS } from './buildVariantFlags'` —— 那是构建期生成物，
 * 留在包内等于「包内出现由消费者构建脚本重写的源文件」。现在改为：
 * 宿主在入口最早期调用 `setBuildVariantFlags(...)` 推送（生成物落在 `app/src/bootstrap/`）。
 * 时序守卫：未注入且非测试环境时 `feature()` 抛 `CORE_VARIANT_FLAGS_NOT_INITIALIZED`（见 G4）。
 */
import { AppError, ErrorCategory, ErrorSeverity } from './errors.js';
import { productEnvKey } from './productIdentity.js';

/** 宿主注入的变体层（`null` = 尚未注入） */
let variantFlags: Readonly<Record<string, boolean>> | null = null;

/** 构建变体（分版标识） */
export type BuildVariant =
  | 'core'
  | 'personal'
  | 'coding'
  | 'enterprise'
  | 'headless';

/** 所有构建变体列表 */
export const BUILD_VARIANTS: readonly BuildVariant[] = [
  'core',
  'personal',
  'coding',
  'enterprise',
  'headless',
] as const;

/**
 * 当前构建变体
 *
 * 控制当前构建的版本类型，影响功能开关的默认值。
 * - 'core': 核心版（最小功能集，仅 CLI + 基础工具）
 * - 'personal': 个人版（Core + Telegram/Web 通道 + 插件）
 * - 'coding': 编码版（Personal + LSP + Notebook + 代码分析）
 * - 'enterprise': 企业版（Coding + Slack/Discord + Auth + Audit）
 * - 'headless': 无界面服务端版（**与 personal 同能力面**，构建期剔除 UI；通道默认保留）
 *
 * 可通过环境变量 `<prefix>BUILD_VARIANT` 覆盖（默认前缀 `LIRI_`；见 `productIdentity.ts`）。
 * ⚠️ 该键由 CI `variant-check` 注入，改前缀须同批改 `.github/workflows/ci.yml`。
 */
export const BUILD_VARIANT: BuildVariant =
  (process.env[productEnvKey('BUILD_VARIANT')] as BuildVariant) || 'coding';

export const FEATURE_FLAGS = {
  // ───── 变体标记（非用户可配能力） ─────
  /**
   * `core` 变体标记（2026-10-20，变体矩阵方案 §3.1）：
   * 开 ⇒ 工具装配点（`tools/utils/ToolManagerUtils.ts`）把工具面收敛为 **7 项下限**
   * （`bash` / `file_read` / `file_write` / `file_edit` / `grep` / `glob` / `ask_user_question`）。
   *
   * 由 `scripts/variant-matrix.ts` 的 `minimalToolSurface` 生成 —— **仅 `core` 为 true**；
   * 其余变体恒 `false`（与静态默认一致 ⇒ 零行为变更）。
   */
  CORE_MINIMAL: false,
  // ───── AI/Agent 功能 ─────
  /** Agent 功能 */
  AGENT: true,
  /** 定时任务触发器 */
  AGENT_TRIGGERS: true,
  /** 远程触发器 */
  AGENT_TRIGGERS_REMOTE: false,
  /** 验证代理 */
  VERIFICATION_AGENT: true,
  /**
   * 13-P0-1（2026-10-05）：验证器**降级路径 fail-closed**（默认开）。
   *
   * 验证器自身不可用/异常/响应不可解析 ⇒ `passed:false`（ESCALATE），不再降级为 APPROVE。
   * 灰度回退旧行为：`FEATURE_VERIFIER_FAIL_CLOSED=false`（`feature()` 的 env 覆盖约定）。
   */
  VERIFIER_FAIL_CLOSED: true,
  /** 代理协调模式 */
  COORDINATOR_MODE: false,
  /**
   * 主动模式（Cron 完成/失败后的主动汇报、风险告警等）。
   *
   * 2026-10-20（U-01，用户裁定「默认开启」）：`false → true`。
   * 关闭时：不建主动队列表、不启动扫描器、Cron 完成走原通知中心链路；
   * 回退方式：`FEATURE_PROACTIVE=false`（`feature()` 的 env 覆盖约定）。
   */
  PROACTIVE: true,

  // ───── Loop 系统（Phase 1-6）─────
  /** Goal-based Loop (/goal 命令) */
  LOOP_GOAL: true,
  /** Auto Verify Skill 集成 */
  LOOP_AUTO_VERIFY: true,
  /** Time-based Loop (/loop 命令) */
  LOOP_TIME: true,
  /** 模型路由自动选择 */
  LOOP_MODEL_ROUTING: true,
  /**
   * G2（2026-11-13）：**循环归因 → 自适应路由**开关（默认关，**当前未接线**）。
   *
   * 开 ⇒ `io_loop` / `no_tool_call` 终止后，组合根可用 `decideLoopFallback()`
   * （`packages/query/src/query/taor/modelFallback.ts`，纯函数）决定是否注入一次反思提示；
   * 关（默认）⇒ 判定恒为 `none`，行为与接线前逐字一致。依据
   * `dev_docs/20261112/T2-T3-20261112.md` §T2.4；灰度 `FEATURE_MODEL_FALLBACK_ON_LOOP=true`。
   */
  MODEL_FALLBACK_ON_LOOP: false,
  /** Proactive Loop (Webhook) */
  LOOP_PROACTIVE: false,
  /**
   * AlwaysOn 自主执行（U-02，2026-10-20 用户裁定「接线并默认开」）。
   *
   * 开启时：启动期从 `ProjectStore` 读取项目并注册运行时（5 分钟 tick，受既有 9 门控 +
   * 日预算 + 工具调用上限约束）；关闭时不注册、不启动，行为与接线前一致。
   * 回退：`FEATURE_ALWAYSON=false`。
   */
  ALWAYSON: true,
  /**
   * AlwaysOn **目标达成自评**（2026-10-21 用户裁定「维持不启用」，**默认关**）。
   *
   * 开 ⇒ 每轮执行收尾后多一次**只读**模型调用，对「计划 + 执行输出 + 错误 + 工具调用数 +
   * 补丁字节」做三值判定（`achieved` / `not_achieved` / `unverified`），结果进报告与通知；
   * 自评前过 `checkDailyBudget`（预算锁定 ⇒ 不评估），异常/解析失败一律 `unverified`。
   * 关（默认）⇒ v2 口径：报告固定 `unverified（未做模型自评）`，零额外模型调用。
   *
   * 为什么默认关：每轮多一次 LLM 调用，且判定本身不可靠；重新开启的前置条件是
   * 「自评口径的误判成本评估」（见 `dev_docs/20261019/待处理问题-20261019.md` 2026-10-21 裁定）。
   * 显式开启：`FEATURE_ALWAYSON_GOAL_EVAL=true`。
   */
  ALWAYSON_GOAL_EVAL: false,
  /**
   * AlwaysOn **snapshot-copy 回退**（2026-10-21 用户裁定「维持不启用」，**默认关**）。
   *
   * 开 ⇒ git-worktree 不可用（非 git 仓库 / 工作区脏）时，改为**目录快照**隔离
   * （`<data>/alwayson/snapshots/<runId>`，排除 `.git`/`node_modules`/`dist` 等；
   * 源目录 > 1 GiB 拒绝），让 AlwaysOn 在非 git 项目上也能跑；
   * 该模式**无 git 语义、不自动回灌** ⇒ 隔离区一律保留（报告 `Snapshot Kept` 指路）。
   * 关（默认）⇒ v2 口径：这类项目每轮跳过（`not_git_repo_or_dirty`），不退回直连项目目录。
   *
   * 为什么默认关：避免磁盘无限增长（保留目录缺少清理策略）；重新开启的前置条件是
   * 「保留目录的清理策略」。显式开启：`FEATURE_ALWAYSON_SNAPSHOT_FALLBACK=true`。
   */
  ALWAYSON_SNAPSHOT_FALLBACK: false,

  // ───── 系统模式 ─────
  /** 桥接模式 */
  BRIDGE_MODE: false,
  /** 守护进程模式 */
  DAEMON: false,
  /** 语音模式 */
  VOICE_MODE: false,
  /** 后台常驻模式 */
  KAIROS: false,
  /** KAIROS 简报 */
  KAIROS_BRIEF: false,
  /** KAIROS GitHub Webhooks */
  KAIROS_GITHUB_WEBHOOKS: false,
  /** KAIROS 推送通知 */
  KAIROS_PUSH_NOTIFICATION: false,
  /** 沙箱模式 */
  SANDBOX: true,
  /** 离线/无人值守模式：所有交互降级为 Inbox 排队，计划自动审批 */
  UNATTENDED_MODE: false,

  // ───── 功能系统 ─────
  /** 插件系统 */
  ENABLE_PLUGINS: true,
  /**
   * T25-08 P0（2026-10-25 用户裁定「默认拒绝 + 白名单」）：**第三方插件在主进程内加载**。
   *
   * 默认 **false** ⇒ `plugins/core/PluginLoader` 拒绝加载 `~/.pyapp/plugins/installed/**`
   * 等文件/安装型插件（它们在主进程内 `import` 执行 ⇒ 可读 `.env`、spawn 子进程）；
   * 放行单插件请用 `LIRI_PLUGIN_TRUSTED_IDS=<id>[,<id>]`（无需开本开关）。
   * 本开关 = **整体逃生**（回到隔离前的旧行为，用于灰度 / 自担风险）。
   * 触发条件登记：`.trae/specs/default-off-switches-review-gates.md` §2 #16。
   */
  PLUGIN_THIRD_PARTY_INPROCESS: false,
  /**
   * T25-08 P1（2026-10-25）：**第三方插件在子进程宿主中运行**（**默认开**）。
   *
   * 开 ⇒ 已获授权的第三方插件由 `plugins/host/PluginHostSupervisor` 拉起独立进程：
   * env 白名单（**不继承宿主 `.env`**）、崩溃有界重启、工具经 RPC 回主进程执行并留审计。
   * 关 ⇒ 回退到进程内 `import(entryPath)`（仍受 `PLUGIN_THIRD_PARTY_INPROCESS` 准入闸约束）。
   * 逃生开关 `FEATURE_PLUGIN_THIRD_PARTY_INPROCESS=true` 优先：用户显式要求"旧行为"时**不起**宿主。
   * 触发条件见 `.trae/specs/plugin-process-isolation.md` §6（P1 验收）。
   */
  PLUGIN_HOST_PROCESS: true,
  /** 技能系统 */
  ENABLE_SKILLS: true,
  /**
   * P2（2026-12-08）：**可执行技能包**（`~/.pyapp/skills-executable/<name>/skill.json`）。
   *
   * 默认 **false**：关闭时加载器不扫描、接口返回空列表。开启后**仅登记与校验**清单，
   * **不执行**入口脚本 —— 执行器（沙箱 / 权限 / 审计）需单独评审后再接。
   * 与 prompt 型技能**物理隔离**（不同目录、不同注册面），不得混入 `skillRegistry`。
   * 记录：`output/Liri-Skill升级方案-20261208.md` §七；触发条件登记
   * `.trae/specs/default-off-switches-review-gates.md` §2 #23。
   */
  EXECUTABLE_SKILLS: false,
  /** 高级命令 */
  ENABLE_ADVANCED_COMMANDS: false,
  /** 命令管道 */
  COMMAND_PIPELINE: false,
  /** MCP 系统 */
  MCP_SYSTEM: true,
  /** 模板系统 */
  TEMPLATES: false,
  /** 实验性技能搜索 */
  EXPERIMENTAL_SKILL_SEARCH: false,
  /** 工具搜索 */
  TOOL_SEARCH: true,
  /**
   * 工具披露面**严格预算**（P0-1，2026-10-30；**2026-11-16 起默认开**）。
   *
   * 开 ⇒ `filterToolsByTask` 对 `coding` / `agent` 追加**优先级截断**（`STRICT_DISCLOSURE_BUDGETS`）：
   * 恒集（`todo_write` / `agent`）永远保留，其余按 `STRICT_DISCLOSURE_PRIORITY` 取到预算（25）；
   * 未列入者**仍注册可调用**（可经 `tool_search` 检索，「披露面收窄 ≠ 删除」）。
   * 背景（实测 2026-10-30）：这两面此前无门禁，真机单轮 68 个工具 / 105.2 KB；29 会话 32 127 次
   * 调用只用到 27 个工具、前 5 占 94% ⇒ 默认收紧，基线同步下调（`tool-disclosure-baseline.json`）。
   * **翻转依据**：用户裁定 2026-11-16（21 模式 #5 Tool Use）；回退 `FEATURE_TOOL_DISCLOSURE_STRICT=false`。
   */
  TOOL_DISCLOSURE_STRICT: true,

  // ───── 工具能力包（P0-2；2026-11-05 默认翻为开，见《统一策略层方案》§3.2-2）─────
  /**
   * **可选能力包**（`CAPABILITY_PACKS` 是唯一映射表）：默认**开** ⇒ 是否下发交给任务类别白名单
   * （媒体类仍不在 default/chat/coding 白名单 ⇒ 默认不可见）；`FEATURE_TOOL_PACK_*=false` ⇒ 回到
   * "通用任务面一律不下发"。实测全开：default/chat +0、coding +9、agent +14。
   * **可见 ≠ 获授权**：权限判定（PermissionChecker / 审批 / 路径边界）与本开关无关。
   */
  TOOL_PACK_MEDIA_IMAGE: true,
  /** 能力包：媒体（视频）—— 见 `TOOL_PACK_MEDIA_IMAGE` */
  TOOL_PACK_MEDIA_VIDEO: true,
  /** 能力包：媒体（音频 / TTS）—— 见 `TOOL_PACK_MEDIA_IMAGE` */
  TOOL_PACK_MEDIA_AUDIO: true,
  /** 能力包：文档扩展（`doc_generate`）—— 见 `TOOL_PACK_MEDIA_IMAGE` */
  TOOL_PACK_DOC_EXTRA: true,
  /** 能力包：协作（团队 / 消息 / 广播）—— 见 `TOOL_PACK_MEDIA_IMAGE` */
  TOOL_PACK_COLLAB: true,
  /** 能力包：调度（cron / sleep / yield）—— 见 `TOOL_PACK_MEDIA_IMAGE` */
  TOOL_PACK_SCHEDULE: true,
  /** 能力包：工作区（worktree / kanban / 建项目 / 存会话）—— 见 `TOOL_PACK_MEDIA_IMAGE` */
  TOOL_PACK_WORKSPACE: true,
  /** 能力包：系统扩展（剪贴板 / 简报 / 代理清单 / MCP 认证）—— 见 `TOOL_PACK_MEDIA_IMAGE` */
  TOOL_PACK_SYSTEM_EXTRA: true,
  /** 能力包：桌面自动化 / 浏览器（C1，2026-11-21）—— 仍受 `BROWSER` / `COMPUTER_USE` 二次约束 */
  TOOL_PACK_DESKTOP: true,
  /** 能力包：知识库保存（C1，2026-11-21）—— 见 `TOOL_PACK_MEDIA_IMAGE` */
  TOOL_PACK_KNOWLEDGE: true,
  /** 能力包：网络抓取 / 搜索（C1，2026-11-21）—— 见 `TOOL_PACK_MEDIA_IMAGE` */
  TOOL_PACK_WEB: true,
  /** 能力包：代码智能 / REPL / 多语言执行（C1，2026-11-21）—— 见 `TOOL_PACK_MEDIA_IMAGE` */
  TOOL_PACK_CODE: true,
  /** 缓存 */
  ENABLE_CACHE: true,

  // ───── 核心工具 ─────
  /** Bash 工具 */
  BASH: true,
  /** 文件读取工具 */
  FILE_READ: true,
  /** 文件写入工具 */
  FILE_WRITE: true,
  /** 文件编辑工具 */
  FILE_EDIT: true,
  /** Grep 工具 */
  GREP: true,
  /** Glob 工具 */
  GLOB: true,
  /** WebFetch 工具 */
  WEB_FETCH: true,
  /** WebSearch 工具 */
  WEB_SEARCH: true,
  /** 任务工具 */
  TASK: true,
  /** TODO 工具 */
  TODO: true,
  /** 简报工具 */
  BRIEF: true,

  // ───── 办公模块（Office） ─────
  /** 文档模块（OfficeCLI MCP 集成） */
  DOC_MODULE: true,
  /** 文档模板引擎 */
  DOC_TEMPLATE: true,
  /** 邮件模块 */
  MAIL_MODULE: true,
  /** 邮件 IMAP 收件箱 */
  MAIL_IMAP: true,
  /** 日历模块 */
  CALENDAR_MODULE: true,
  /** 计划工具 */
  PLAN: true,
  /** 配置工具 */
  CONFIG: true,
  /** 提问工具 */
  ASK: true,

  // ───── 平台工具 ─────
  /** PowerShell 工具（Windows） */
  POWERSHELL: true,
  /** LSP 工具 */
  LSP: false,
  /** MCP 工具（平台层） */
  MCP: false,
  /** MCP OAuth 认证 */
  MCP_OAUTH: false,
  /** REPL 工具 */
  REPL: false,
  /** Notebook 工具 */
  NOTEBOOK: false,
  /** 浏览器工具 */
  BROWSER: false,
  /**
   * 桌面自动化工具（computer_use，2026-11-21）。
   *
   * 默认 **false**：可截屏、移动鼠标、注入键盘、启动应用 —— 属高风险能力。
   * 用户可在设置页开启（`features.computerUse`），开启后下一轮即可见（无需重启）。
   */
  COMPUTER_USE: false,
  /** 代码分析工具 */
  CODE_ANALYSIS: false,
  /** 监控工具 */
  MONITOR_TOOL: false,

  // ───── 协作/消息工具 ─────
  /**
   * 发送消息工具。
   *
   * 2026-10-20（U-03 收口，用户裁定「开 flag 接线」）：由 `false` 改为 `true`。
   * 依据：loader / 分类别（`notify`）/ 真实现（`TeammateManager.sendMessageToTeammate`）齐备，
   * 只差本默认值；它与 `broadcast`（人类通道）与 `channel`（多通道）职责正交。
   */
  SEND_MESSAGE: true,
  /** 团队创建工具 */
  TEAM_CREATE: false,
  /** 团队删除工具 */
  TEAM_DELETE: false,
  /** 团队成员 */
  TEAMMEM: false,
  /** 休眠工具 */
  SLEEP: false,
  /** Git Worktree */
  WORKTREE: true,
  /** Chronos 定时任务 */
  CHRONOS: true,
  /** Tungsten 工具 */
  TUNGSTEN: true,
  /** 多通道消息系统 */
  FEATURE_CHANNELS: true,
  /** 企业微信通道 */
  FEATURE_CHANNEL_WECOM: true,
  /** 飞书通道 */
  FEATURE_CHANNEL_FEISHU: true,
  /** 钉钉通道 */
  FEATURE_CHANNEL_DINGTALK: true,
  /** Channel-Bridge 协同（跨机器任务委托） */
  FEATURE_CHANNEL_BRIDGE: true,
  /** 微信公众号通道 */
  FEATURE_CHANNEL_WECHAT: true,
  /** QQ Bot 通道 */
  FEATURE_CHANNEL_QQ: true,
  /** Telegram 通道 */
  FEATURE_CHANNEL_TELEGRAM: true,
  /** Discord 通道 */
  FEATURE_CHANNEL_DISCORD: true,
  /**
   * U-05b（2026-10-17）：渠道交互提问“下一条消息即答案”。
   * 默认关闭；开启后仅对声明 `capabilities.interactive` 的渠道生效。
   */
  CHANNEL_QUESTION_ANSWER: false,
  /**
   * G-2（2026-10-18）：**通道级工具面最小权限（PoLP）**（默认关 = 零行为变更）。
   *
   * 开 ⇒ 远程 IM / Webhook 通道的入站请求默认按 `messaging` 任务面裁剪工具
   * （不含 `shell` / `file` 写类，见 `tools/toolCategories.ts` 的 `TASK_TOOL_CATEGORIES.messaging`）；
   * 本地 REPL / 客户端会话无通道来源 ⇒ 不注入，行为不变。
   * 关（默认）⇒ 不注入 `taskType` ⇒ 与现状逐字一致。
   * ⚠️ **例外（2026-10-20）**：`mobile` 属 `channels/toolPolicy.ts` 的
   * `ALWAYS_RESTRICTED_CHANNELS` —— 远程不可信来源，安全约束**不随本开关**开关，
   * 无论取值如何都按 `messaging` 面裁剪（方案 §2.6 硬约束）。
   * `FEATURE_CHANNEL_TOOL_POLICY=true`。
   * 触发条件见 `.trae/specs/default-off-switches-review-gates.md` §2 #14。
   */
  CHANNEL_TOOL_POLICY: false,
  /**
   * T25-07（2026-10-25 用户裁定）：**渠道来源 Taint（不可信输入）**（**默认开**）。
   *
   * 开 ⇒ 由通道（Telegram / 飞书 / 邮件 / Webhook …）入站触发的**本轮**，被标记为
   * `untrustedOrigin`：任何 `sideEffect !== 'none'` 的工具（bash / 写文件 / 子代理 /
   * 网络发送 …，判定复用 `tools/toolEffects.ts`，不按工具名硬编码）一律**拒绝执行**。
   * 未声明效果的工具（MCP / 插件）**按不可信处理**（fail-closed）。
   *
   * 边界：**按会话**打标（`session.metadata.origin = 'channel'`，只升不降）—— 桌面端/REPL/CLI
   * 无通道来源 ⇒ 不标记 ⇒ 零行为变更；同一会话改从桌面继续时**仍受约束**（不可信内容已进入
   * 该会话上下文）。逃生：`FEATURE_CHANNEL_UNTRUSTED_TAINT=false`。
   */
  CHANNEL_UNTRUSTED_TAINT: true,
  /**
   * 入站监视 G3/P4（2026-11-21）：**渠道入站阈值告警**（默认关 = 零行为变更）。
   *
   * 开 ⇒ 随通道运行时启动 `InboundAlertEvaluator`，每分钟评估三条规则
   * （拒绝率突增 / `inflight` 卡死 / 渠道静默），命中时写入收件箱
   * （`category: system`、`priority: urgent`），同 `(规则, 渠道)` 在静默期内只报一次
   * （静默期落盘 `channel_alert_state`，重启不重复轰炸）。
   * 关（默认）⇒ 不启动评估器、零定时器、零通知。
   * 设计见 `.trae/specs/inbound-message-monitoring-gaps.md` §6。
   * `FEATURE_CHANNEL_INBOUND_ALERTS=true`。
   */
  CHANNEL_INBOUND_ALERTS: false,
  /**
   * 出站监视 P3（2026-12-09）：**渠道出站失败率告警**（默认关 = 零行为变更）。
   *
   * 开 ⇒ 随通道运行时启动 `DeliveryAlertEvaluator`，每分钟评估
   * 「同渠道 5 分钟内发送失败 ≥ 20 且占比 ≥ 50%」，命中时写入收件箱
   * （`category: system`、`priority: urgent`）；同 `(规则, 渠道)` 在 30 分钟静默期内只报一次
   * （静默期复用 `channel_alert_state` 落盘，重启不重复轰炸）。
   * 关（默认）⇒ 不启动评估器、零定时器、零通知。
   * `FEATURE_CHANNEL_OUTBOUND_ALERTS=true`。
   */
  CHANNEL_OUTBOUND_ALERTS: false,
  /** 远程触发器工具 */
  REMOTE_TRIGGER: false,
  /** 发送用户文件工具 */
  SEND_USER_FILE: false,
  /** 推送通知工具 */
  PUSH_NOTIFICATION: false,
  /** 订阅 PR 工具 */
  SUBSCRIBE_PR: false,
  /** Snip 工具 */
  SNIP: false,

  // ───── 状态管理 ─────
  // 2026-11-16：`REACTIVE_COMPACT` / `CONTEXT_COLLAPSE` / `HISTORY_SNIP` 三个**零消费方死开关**已删除
  // （按 `code-deletion.md` CD01–CD06 核查：全仓无 `feature()` 读取点、无 env/变体/配置/客户端引用；
  // 压缩实现 `ReactiveCompact` / `ContextCollapseStrategy` 等不受影响，它们由各自触发面驱动）。
  /** 后台会话支持 */
  BG_SESSIONS: false,
  /** 溢出测试工具 */
  OVERFLOW_TEST_TOOL: false,

  // ───── 安全 ─────
  /**
   * **legacy 别名：全仓无读取点**（2026-10-23 如实订正，台账 Q-23）。
   *
   * 权限校验常态执行（`PermissionManager` / `PermissionChecker`），**没有**"关掉全部
   * 校验"的受支持模式 ⇒ 本项不参与任何判定，仅保留以兼容既有 `FEATURE_PERMISSION_CHECKS`
   * 配置写法（与 `SANDBOX` 同类，见 `project_rules.md §1.4`）。
   */
  PERMISSION_CHECKS: true,
  /** 安全扫描 */
  SECURITY_SCAN: true,
  /** 安全审计 */
  SECURITY_AUDIT: true,
  /**
   * 13-P2-1（2026-10-05）：**输出侧内容护栏**总开关（默认关）。
   *
   * 开启后 `chat/finalOutputGuard` 在终稿 mermaid 校验前/后跑统一护栏管线
   * （PII 脱敏 / 敏感拦截 / 注入回显，见 `chat/outputGuards/`）。
   * 默认关：脱敏会改写既有回复中的邮箱/卡号等，属可见行为变更 ⇒ 显式开启：
   * `FEATURE_OUTPUT_GUARD=true`。
   */
  OUTPUT_GUARD: false,
  /**
   * 13-P2-1：护栏命中敏感内容时**阻断**而非打码（默认关 ⇒ 打码）。
   * 仅在 `OUTPUT_GUARD=true` 时生效：`FEATURE_OUTPUT_GUARD_BLOCK=true`。
   */
  OUTPUT_GUARD_BLOCK: false,
  /**
   * P26-2 **P4**（2026-10-07）：护栏改写审计**是否连原文一起落盘**（默认关）。
   *
   * 关（默认）⇒ `validation/output_guard_applied` 只记**元数据**（动作 / 护栏名 / 原文长度 /
   * 原文 SHA-256）—— 可审计"发生过改写"且**不把刚打码的内容再写回磁盘**；
   * 开 ⇒ 额外附 `originalText`（护栏**前**原文），可完全重建"模型原本说了什么"
   * （FP 排查用）。⚠️ 开启即接受**未打码内容落入本地事件日志**：
   * `FEATURE_OUTPUT_GUARD_KEEP_ORIGINAL=true`。
   */
  OUTPUT_GUARD_KEEP_ORIGINAL: false,
  /**
   * A5（2026-10-05）：**跨会话资源治理**开关（默认关）。
   *
   * 开启后 `streamMessageFlow` / `ChatOrchestrator.sendMessage` 的准入点会经
   * `resourceGovernor` 登记在飞会话并提供只读视图 + 并发达上限**告警**（不拦截）。
   * 默认关：整链零行为变更（`admit` 不登记、`snapshot()` 为空）。
   * `FEATURE_RESOURCE_GOVERNOR=true`。
   */
  RESOURCE_GOVERNOR: false,

  // ───── Bash 安全姿态（A2/A4/A5，2026-10-09）─────
  // A2 = **安全基线**（默认开）；A4/A5 = 灰度（默认关，待启用条件满足）
  /**
   * A2：已批准命令**安全复检**（2026-10-09 起默认开 = 安全基线）。
   *
   * 开 ⇒ 批准只免"审批交互"（ask 不再重复弹卡），危险命令/AST/沙箱/白名单等硬拦截仍须过。
   *
   * **2026-11-06（P0-3）起为 legacy 别名（全仓无读取点）**：硬拦截层自 S1-2 恒执行；
   * 「批准免交互」由 `BashTool` 按 `isApproved` 决定（旧式把默认值 true 读成"再弹一次 ask"
   * ⇒ 批准后立刻重弹同一张卡）。保留本项仅为兼容既有配置写法与文档断言。
   */
  BASH_APPROVED_REVALIDATE: true,
  /**
   * A4：高能力解释器命令**人工确认**（默认关）。
   *
   * 开 ⇒ 未批准的 node/bun/npm/npx/python/pwsh 等解释器命令不得仅凭"白名单内"放行，
   * 转人工确认；关（默认）⇒ 行为不变。`FEATURE_BASH_INTERPRETER_GUARD=true`。
   */
  BASH_INTERPRETER_GUARD: false,
  /**
   * A5：批准**严格模式**（2026-10-31 翻为**安全基线**，默认开）。
   *
   * 开（默认）⇒ 禁用"命令名级放行"（仅保留精确 hash 命中），消除同名不同参漂移放行；
   * 关 ⇒ 保留既有命令名级放行（灰度回退旧行为）。`FEATURE_BASH_APPROVAL_STRICT=false`。
   *
   * 翻转依据：① B3（`4375f57de`）已把命令名级放行收窄为**结构化签名**（基命令 + 子命令 +
   * 高危选项 + 目标路径）；② 真实日志中「命令名级放行命中」样本为 **0**
   * （`.trae/specs/default-off-switches-review-gates.md §2.2`）⇒ 翻转的实用摩擦 ≈ 0。
   */
  BASH_APPROVAL_STRICT: true,
  /**
   * B1（2026-10-30，issue #35）：**会话工作区多根 + 越界可恢复**（默认关 = 零行为变更）。
   *
   * 开 ⇒ 会话严格边界（`metadata.workspaceStrict`）按 `metadata.workspaceRoots`
   * **任一根**判定；根外路径不再直接死拒，而是提交一次「允许本会话访问 `<目标>`」的
   * 审批卡（批准后写回 `workspaceRoots` 并自动续跑），失败分类记为 `workspace_escape`
   * （可恢复，不计入 `environment_blocked` 熔断预算）。
   * 关（默认）⇒ 与改造前逐字一致：单根 + 越界即拒 + `permission_denied`。
   * 运维/灰度覆盖：`FEATURE_WORKSPACE_MULTI_ROOT=true`。
   */
  WORKSPACE_MULTI_ROOT: false,
  /**
   * PR-3（2026-10-23）：**会话级自动执行（仅只读 + 本地写）**。
   *
   * 开 ⇒ 会话元数据 `approvalMode='auto-local'` 时，**风险默认档**里的 READ 之外，
   * 「WRITE_LOCAL 且全部路径入参都在会话工作区内」也自动放行（审计 `approval:auto`）；
   * SHELL / EXTERNAL / UNDECLARED / 工作区外写仍走人工审批。
   *
   * P2-B（2026-11-17）：**默认改为开** —— 长程任务的主要打断源是"工作区内正常写也要问"。
   * 灰度由会话来源收敛：仅**本地桌面会话**缺省 `auto-local`（`sessionAccessors`），
   * 渠道 / 无人值守会话保持 `ask`；如需整体回退，设 `FEATURE_SESSION_AUTO_LOCAL=false`。
   */
  SESSION_AUTO_LOCAL: true,

  // ───── Execution 生命周期（PR2，2026-10-09；默认关 = 零行为变更的灰度开关）─────
  /**
   * PR2：**两段式取消**（默认关）。
   *
   * 开 ⇒ 渠道空转超时走两段：`CANCEL_REQUESTED` → `abort()`（端到端信号）→ grace（5s）确认
   * 底层停止 → `CANCELLED`；**grace 内未确认 ⇒ 保留 lease**（不释放 session 所有权，后续消息
   * 排队 `QUEUED`，不启动下一次）。关（默认）⇒ 保留既有"超时即释放、best-effort 关闭"行为。
   * `FEATURE_EXECUTION_TWO_PHASE_CANCEL=true`。
   */
  EXECUTION_TWO_PHASE_CANCEL: false,

  /**
   * S2-b-1（2026-11-30，INV-EC-C3）：**审批改为「调用级挂起」**（默认关 = 零行为变更）。
   *
   * 开 ⇒ 审批收尾时把"暂停时的模型可见输入"存入进程内快照表
   * （`SessionSuspensionRegistry`）；批准后的续跑优先复用该快照，不再从
   * `session.messages` 全量重建 `apiMessages`。
   * 关（默认）⇒ 不保存快照、续跑走既有重建路径（逐字不变）。
   * 回退：`FEATURE_APPROVAL_CALL_SUSPEND=false`。
   */
  APPROVAL_CALL_SUSPEND: false,
  /**
   * 阶段 4（2026-10-12）：**四原语只读投影广播**（默认关 = 零行为变更）。
   *
   * 开 ⇒ 执行域在**唯一 choke point**（`ExecutionManager.emitStatus`）把原生状态映射为四原语
   * （`PREPARED`/`RUNNING`/`SUSPENDED`/`SETTLED`）并经既有 `globalEventBus` 广播
   * （事件名 `SystemEvents.STATE_PROJECTED`；**只带原语**、不带原生细粒度状态）。
   * 关（默认）⇒ **不发布任何广播**（零行为变更；仅有常数级映射查表开销）。
   * ⚠️ 当前**无生产消费者**（出站订阅面 = 通道治理 §3 阶段 2.3，已暂缓）⇒ 属**预留接线**（UW）。
   * `FEATURE_STATE_PROJECTION_BROADCAST=true`。
   */
  STATE_PROJECTION_BROADCAST: false,

  // ───── effects 队列迁移（P38-b，2026-11-02；默认关 = 零行为变更的灰度开关）─────
  /**
   * P38-b-2：**`reply` 域迁移影子双跑**（默认关）。
   *
   * 关（默认）⇒ 真实回传链路**逐字不变**，只在回传结束后**影子入队**
   * （`effect_queue` 只写不派发），用于对照「队列是否与真实投递一一对应」；
   * 差异只记 `effects:reply:shadow-diff`，影子写失败仅 warn（不影响真实回传）。
   * 开 ⇒ 影子写停止（b-3 切换真实链路为「入队 → 领取 → 回传」后由队列自身入队）。
   * ⚠️ b-3 落地前开启**不会**改变投递行为，只会失去对照数据。
   * `FEATURE_EFFECT_REPLY_MIGRATION=true`。
   */
  EFFECT_REPLY_MIGRATION: false,

  // ───── 安全姿态（P0-3，2026-10-10；默认关 = 零行为变更的灰度开关）─────
  /**
   * P0-3：**code_run 深扫未完成即拒绝**（默认关）。
   *
   * 开 ⇒ SWC 原生 CallExpression 深扫**未执行/失败**（`scanStatus='skipped'|'failed'`）时，
   * code_run **不落入 ALLOW**，按 fail-closed **拒绝**（`security-rejected`）。
   * 关（默认）⇒ 保留既有"深扫不可用 ⇒ 跳过"行为（但结果**如实带出 `scanStatus`**，可观测）。
   * 背景：深扫不可用时旧行为等价于把 `INDETERMINATE` 折叠为 `ALLOW`（fail-open 盲区）。
   * `FEATURE_CODE_RUN_DEEP_SCAN_STRICT=true`。
   */
  CODE_RUN_DEEP_SCAN_STRICT: false,

  // ───── 客户端流式接入 Execution（P0-2，2026-10-10；默认关 = 零行为变更的灰度开关）─────
  /**
   * P0-2：**客户端 `/v1/chat/stream` 接入 Execution 生命周期**（默认关）。
   *
   * 开 ⇒ SSE 入口 `acquire(sessionId)` 注入 `executionId`，与渠道路径**同一记账链路**
   * （`ChatManager` 工具执行前 `await beginToolCall()` ⇒ **写前记账 + fail-closed**，
   * 落盘失败即拒绝该工具），并按终态 `complete`/`fail` 结算。
   * 关（默认）⇒ 不 acquire、不注入、不记账、不拒绝（与既有行为完全一致）。
   * `FEATURE_CLIENT_STREAM_EXECUTION=true`。
   */
  CLIENT_STREAM_EXECUTION: false,
  /**
   * P36-b（2026-11-02；2026-11-05 **默认翻为开**）：**消息归属判定**。
   * 开 ⇒ 人工消息进入前读会话持有者（`ticket_assignments` 最新 running 派工）：
   * 空闲 ⇒ `accept`；被自主/人工持有 ⇒ `queue`（不顶替执行器）。判定落
   * `execution/ownership_decision`，并把 `work_item_id` 带到执行记录。
   * 关 ⇒ 不读派工表、不发事件（旧行为）。逃生：`FEATURE_MESSAGE_OWNERSHIP=false`。
   * 翻转依据：自主执行默认关 ⇒ 无持有者、判定恒 `accept`；渠道路径照常走审计。
   */
  MESSAGE_OWNERSHIP: true,

  // ───── 暴露面鉴权（2026-10-24；默认开 = 安全基线）─────
  /**
   * §6-#11：**非回环暴露面必须带登录态**（默认开 = 安全基线）。
   *
   * 生效条件（三者同时满足才拦截）：`LIRI_HTTP_HOST` 是**非回环**地址（如 Docker 的
   * `0.0.0.0`）或构建变体为 `headless`；路径不在豁免清单（`/v1/health*`、`/v1/a2a*`）；
   * 且请求**没有**有效 `Bearer` 登录会话。
   *
   * 为什么默认开：共享密钥（`LIRI_API_SECRET`）为空时 `verifyRequestAuth` 对**任何**请求
   * 都通过，身份回落 `LOCAL_PRINCIPAL` ⇒ 远端调用方直接拿到**本机特权身份**（真实越权面）。
   * 桌面/CLI（回环绑定）**不受影响**。
   * 灰度回退：`FEATURE_REQUIRE_BEARER=false`。
   */
  REQUIRE_BEARER: true,

  // ───── 长程目标：重启后续接（D2+，2026-11-14；2026-11-16 起默认开）─────
  /**
   * D2+：**重启后为未达终态目标登记一次续跑**（**2026-11-16 起默认开**）。
   *
   * 开 ⇒ 启动期扫描"最近 24h 内推进过"的 `active`/`blocked` 目标（最多 5 个，按最近更新
   * 倒序），各登记一次 `goal-startup:<goalId>:<updatedAt>` 唤醒；到点由既有 selfWake
   * 执行器注入 `continue_goal` 指令并续跑会话。**翻转依据**：用户裁定 2026-11-16（21 模式 #11 Goal）；
   * 实测本机 4052 个目标中 24h 内 active/blocked **0 个** ⇒ 启动开销有界（另有 24h 窗口 + 单次 5 个）。
   * 回退 `FEATURE_GOAL_STARTUP_RESUME=false` ⇒ 不扫描、不登记。
   */
  GOAL_STARTUP_RESUME: true,

  // ───── 持久 DAG：计划重启续跑（D3，2026-11-14；2026-11-16 起默认开）─────
  /**
   * D3：**重启后为被中断的计划登记一次续跑**（2026-11-16 起默认开）。
   *
   * 开 ⇒ 启动期扫描"running 且心跳过期（>10min）但仍在 24h 内推进过"的计划（最多 5 个，
   * 按心跳倒序），各登记一次 `plan-startup:<planId>:<heartbeatMs>` 唤醒；到点由既有
   * selfWake 执行器注入"计划续接"指令（剩余步骤 + 依赖）并续跑会话，同时把崩溃残留的
   * `running` 步骤复位为 `pending`。**翻转依据**：用户裁定 2026-11-16（21 模式 #6 Planning）；
   * 实测本机 931 份计划中当下可续跑 0 份 ⇒ 启动开销有界（另有 24h 窗口 + 10min 过期 + 单次 5 个）。
   * 回退 `FEATURE_PLAN_STARTUP_RESUME=false` ⇒ 不扫描、不登记、不解析。
   */
  PLAN_STARTUP_RESUME: true,

  /**
   * D3 三期（2026-11-14；**2026-11-16 起默认开**）：计划续跑走**系统级**。
   *
   * 开 ⇒ 启动期唤醒命中时调用 `PdcaLaunchCoordinator.resumePlan`，由 `PlanDrivenLoop`
   * 采纳既有计划继续执行（不新建计划、不重做已完成步骤、失败/取消步骤不重跑）；
   * 回退 `FEATURE_PLAN_SYSTEM_RESUME=false` ⇒ 保持一期"消息注入"式续跑（模型自行继续）。
   */
  PLAN_SYSTEM_RESUME: true,

  // ───── 性能与监控 ─────
  /** 内存监控 */
  MEMORY_MONITORING: true,
  /** 性能追踪 */
  PERFORMANCE_TRACKING: true,

  // ───── 开发调试 ─────
  /** 调试模式 */
  DEBUG_MODE: false,
  /** 开发者功能 */
  DEV_FEATURES: false,
  /** 测试模式 */
  TEST_MODE: false,
  /** 终端面板 */
  TERMINAL_PANEL: false,
  /** 简单模式 */
  SIMPLE_MODE: false,
  /** 用户类型 */
  USER_TYPE_ANT: false,

  // ───── 分类器 ─────
  /** 会话分类器 */
  TRANSCRIPT_CLASSIFIER: false,
  /** Bash命令分类器 */
  BASH_CLASSIFIER: false,

  // ───── UDS ─────
  /** UDS 收件箱 */
  UDS_INBOX: false,

  // ───── Code Mode（模型生成编排代码沙箱执行，默认关闭）─────
  /** code_run 工具总开关（默认关闭，显式开启才暴露；CM-1 三轮评审 P0-2） */
  CODE_MODE: false,
  /**
   * PTC（Programmatic Tool Calling）子开关（默认关闭）。
   *
   * 开 ⇒ `code_run` 启用 `tools.*` 绑定、`inspect` 输出捕获、本轮可见工具面 pin 与
   * PTC 配额（需 `CODE_MODE=true` 才暴露工具本身）；关 ⇒ 行为与旧 `code_run` 逐字一致。
   * 运维覆盖：`FEATURE_CODE_MODE_PTC=true`。
   */
  CODE_MODE_PTC: false,
  /**
   * PTC Python 入口（默认关闭，实验性）。
   *
   * 开 + `CODE_MODE` + `CODE_MODE_PTC` ⇒ `code_run({ language: 'python' })` 允许；
   * 需本机存在 Python 3（或 `LIRI_PYTHON_RUNTIME`），复用同一子调用执行端口与平台沙箱。
   * 关 ⇒ 保持仅 TypeScript。
   */
  CODE_MODE_PTC_PYTHON: false,
  /**
   * PTC 子调用审批等待（默认关闭，实验性）。
   *
   * 开 ⇒ 子调用命中 ask 时提交常规 Inbox 审批卡并在本回合内轮询放行缓存
   * （批准则继续执行、拒绝/超时则返回结构化失败；卡片标记 `ptcSubcall`，
   * 不触发会话续跑/状态收口，避免与运行中的 `code_run` 冲突）。
   * 关 ⇒ 保持 P0 语义（`APPROVAL_REQUIRED`，引导改用原生工具）。
   */
  CODE_MODE_PTC_APPROVAL_WAIT: false,

  // ───── 研究模式（Teamwork P0-3 竞争编排，默认关闭）─────
  /** 候选生成 + 对抗批评（VerifierAgent）收敛总开关——研究型意图/显式研究模式下启用 */
  COMPETITIVE_STRATEGY: false,

  // ───── 编排模式：自校验（2026-10-07，`pattern-wiring-closure.md` §4「P1」）─────
  /**
   * `self_verify` 模式总开关（**2026-11-16 起默认开启**）。
   *
   * 开启后：`complex + 自校验意图` 命中该模式 ⇒ 配方落到既有 VerifierAgent（`failClosed:true` + `maxCycles:2`），
   * 判定更严、可能多一轮重试；其余回合零变化。**翻转 = 用户裁定 2026-11-16 的显式豁免**（§2 #11 三判据未达标：
   * ①0/20 会话，②③需先开才能采）。**回退**：`FEATURE_SELF_VERIFY_PATTERN=false` 或设置页关闭（§2.4.3）。
   */
  SELF_VERIFY_PATTERN: true,
  /**
   * E-1（2026-10-18）：**swarm verifier 判不过时回灌 worker 重试一轮**（**2026-11-16 起默认开**）。
   *
   * 开 ⇒ `AgentSwarm` 仅在 verifier 给出**明确** `pass:false`（含 feedback）时，把 feedback 回灌
   * 原 worker 重试 **1 次**并重新门禁（独立 token 上限 20k，超限即跳过；verifier 自身故障 /
   * 输出不可解析 / worker 超时 / 批次取消 均不回灌）。
   * **翻转依据**：用户裁定 2026-11-16（21 模式 #7 Multi-Agent）；真机无 verifier 判不过样本
   * ⇒ 记为裁定翻转；增量 token 受 20k 独立上限约束。
   * 回退 `FEATURE_SWARM_VERIFY_RETRY=false` ⇒ 判不过即 `verify:'failed'`，不重试（§2 #15 / §2.4.6）。
   */
  SWARM_VERIFY_RETRY: true,

  // ───── 图像工具（Image Tools） ─────
  /** 多后端图像生成 Provider 模式 */
  IMAGE_GENERATE_MULTI_PROVIDER: true,
  /** L2 本地模型图片分析（OCR/YOLO/CLIP via Python） */
  IMAGE_ANALYSIS_LOCAL: true,
  /** 图像工具扩展编辑操作 */
  IMAGE_TOOL_EXTENDED: true,
  /** CanvasTool V2（Sharp 渲染） */
  CANVAS_TOOL_V2: true,

  // ───── 文件转换器（File Converter） ─────
  /** 文件转换总开关 */
  FILE_CONVERTER: true,
  /** DOCX 转换 */
  FILE_CONVERTER_DOCX: true,
  /** XLSX 转换 */
  FILE_CONVERTER_XLSX: true,
  /** PPTX 转换 */
  FILE_CONVERTER_PPTX: true,
  /** PDF 转换 */
  FILE_CONVERTER_PDF: true,
  /** 图片转换 */
  FILE_CONVERTER_IMAGE: true,
  /** 音频转换 */
  FILE_CONVERTER_AUDIO: true,
  /** EPUB 转换 */
  FILE_CONVERTER_EPUB: true,
  /** ZIP 递归转换 */
  FILE_CONVERTER_ZIP: true,

  // ───── AI-VFS（D7，2026-10-11；默认关 = **默认最小工具面**）─────
  /**
   * D7（2026-10-11 用户裁定「①+④ 组合」）：AI-VFS **文件类**系统调用工具
   * （`read_vfs`/`list_vfs`/`write_vfs`）**默认不注册**（避免与 `file_read`/`file_write`/`glob`
   * 形成"事实源双轨"；G21）。
   *
   * 开 ⇒ 三个文件类 VFS 工具随 `VFS_ENABLED=true` 显式启用；`stat_vfs` **始终可见**（元数据探测，
   * 不与文件工具重叠）。互斥/排他断言见 `tools/toolCategories` 双轨对 + `tests/tools/toolNameLists`。
   */
  VFS_ENABLED: false,

  // ───── 版本分层（Pro 版能力，默认关闭）─────
  // 占位默认 false；可用 FEATURE_PRO_* 环境变量开启。
  // license 体系恢复后，默认值由 tier 决定（见版本划分方案）。
  /** Pro：视频生成 */
  PRO_VIDEO_GENERATION: false,
  /** Pro：办公套件（文档/邮件/日历） */
  PRO_OFFICE_SUITE: false,
  /** Pro：PDCA 完整流程 */
  PRO_PDCA_FULL: false,
  /** Pro：安全五件套（信任工作区/自定义规则/智能路由） */
  PRO_SECURITY_SUITE: false,
  /** Pro：Swarm 编排 */
  PRO_SWARM: false,

  // ───── 长任务预算挂起续跑（债二，2026-10-12；**同日用户裁定启用：默认开**）─────
  /**
   * **每日预算耗尽 ⇒ 长任务挂起 / 放行后续跑**总开关（**默认开**）。
   *
   * 开 ⇒ 撞限时两条链各自落"挂起标记"检查点并登记到 `BudgetSuspendCoordinator`，
   * 用户放行（boost/unlock-today/waive-once）后按挂起时间序、上限内续跑。
   * 关 ⇒ 撞限行为与启用前**完全一致**（零行为变更）：`FEATURE_BUDGET_SUSPEND_RESUME=false`。
   *
   * **启用依据（2026-10-12 用户裁定「补齐查询面可见性与 taor 链 E2E 后再启用开关」）**：
   * 两链「撞限 → 放行 → **真续跑**」均已真实端到端实证（流式链 v1.4 · taor 链 v1.6），
   * 且收尾缺陷（B3-1 续跑短路 / B3-2 递减连续性 / B3-3 启动期装配 / 幽灵挂起 /
   * E2E-1 会话锁泄漏）已全部根因修复。详见 `.trae/specs/long-task-suspend-resume.md` v1.7
   * 与证据 `.trae/architecture/fix-evidence-registry.json` → `BUDGET-SUSPEND-RESUME`。
   */
  BUDGET_SUSPEND_RESUME: true,

  // ───── 长程 guard 挂起 + 独立继续入口（T3-12，2026-10-13 用户裁定；**默认关**）─────
  /**
   * **guard 挂起（熵门禁 / 轮上限）接通 + 独立「长程继续」入口**总开关（**默认关**）。
   *
   * 开 ⇒ ①熵门禁（`evaluateSchemaEntropyGate` 命中 warn）/ 轮上限（TAOR `max_turns`）在
   * 既有轮间安全点各落 `guard_suspend` 检查点并登记 `BudgetSuspendCoordinator`（`kind='guard'`，
   * reason = `schema_entropy` / `turn_limit`）；②新增独立端点 `POST /v1/sessions/:id/continue`
   * 可对 **guard** 挂起触发续跑（**不复用** relief 放行通道）。
   * 关（默认）⇒ 零行为变更：熵门禁**仍只 WARN**（`TOOLGOV-TG5` 的「绝不阻断」成立）、轮上限仍 aborts、
   * 继续端点 404。`FEATURE_GUARD_SUSPEND=true`。
   *
   * ⚠️ 与 `BUDGET_SUSPEND_RESUME`（日预算挂起，默认开）**正交**：`kind='budget'` 的挂起仍只由
   * relief（boost/waive-once/unlock-today）唤醒；`onReliefApplied` **绝不**唤醒 `kind='guard'`。
   */
  GUARD_SUSPEND: false,

  // ───── PREPARED 快照重放（T1-13 / `✅-4`，R-A；**默认开 ⇒ 严格可复现**）─────
  /**
   * 重放**强制套用**落盘快照（**默认开**；2026-10-21 用户裁定「开启严格重放」）。
   *
   * 开（默认）⇒ 续跑（`ChatManager._resumeSuspendedStream` 的「重发一轮」分支）在**重算工具面之前**
   * 读取该会话最近一条 `execution/prepared` 快照，并以 `visibleTools` **覆盖**实时计算结果
   * ⇒ 运行期改动 profile / 工具注册表**不影响**历史执行的重放工具面（可复现性硬约束）。
   * 无快照 ⇒ 回落当前计算（**不臆造、不硬失败**）；读取失败只留痕（CS03）。
   * 关 ⇒ 完全等价改造前（不读快照、不覆盖）。逃生开关：`FEATURE_PREPARED_SNAPSHOT_REPLAY=false`。
   *
   * ⚠️ 只覆盖**会重算工具面**的续跑分支 —— 检查点重放（`resumeStream` 逐条重放剩余工具调用）
   * **不重选**工具 ⇒ 无需强制（见 `.trae/specs/execution-prepared-snapshot-persistence.md` §11 R-A）。
   * ⚠️ 本键为**功能开关**（不在 17 项 `SAFETY_SWITCHES` 内），不受 `lint:doc-code` 安全开关断言约束。
   */
  PREPARED_SNAPSHOT_REPLAY: true,

  // ───── 语义护栏「便宜版」（2026-10-21；规则化意图-动作偏离检查）─────
  /**
   * 意图-动作偏离检查（**默认开**）。
   *
   * 开 ⇒ 当「最近一条用户消息」明确是只读意图（查看/分析/总结…）且不含变更词，
   * 而本次工具会**变更状态**（写文件类 / shell 含 rm·mv·git commit·重定向）时，
   * 把本该放行的决策**升级为 `ask`**（不直接拒绝，用户仍可批准）。
   *
   * 关 ⇒ 完全等价改造前（零行为变更）。逃生开关：`FEATURE_INTENT_ACTION_DEVIATION_GUARD=false`。
   * 口径见 `utils/toolContract/intentActionDeviation.ts`（宁漏勿误：混合意图、只读 shell 命令、短文本都不判）。
   */
  INTENT_ACTION_DEVIATION_GUARD: true,

  // ───── 压缩升级：预算低水位 × 工具 Schema 熵（2026-10-21；**默认关**）─────
  /**
   * 压缩升级（**默认关**，与 G-05 取证一致）。
   *
   * 开 ⇒ 当「剩余金额 ≤ 20%」**且**「最近一轮工具 Schema 熵 > 30%」时，
   * 把本该被跳过的压缩决策**升级为 trigger**（走既有 Tier 2 → Tier 3 管线）。
   * 两个信号任一缺失/非有限 ⇒ 不升级（不臆造）。
   *
   * **为什么默认关**：`G-05`（2026-10-19）取证结论是"低水位成功样本不足 ⇒ 不启用真实触发"；
   * 本开关把能力就位、由部署方在样本充分后自行开启。逃生/开关：`FEATURE_CONTEXT_COMPACTION_ESCALATION`。
   */
  CONTEXT_COMPACTION_ESCALATION: false,

  /**
   * 轮次级 **USD 前置判定**（**默认开**；外部建议 ②，2026-10-20 用户裁定「开启」）。
   *
   * 背景：金额轨按 **已结算** 判定（2026-10-15 用户裁定「金额轨无本轮预估」）⇒ 一个
   * 超大附件 / 超长上下文轮次可以先放行、到**下一轮**才被拦（单轮可穿透上限）。
   * 开 ⇒ 发模型前用当前模型价 + 本轮估算（含附件字节折算的 token）算一次金额，
   * `已结算 + 本轮估算 > 有效上限` 即**短路拒发**（错误码沿用 `DAILY_BUDGET_EXCEEDED`）。
   *
   * ⚠️ 本键为默认开即**覆盖**上述 2026-10-15 口径（按"本轮预估"参与判定）——
   * 2026-10-20 用户明确裁定开启。
   * 灰度回退：`FEATURE_USD_TURN_PREFLIGHT=false`（`feature()` 的 env 覆盖约定）。
   */
  USD_TURN_PREFLIGHT: true,

  // ───── 工具侧车隔离（Tool Sidecar Isolation，S1；**默认关 ⇒ 零行为变更**）─────
  /**
   * P1：常驻 LSP 侧车**双跑开关**（默认关）。
   *
   * 关（默认）⇒ 侧车进程**根本不启动**，`lsp` 工具走**内置 loader**（与现状逐字等价，零行为变更）；
   * 开 ⇒ 工具装载改选**侧车 loader** 并按 `utils/sidecarIpc.ts` 契约拉起常驻侧车（骨架见
   * `tools/sidecar/**`；工具面接线在 S2/T2.2）。运维/灰度覆盖：`FEATURE_TOOL_SIDECAR_LSP=true`。
   *
   * 依据：`.trae/specs/tool-sidecar-isolation.md` §3-D4；三级解析 env > 变体层 > 静态默认。
   * **如实**：本键**不在** 17 项 `SAFETY_SWITCHES`（`tests/config/featureFlagContract.test.ts`）内，
   * 属功能灰度开关，不受该契约测试约束。
   */
  TOOL_SIDECAR_LSP: false,
  /**
   * P2：媒体侧车（`sharp` 原生面 + Python `vision_worker`）**双跑开关**（默认关）。
   *
   * 关（默认）⇒ 零行为变更（媒体工具仍走既有实现）；开 ⇒ 受管媒体侧车（S5/T5.*）。
   * 运维/灰度覆盖：`FEATURE_TOOL_SIDECAR_MEDIA=true`。依据：同 spec §3-D4。
   */
  TOOL_SIDECAR_MEDIA: false,
  /**
   * P3：**侧车作业挂起**（长耗时侧车工具**不得同步阻塞**）开关（默认关）。
   *
   * 开 ⇒ 媒体侧车 L2 分析走**作业模式**（`job.submit` → 挂起 → `job.completed` → 续跑）：
   * 工具调用期间向内核登记 `kind='tool-job'` 挂起并投影 `SUSPENDED`（**不推进轮次**、**保留连接**），
   * 完成通知到达后释放挂起、投影 `RUNNING` 并把结果交回调用方（续跑）。
   * 关（默认）⇒ **零行为变更**（L2 仍走既有同步路径 / `WorkerGuard`）。有效前提：`TOOL_SIDECAR_MEDIA` 亦开。
   * 运维/灰度覆盖：`FEATURE_TOOL_JOB_SUSPEND=true`。
   *
   * 依据：`.trae/specs/sidecar-async-suspend.md` §4 裁定（Q2 新增 `kind='tool-job'`、Q3 不推进轮次 + 保留连接）。
   */
  TOOL_JOB_SUSPEND: false,

  // ───── USD 金额闸门（债四 S3 / USD-4，2026-10-13；**2026-10-15 启用：默认开**）─────
  /**
   * **金额口径（USD）闸门**（**默认开**）。
   *
   * 开 **且** 用户已保存 `limitUsd` ⇒ 日预算闸门（单一收口 `checkDailyBudget`）在 Token 轨之外
   * **并行**判定金额轨并**双轨从严**（任一先踩线即拒，见治理方案 §6.4）：
   * `usedUsd >= limitUsd` ⇒ 拒发（`AppError('DAILY_BUDGET_EXCEEDED')`，与 R16 同一路径与同一码）。
   * **未配置 `limitUsd`** ⇒ **金额轨完全不参与判定** ⇒ 行为与 Token 单轨**逐字一致**
   * （⇒ 本开关置 true 不会单独改变任何行为，必须同时配额度才生效）。
   * 运维/灰度覆盖：`FEATURE_USD_BUDGET_GATE=false` 可临时关闭。
   *
   * ⚠️ **不新增账本**：金额轨只**读**既有 S5/S8 的 `usedUsd` / `limitUsd`（闸门内不做预留/结算）；
   * ⚠️ **拦截 ≠ 挂起**：拒发是硬拦截；给用户放行机会**复用**既有 `BudgetSuspendCoordinator`
   *    （`kind='budget'`）+ 放行三件套（boost / waive-once / unlock-today），**不得**把四原语
   *    `SUSPENDED` 当作拦截信号（四原语严格只读、不承载裁决）。
   * ⚠️ 本键为**功能灰度开关**（不在 17 项 `SAFETY_SWITCHES` 内），不受 `lint:doc-code` 安全开关断言约束。
   *
   * 启用前置（2026-10-15 同日修复，缺一不可）：
   *  ① USD 台账同源化 —— 原 CLI 对话路径漏传 `model` 致金额记账**静默跳过 71%**
   *     （`usedUsd` 偏低会让限额远晚触发）；② `applyRelief` 补留痕（放行可追溯）。
   */
  USD_BUDGET_GATE: true,

  // ───── Cloud Account / Sync（Phase 2；默认关闭）─────
  /**
   * 云账号入口（Phase 2，默认 `false`）。
   *
   * 开 ⇒ Liri 客户端可显示并启用云账号登录、租户切换与云端入口；
   * 关（默认）⇒ 本地离线功能完全不受影响，不显示强制登录入口（LF01/LF02）。
   * 运维/灰度覆盖：`FEATURE_CLOUD_ACCOUNT=true`。
   */
  CLOUD_ACCOUNT: false,
  /**
   * 云同步入口（Phase 2/3，默认 `false`）。
   *
   * 开 ⇒ 允许显式上传/同步入口（仍须遵守 LF07 默认不上传、可撤回与预览脱敏）；
   * 关（默认）⇒ 不暴露任何云同步入口，本地数据不离开本机。
   * 运维/灰度覆盖：`FEATURE_CLOUD_SYNC=true`（须同时开启 `CLOUD_ACCOUNT`）。
   */
  CLOUD_SYNC: false,
} as const;

export type FeatureFlag = keyof typeof FEATURE_FLAGS;

/**
 * 解析功能开关（**三级优先**，D1 接线，2026-10-11；P3 改为注入）：
 *
 * 1. **env 覆盖**（最高）：`FEATURE_<name>=true|false` —— 运维/灰度显式控制；
 * 2. **构建变体层**：宿主注入的 `variantFlags[name]`（由 `scripts/build-variant.ts` **构建期**生成、
 *    `app/src/bootstrap/initVariantFlags.ts` 在入口最早期推送；仅含该变体显式声明的键）——
 *    未声明的键**回落**下一层；
 * 3. **静态默认**：`FEATURE_FLAGS[name]`（仅作变体未覆盖时的兜底）。
 *
 * ⚠️ 变体层是**构建期**产物：`LIRI_BUILD_VARIANT` 的**运行期**覆盖只影响 `getBuildVariant()`
 * （分版标识），**不**重新生成 flags。二者语义不同，勿混用。
 *
 * **时序守卫（G4）**：非测试环境下，若宿主尚未注入变体层就求值 ⇒ 抛
 * `CORE_VARIANT_FLAGS_NOT_INITIALIZED`。因为此时静默回落静态默认会让「变体裁剪」无声失真
 * （变体默认层污染）。测试环境（`NODE_ENV=test`）豁免：单测不应被迫装配变体层。
 */
export function feature(name: FeatureFlag): boolean {
  const envValue = process.env[`FEATURE_${name}`];
  if (envValue !== undefined) {
    return envValue === 'true';
  }
  if (variantFlags === null && process.env['NODE_ENV'] !== 'test') {
    throw new AppError(
      `变体矩阵标志位尚未注入即对 ${name} 求值（必须在入口最早期注入变体层）`,
      ErrorCategory.EXECUTION,
      ErrorSeverity.HIGH,
      'CORE_VARIANT_FLAGS_NOT_INITIALIZED',
      { name }
    );
  }
  // 变体层：仅当宿主显式声明了该键时才接管（`undefined` ⇒ 回落静态默认）
  const variantValue = variantFlags?.[name];
  if (variantValue !== undefined) {
    return variantValue;
  }
  return FEATURE_FLAGS[name] ?? false;
}

/** 宿主注入变体层（入口最早期调用一次；可重复调用，后写覆盖） */
export function setBuildVariantFlags(
  flags: Readonly<Record<string, boolean>>
): void {
  // 冻结克隆：外部修改原对象或后续快照均不得改变已生效的变体层
  variantFlags = Object.freeze({ ...flags });
}

/** 变体层是否已注入（诊断 / 自证用） */
export function isBuildVariantFlagsInitialized(): boolean {
  return variantFlags !== null;
}

/** 当前变体层快照（未注入 ⇒ `null`；诊断 / 自证用） */
export function getBuildVariantFlags(): Readonly<
  Record<string, boolean>
> | null {
  return variantFlags ? { ...variantFlags } : null;
}

/** 仅测试用：清空注入状态（生产不应调用） */
export function resetBuildVariantFlags(): void {
  variantFlags = null;
}

export function isFeatureEnabled(name: FeatureFlag): boolean {
  return FEATURE_FLAGS[name];
}

/** 获取当前构建变体 */
export function getBuildVariant(): BuildVariant {
  return BUILD_VARIANT;
}

/** 检查是否为指定变体 */
function isBuildVariant(variant: BuildVariant): boolean {
  return BUILD_VARIANT === variant;
}

/** 检查当前变体是否至少包含指定变体的功能（core < personal < coding < enterprise） */
function isAtLeastVariant(variant: BuildVariant): boolean {
  const order: Record<BuildVariant, number> = {
    core: 0,
    personal: 1,
    coding: 2,
    enterprise: 3,
    // `headless` 不计入"能力递增链"：它的能力面 = personal（2026-10-20 裁定），
    // 只是构建期剔除 UI ⇒ 与 personal 同档，避免被 `isAtLeastVariant('coding')` 误判。
    headless: 1,
  };

  return order[BUILD_VARIANT] >= order[variant];
}

/** 工具名到核心标志的映射表 */
const TOOL_FLAG_MAP: Record<string, FeatureFlag> = {
  ENABLE_BASH: 'BASH',
  ENABLE_FILE_READ: 'FILE_READ',
  ENABLE_FILE_WRITE: 'FILE_WRITE',
  ENABLE_FILE_EDIT: 'FILE_EDIT',
  ENABLE_GREP: 'GREP',
  ENABLE_GLOB: 'GLOB',
  ENABLE_WEB_FETCH: 'WEB_FETCH',
  ENABLE_WEB_SEARCH: 'WEB_SEARCH',
  ENABLE_AGENT: 'AGENT',
  ENABLE_SKILL: 'ENABLE_SKILLS',
  ENABLE_TASK: 'TASK',
  ENABLE_TODO: 'TODO',
  ENABLE_BRIEF: 'BRIEF',
  ENABLE_CONFIG: 'CONFIG',
  ENABLE_PLAN: 'PLAN',
  ENABLE_NOTEBOOK: 'NOTEBOOK',
  ENABLE_CHRONOS: 'CHRONOS',
  ENABLE_TUNGSTEN: 'TUNGSTEN',
  ENABLE_ASK: 'ASK',
  ENABLE_SEND_MESSAGE: 'SEND_MESSAGE',
  ENABLE_TEAM_CREATE: 'TEAM_CREATE',
  ENABLE_TEAM_DELETE: 'TEAM_DELETE',
  ENABLE_SLEEP: 'SLEEP',
  ENABLE_MONITOR: 'MONITOR_TOOL',
  ENABLE_BROWSER: 'BROWSER',
  ENABLE_WORKTREE: 'WORKTREE',
  ENABLE_VOICE: 'VOICE_MODE',
  ENABLE_CODE_ANALYSIS: 'CODE_ANALYSIS',
  ENABLE_REMOTE_TRIGGER: 'REMOTE_TRIGGER',
  ENABLE_SEND_USER_FILE: 'SEND_USER_FILE',
  ENABLE_PUSH_NOTIFICATION: 'PUSH_NOTIFICATION',
  ENABLE_SUBSCRIBE_PR: 'SUBSCRIBE_PR',
  ENABLE_SNIP: 'SNIP',
  ENABLE_TOOL_SEARCH: 'TOOL_SEARCH',
  ENABLE_FILE_CONVERTER: 'FILE_CONVERTER',
  ENABLE_FILE_CONVERTER_DOCX: 'FILE_CONVERTER_DOCX',
  ENABLE_FILE_CONVERTER_XLSX: 'FILE_CONVERTER_XLSX',
  ENABLE_FILE_CONVERTER_PPTX: 'FILE_CONVERTER_PPTX',
  ENABLE_FILE_CONVERTER_PDF: 'FILE_CONVERTER_PDF',
  ENABLE_FILE_CONVERTER_IMAGE: 'FILE_CONVERTER_IMAGE',
  ENABLE_FILE_CONVERTER_AUDIO: 'FILE_CONVERTER_AUDIO',
  ENABLE_FILE_CONVERTER_EPUB: 'FILE_CONVERTER_EPUB',
  ENABLE_FILE_CONVERTER_ZIP: 'FILE_CONVERTER_ZIP',
  ENABLE_IMAGE_GENERATE_MULTI: 'IMAGE_GENERATE_MULTI_PROVIDER',
  ENABLE_IMAGE_ANALYSIS_LOCAL: 'IMAGE_ANALYSIS_LOCAL',
  ENABLE_IMAGE_TOOL_EXTENDED: 'IMAGE_TOOL_EXTENDED',
  ENABLE_CANVAS_TOOL_V2: 'CANVAS_TOOL_V2',
};

/**
 * 工具开关的**键名**列表（`ENABLE_*`）—— 注意：这些**不是**工具名（真工具名见
 * `constants/toolNames.generated.ts` 的 `TOOL_NAMES`）。
 *
 * G7（2026-10-11，S2-3）：原名 `TOOL_NAMES` 与生成物的 `TOOL_NAMES`（真工具名）**同名不同物**
 * ⇒ 重命名为 `TOOL_FLAG_KEYS` 消除歧义（`getToolFlag` 亦按此键名查表）。
 */
export const TOOL_FLAG_KEYS: readonly string[] = Object.keys(TOOL_FLAG_MAP);

/**
 * 获取工具功能的启用状态
 * 通过**键名**（`ENABLE_*`）在映射表中查找对应的核心标志
 */
export function getToolFlag(flagKey: string): boolean {
  const coreKey = TOOL_FLAG_MAP[flagKey];
  if (coreKey) {
    return feature(coreKey);
  }
  return false;
}
