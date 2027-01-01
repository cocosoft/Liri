/**
 * 通用常量
 *
 * `@kind` 四分类（清单 §5 D-1）：
 * - **A** 协议 / 结构 / 键名 / 目录名 / 版本 / UA（不可调）
 * - **B** 超时 / 并发 / 上限 / 阈值 / 大小（默认值在 `./defaults.ts`，`LIRI_*` env 覆盖）
 * - **C** 模型 window / 价格 / 能力（**禁止**出现在常量文件）
 * - **D** 提示词 / 文案（走工作流 C 资源体系）
 */

import { existsSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

import { getRuntimeDefaults } from './defaults';

/** B 类默认值快照（模块加载时读一次 env ⇒「启动前设置生效」） */
const B = getRuntimeDefaults();

/** @kind A */
export const APP_NAME = 'Liri';

/** 内核会话事件根目录名（唯一事实源：`<dataDir>/session-kernel`） @kind A */
export const KERNEL_SESSIONS_DIR_NAME = 'session-kernel';

/** 构建期注入的版本（`bun build --define __LIRI_APP_VERSION__='"x.y.z"'`；源码/测试运行时未定义） */
declare const __LIRI_APP_VERSION__: string | undefined;

/**
 * 版本号唯一事实来源：app/package.json
 * 模块加载时直接解析，不依赖启动 env 注入时序（.env 中已删除 APP_VERSION 假值）
 */
function resolveAppVersion(): string {
  // 单文件 CLI / 打包 JS 产物没有 app/package.json 可读 ⇒ 优先使用构建期烘入的版本
  if (typeof __LIRI_APP_VERSION__ !== 'undefined' && __LIRI_APP_VERSION__) {
    return __LIRI_APP_VERSION__;
  }
  try {
    // P7（2026-11-01）：本文件已迁至 `packages/infra/src/constants` —— 版本号真源仍是
    // **app/package.json**（产品版本不随 infra 包版本走），故按仓库布局上溯四级到仓库根。
    const here = dirname(fileURLToPath(import.meta.url)); // packages/infra/src/constants
    const pkgPath = join(here, '..', '..', '..', '..', 'app', 'package.json');
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        version?: string;
      };
      if (pkg.version) return pkg.version;
    }
  } catch {
    // 解析失败回退 env / 默认值
  }
  return process.env.APP_VERSION || '0.0.0';
}

/** @kind A */
export const APP_VERSION = resolveAppVersion();

/** @kind B */
export const DEFAULT_SESSION_TIMEOUT = B.sessionTimeoutMs;
/** @kind B */
export const COMMON_HEARTBEAT_INTERVAL = B.heartbeatIntervalMs;
/** 长任务信号自动升级 PDCA 的最小用户轮次（#2934 / O1-1） @kind B */
export const LONG_TASK_ESCALATION_MIN_USER_TURNS = 2;
/** @kind B */
export const REQUEST_TIMEOUT = B.requestTimeoutMs;

/**
 * @kind B —— 子代理默认最大轮次（**单一事实源**）。
 *
 * 消费方：`SubAgentEngine`（未显式指定时的默认值）与 AgentSwarm 批次 worker；
 * 单代理 / Fork / 批次 worker 共用同一上限，避免各自维护自定义常量。
 * 2026-09-01 决策 3：子代理上限 50 → 200；2026-12-04 收口到 infra 常量。
 */
export const DEFAULT_SUBAGENT_MAX_TURNS = 200;
/**
 * @kind B —— 优雅退出**单条清理钩子**的执行上界（毫秒）。
 *
 * 退出链必须有界：任一钩子卡死不得让进程无限挂起（`withDeadline` + `unref` 统一在
 * `app/src/bootstrap/shutdownHooks.ts` 落实）。
 */
export const SHUTDOWN_HOOK_TIMEOUT_MS = B.shutdownHookTimeoutMs;
/**
 * @kind B —— 优雅退出前的在飞回复排空上界（毫秒）。`0` = 不排空（旧行为）。
 *
 * 与 {@link SHUTDOWN_HOOK_TIMEOUT_MS} 配合：先排空在飞回复（本上界），再执行有界清理钩子。
 */
export const SHUTDOWN_DRAIN_TIMEOUT_MS = B.shutdownDrainMs;
/** @kind B —— CodeRunner 子进程「退出事件缺失」时的 `exitCode` 轮询间隔（毫秒） */
export const CODE_RUNNER_EXIT_WATCHDOG_MS = B.codeRunnerExitWatchdogMs;
/**
 * 客户端断开后给 attach 接管的宽限期（毫秒）。
 *
 * `0`（默认）= 断开立即中止本轮；`>0` = 断开后继续推进生成器、帧只进 attach hub。
 * Spec：`.trae/specs/stream-attach-grace.md`。
 *
 * @kind B
 */
export const CLIENT_DISCONNECT_GRACE_MS = B.clientDisconnectGraceMs;
/** @kind B */
export const MAX_CACHE_SIZE_BYTES = B.maxCacheSizeBytes;
/** @kind B —— 洞察报告「慢操作」展示阈值（毫秒；超此值的调用计入 slowCalls） */
export const INSIGHTS_SLOW_OPERATION_THRESHOLD_MS =
  B.insightsSlowOperationThresholdMs;

/**
 * 交互等待单槽 TTL（毫秒）—— 与 ChatManagerTAORAdapter 的等待上限同口径。
 *
 * 用途：`pendingInteractions` 条目的 `expiresAt`（S4 自愈），到点未释放即视为无挂起。
 *
 * @kind A
 */
export const PENDING_INTERACTION_TTL_MS = 5 * 60 * 1000;

/**
 * 系统提示 Git 上下文缓存 TTL（毫秒）。
 *
 * 口径（2026-12-05）：`gitContext` 段每轮可能重算，但同一目录的 `git status` / `branch`
 * 无需每轮起子进程；30s 为"同一轮多次组装不重复调用"与"状态足够新"的折中。
 *
 * @kind A
 */
export const GIT_CONTEXT_CACHE_TTL_MS = 30 * 1000;

/** 时间换算：1 秒（毫秒） @kind A */
export const MS_PER_SECOND = 1000;
/** 时间换算：1 分钟（毫秒） @kind A */
export const MS_PER_MINUTE = 60 * MS_PER_SECOND;
/** 时间换算：1 小时（毫秒） @kind A */
export const MS_PER_HOUR = 60 * MS_PER_MINUTE;
/** 时间换算：1 天（分钟，用于免打扰窗口跨午夜计算） @kind A */
export const MINUTES_PER_DAY = 24 * 60;
/** 时间换算：1 天（毫秒，用于队列保留期） @kind A */
export const MS_PER_DAY = 24 * MS_PER_HOUR;

/**
 * 陈旧临时会话回收阈值（毫秒，2026-12-12）。
 *
 * 口径：启动期清扫（`app/src/chat/manager/temporarySessionSweep.ts`）只回收
 * 「**非当前会话** + 最后活动早于该阈值」的 `metadata.temporary === true` 会话 ——
 * 临时会话只被「可见性」过滤（lite 列表 / FTS / 记忆）但本身照常落盘，历史列表看不到
 * ⇒ UI 无删除入口，无阈值就会永久滞留（连同其 Inbox 审批项 / 检查点）。
 * 24h 保证仍在使用的临时会话至少跨过一个重启周期。
 *
 * @kind A
 */
export const TEMPORARY_SESSION_TTL_MS = MS_PER_DAY;

/**
 * 2026-11-18：聊天流只读 attach（Spec `.trae/specs/stream-attach.md`）的两个节奏值。
 *
 * - 心跳：与主链路 SSE 保活（`chat-handlers.ts` 的 15000ms 定时器）对齐，
 *   订阅端凭它判断"链路是否还活着"；
 * - 保留：本轮结束后缓冲再保留一段时间，覆盖"刚结束才接入"的竞态（仍可拿到全量 + `[DONE]`）。
 *
 * 两者都不随环境变化（非 `defaults.ts` 的 B 类），故为 A 类。
 *
 * @kind A
 */
export const STREAM_ATTACH_HEARTBEAT_MS = 15_000;
/** @kind A */
export const STREAM_ATTACH_RETENTION_MS = 60_000;

/**
 * #2745：流式会话互斥锁有界等待 + 内层生成器关闭上限。
 *
 * - 等待窗口：中止后旧流 finalize 写 `request/end` / `turn/end` 通常在此窗口内完成，
 *   让「中止后立即重试」快速成功；仍未释放则抛可读“仍在生成中”提示（不等 SimpleMutex 30s）；
 * - 关闭上限：消费方 `.return()` 时 await 内层 finally 有界完成，防遗弃锁释放。
 *
 * @kind A
 */
export const STREAM_MUTEX_WAIT_MS = 1000;
/** @kind A */
export const STREAM_MUTEX_POLL_MS = 20;
/** @kind A */
export const STREAM_INNER_CLOSE_TIMEOUT_MS = 2000;

/**
 * 供应商「余额/配额不足」（402）短期熔断窗口。
 *
 * 语义：窗口内对同一 provider 直接 fail-fast，不再发注定 402 的请求；
 * 充值/换 key 后最迟本窗口结束自动恢复，无需重启。
 *
 * @kind A
 */
export const PROVIDER_BALANCE_CIRCUIT_MS = 5 * MS_PER_MINUTE;

/**
 * 2026-11-11：会话级用量（`metadata.totalTokens/totalCost`）落盘去抖窗口。
 *
 * 用量在每个 LLM 请求后累加，逐次落盘会把会话文件写放大 ⇒ 同一会话在该窗口内
 * 只做最后一次合并写回（内存值即时生效，不影响展示）。
 *
 * @kind A
 */
export const SESSION_USAGE_PERSIST_DEBOUNCE_MS = 2000;

/**
 * G-10（2026-10-19）：主动消息**默认冷却**（毫秒）。
 *
 * 仅在用户未配置 `proactive.cooldownMs[kind]` 时生效（配置优先）；不写进判定逻辑的隐藏默认。
 *
 * @kind A
 */
export const PROACTIVE_TASK_RESULT_COOLDOWN_MS = MS_PER_MINUTE;
/** @kind A */
export const PROACTIVE_RISK_ALERT_COOLDOWN_MS = 5 * MS_PER_MINUTE;
/** 提醒默认无冷却（0 毫秒；避免 `_MS` 后缀被单位量级规则误判） @kind A */
export const PROACTIVE_REMINDER_NO_COOLDOWN = 0;
/** @kind A */
export const PROACTIVE_SUGGESTION_COOLDOWN_MS = 30 * MS_PER_MINUTE;

/**
 * G-10 P2（2026-10-19）：主动消息挂起队列的调度/重试参数。
 *
 * 扫描器复用现有后台调度节奏；重试采用指数退避（有上限），失败达上限即 dropped。
 *
 * @kind A
 */
export const PROACTIVE_QUEUE_SCAN_INTERVAL_MS = 30_000;
/** @kind A */
export const PROACTIVE_QUEUE_MAX_ATTEMPTS = 5;
/** @kind A */
export const PROACTIVE_QUEUE_BASE_RETRY_MS = 30_000;
/** @kind A */
export const PROACTIVE_QUEUE_MAX_RETRY_MS = 30 * MS_PER_MINUTE;
/** 终态记录保留天数（`delivered/dropped/expired`） @kind A */
export const PROACTIVE_QUEUE_RETENTION_DAYS = 7;
/** P38：effects 队列连续失败达到该次数才升级为 `effect_failed`（此前只退避重排） @kind A */
export const EFFECT_FAILURES_BEFORE_ERROR = 3;
/** P38：`later`（暂停/槽位满）缺省推迟时长 —— 只重排，不计失败 @kind A */
export const EFFECT_DEFAULT_LATER_MS = MS_PER_MINUTE;
/** P38：effects 失败退避基数（第 n 次失败 ⇒ base * 2^(n-1)） @kind A */
export const EFFECT_RETRY_BASE_MS = 30_000;
/** P38：effects 失败退避封顶 @kind A */
export const EFFECT_MAX_RETRY_MS = 30 * MS_PER_MINUTE;
/** P1-2（2026-12-03）：循环失败退避 —— 复用 effects 曲线（rate_limit 取 2 倍基数） @kind A */
export const FAILURE_TRANSIENT_BACKOFF_BASE_MS = EFFECT_RETRY_BASE_MS;
/** @kind A */
export const FAILURE_RATE_LIMIT_BACKOFF_BASE_MS = EFFECT_RETRY_BASE_MS * 2;
/** @kind A */
export const FAILURE_BACKOFF_MAX_MS = EFFECT_MAX_RETRY_MS;
/**
 * P38-b：`effect_attempting` 的陈旧窗口 —— 超过该时长才允许被再次领取（崩溃自愈）。
 * 与 `SettlementOutbox.CLAIM_STALE_MS` 同值，保持两套投递台账的语义一致。 @kind A
 */
export const EFFECT_CLAIM_STALE_MS = MS_PER_MINUTE;
/**
 * P38-b-3：`reply` effect 派发扫描周期 —— 只影响**重试唤醒**（新入队在回传调用点即时触发一次）。
 * 15s 足够快（用户可见回传），且不抢占后台调度节奏。 @kind A
 */
export const EFFECT_REPLY_POLL_MS = 15_000;
/** O1-3：effects 终态保留 TTL（防无界增长；pending/attempting 不清理） @kind A */
export const EFFECT_SETTLED_RETENTION_MS = 7 * MS_PER_DAY;
/** O1-3：失败终态保留 TTL（保留供健康问题复查，较 settled 更长） @kind A */
export const EFFECT_FAILED_RETENTION_MS = 30 * MS_PER_DAY;

/**
 * 定时任务中断恢复：`running` 作业的心跳陈旧阈值。
 * 只有心跳（或启动时刻）早于该窗口的 running 作业才允许被恢复，
 * 避免多进程下把另一进程正在执行的作业误重置。 @kind A
 */
export const CRON_RUNNING_JOB_STALE_MS = 5 * MS_PER_MINUTE;

/**
 * OTel `activeSpans` 容量上限（P0-2，2026-12-09）。
 * 超限不再登记（span 仍正常导出），并限频告警，防止结束路径遗漏导致 Map 无界增长。 @kind A
 */
export const OTEL_MAX_ACTIVE_SPANS = 5000;
/** OTel span 存活审计阈值：超过该时长仍活跃 ⇒ 记 warn（只读，不强制结束）。 @kind A */
export const OTEL_STALE_SPAN_MS = 30 * MS_PER_MINUTE;
/** OTel 存活 span 审计周期。 @kind A */
export const OTEL_STALE_AUDIT_INTERVAL_MS = 5 * MS_PER_MINUTE;
/** OTel activeSpans 超限告警的限频窗口。 @kind A */
export const OTEL_OVERFLOW_WARN_INTERVAL_MS = MS_PER_MINUTE;

/**
 * 文件删除的瞬时占用重试基数（Windows：AV / 残留句柄 ⇒ `EPERM` / `EBUSY`）。
 * 按次数线性退避（50ms、100ms…），用于"删除失败即永久残留"的清理路径（如检查点）。 @kind A
 */
export const FS_UNLINK_RETRY_BASE_DELAY_MS = 50;

/**
 * A3（2026-11-05）：`inbox_items` **终态行**（`replied` / `expired` / `dismissed`）保留天数。
 *
 * 与 transcripts / snapshots 的 30 天口径一致；`pending` / `processing` 是活动态，
 * 任何情况下都不按龄删除（见 `InboxManager.purgeOlderThanAllScopes`）。 @kind A
 */
export const INBOX_RETENTION_DAYS = 30;

/**
 * 产品默认语言 / 时区（**唯一真源**）。
 *
 * 口径（`dev_docs/20261013/硬编码统一治理方案-20261013.md` §11 `Q-H2`，2026-10-13 裁定）：
 * 统一为 **`zh-CN` / `Asia/Shanghai`** —— 依据：① 仓内渠道以国内为主（企微/钉钉/飞书/微信/QQ/元宝）；
 * ② 前端 i18n 回退即 `zh`（`client/src/i18n/index.ts:33`）；③ 语音链路默认 `zh-CN`
 * （`services/voice/services/ttsConfigOverlay.ts`、`voice/WakeWordEngine.ts`）。
 *
 * ⚠️ **历史漂移已消除**：本常量原为 `en-US`/`UTC`，与 i18n/语音链路的 `zh-CN` **口径相反**
 * 且**零消费者**（grep 仅命中定义处）——本轮改值并**接上消费者**（真源必须被引用，否则是"假真源"）。
 * ⚠️ **`core` 层不得引用本文件**（`constants` = infra，而 `core` 仅可依赖 `core`，R00-001）⇒
 * 需要同值的 core 侧常量只能"**同值自持 + 由测试锁同值**"（不跨层引用）。
 *
 * @kind A
 */
export const DEFAULT_LOCALE = 'zh-CN';
/** @kind A */
export const DEFAULT_TIMEZONE = 'Asia/Shanghai';

/** @kind B */
export const MAX_FILE_SIZE = B.maxFileSizeBytes;
/** @kind B */
export const MAX_FILENAME_LENGTH = B.maxFilenameLength;

/** @kind A */
export const DEFAULT_MODEL = '';

/**
 * 哨兵值：表示"未选择具体模型，由 SmartRouter 自动决策"。
 * 前端传此值时，后端 resolveSmartModel() 通过 SmartRouter 动态选择模型。
 * 客户端同步定义在 client/src/services/chatService.ts，Rust 侧同步定义在 client/src-tauri/src/commands/chat.rs。
 *
 * @kind A
 */
export const DEFAULT_MODEL_SENTINEL = 'pyapp-default';

/**
 * 凭据「已存盘」哨兵值：DB `ai_providers.api_key` 列写入它表示**真实密钥存于
 * `~/.pyapp/credentials.json`**（见 `CredentialStore`），而非明文。
 *
 * **唯一真源**（硬编码治理「同名常量」B3-4）：原于 `ai/credentials/CredentialStore.ts`（app 层）
 * 与 `chronos/maintenance/ChronosBackgroundHousekeeping.ts`（infra 层）**各写一份** —— 后者注释
 * 自述「本地复刻**避免跨层引用**」（D-146）⇒ 本片把真源**上提到 infra**（本文件），
 * 使 `chronos`=infra 与 `ai`=app **都能合法引用**（app→infra / infra→infra 均合 R00-001）。
 *
 * @kind A
 */
export const CRED_STORED_MARKER = '__stored__';

/** @kind B */
export const DEFAULT_MAX_TOKENS = B.defaultMaxTokens;

/**
 * 产品 **User-Agent 标识**（**唯一真源**）：`Liri/<APP_VERSION>`。
 *
 * 版本号**只此一处**（`APP_VERSION` 读 `app/package.json`）。
 *
 * ⚠️ **为什么需要它**（硬编码治理 `HD-P1-1`）：原先 14 个文件各自写死 UA，且版本号互不一致
 * （`Liri/1.0.0` · `Liri/1.0` · `Liri/2.0` · `Liri-Updater/1.0.0` · `Liri-MCPMarketplace/1.0`
 * · 甚至**旧品牌名** `PY_APP-Knowledge/1.0`）⇒ 第三方按 UA 限流/风控/统计时口径混乱。
 *
 * ⚠️ **不适用**（协议要求，见治理方案 §5）：抓 HTML 反爬用的 **Chrome 伪装 UA**
 * （`tools/WebSearchTool/providers.ts`）与 edge-tts 的 **Chromium UA**（`edgeTTSProvider`）——
 * 它们不是"产品标识"，**不可**合并到本常量。
 *
 * @kind A
 */
export const USER_AGENT = `${APP_NAME}/${APP_VERSION}`;

/**
 * 按用途派生产品 UA：`Liri/<版本> (<用途>)`。
 *
 * 用途后缀供第三方按**来源**归因/限流（如 `WebFetch` 与 `Updater` 可分别限速），
 * 而**版本号仍只来自** `USER_AGENT`（一处改、处处生效）。
 *
 * @param purpose 用途标识（如 `'WebFetch'` / `'Updater'` / `'MCPMarketplace'`）
 */
export function buildUserAgent(purpose: string): string {
  return `${USER_AGENT} (${purpose})`;
}

/** @kind A */
export const CLIENT_ID = 'liri_client';

/** 记忆写锁默认等待超时（毫秒）。 @kind B */
export const MEMORY_WRITE_LOCK_DEFAULT_TIMEOUT_MS = 5000;

/** 记忆写锁默认轮询间隔（毫秒）。 @kind B */
export const MEMORY_WRITE_LOCK_DEFAULT_POLL_MS = 25;

/** 记忆写锁陈旧锁阈值（毫秒）。 @kind B */
export const MEMORY_WRITE_LOCK_DEFAULT_STALE_MS = 30000;

/** 记忆批量写失败退避基数（毫秒）。 @kind B */
export const MEMORY_BATCH_RETRY_BASE_DELAY_MS = 1000;

/** 记忆批量写失败退避上限（毫秒）。 @kind B */
export const MEMORY_BATCH_RETRY_MAX_DELAY_MS = 30_000;

/** 项目实体 ID（`proj_<timestamp>_<suffix>`）唯一识别正则。 @kind A */
export const PROJECT_ENTITY_ID_RE = /^proj_\d+_[a-z0-9]+$/i;

/** 会话内核存储目录名（`<dataDir>/session-kernel`）唯一事实源。 @kind A */
export const KERNEL_SESSIONS_DIR_NAME = 'session-kernel';
