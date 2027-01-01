/**
 * 工具结果大小限制常量
 *
 * `@kind` 四分类（清单 §5 D-1）：本文件 B 类默认值统一来自 `./defaults.ts`
 * （`LIRI_*` 环境变量可覆盖）；`BYTES_PER_TOKEN` 属 A 类（换算常数）。
 *
 * D-2（2026-10-18）：7 个零消费者上限已删除（`MAX_TOOL_RESULT_TOKENS` /
 * `TOOL_SUMMARY_MAX_LENGTH` / `TOOL_RESULT_STORAGE_DIR` / `TOOL_RESULT_PREVIEW_MAX_LENGTH` /
 * `DEFAULT_TOOL_TIMEOUT` / `MAX_CONCURRENT_TOOLS` / `MAX_TOOL_RETRIES`）；
 * 仅保留上下文与落盘链路的真实消费面。
 *
 * F5（2026-11-22）：工具执行超时重新接入 —— 以 `DEFAULT_TOOL_EXEC_TIMEOUT_MS` 命名
 * （与既有 chat 链 300s 口径一致），消费方为 `tools/utils/toolDeadline.ts`。
 */

import { getRuntimeDefaults } from './defaults';

/** B 类默认值快照（模块加载时读一次 env ⇒「启动前设置生效」） */
const B = getRuntimeDefaults();

/**
 * 工具结果在持久化到磁盘前的默认最大字符数
 * 超过此限制时，结果将保存到文件，模型收到文件路径而非完整内容
 *
 * @kind B
 */
export const DEFAULT_MAX_RESULT_SIZE_CHARS = B.defaultMaxResultSizeChars;

/**
 * 工具执行默认超时（B 类；`LIRI_TOOL_TIMEOUT_MS` 可覆盖，默认 300s）。
 *
 * F5（2026-11-22）：唯一事实源 —— `tools/utils/toolDeadline.ts` 的缺省值；
 * 既有 `TOOL_EXEC_TIMEOUT_MS` 仍优先（chat 链历史口径）。
 *
 * @kind B
 */
export const DEFAULT_TOOL_EXEC_TIMEOUT_MS = B.defaultToolTimeoutMs;

/**
 * 审批「调用级挂起」快照的存活上限（毫秒）。
 *
 * S2-b-1（2026-11-30，INV-EC-C3）：审批卡 TTL 为 30 分钟，快照多留 5 分钟缓冲；
 * 过期即失效 ⇒ 续跑回退到「从 session.messages 重建」的慢路径（如实降级）。
 *
 * @kind A（产品策略常数，非 env 可覆盖）
 */
export const APPROVAL_SUSPENSION_TTL_MS = 35 * 60 * 1000;

/**
 * 审批挂起快照的全局条目上限（超过按 LRU 淘汰最旧）。
 *
 * S2-b-1：仅进程内，单会话 1 份 ⇒ 20 份足以覆盖并发审批场景，且内存可预期。
 *
 * @kind A（产品策略常数，非 env 可覆盖）
 */
export const APPROVAL_SUSPENSION_MAX_ENTRIES = 20;

/**
 * 用于从字节大小计算token数的每token字节数估算
 *
 * @kind A
 */
export const BYTES_PER_TOKEN = 4;

/**
 * 工具结果注入**上下文**的最大字节数（由 token 限制推导）—— **上下文域**专属。
 *
 * ⚠️ 与 `services/toolResultStorage` 的**落盘**阈值 `MAX_TOOL_RESULT_BYTES`（1_000_000，
 * 超过则持久化到磁盘并替换为预览）**不是同一事实** ⇒ B5-2-62 按域消歧改名
 * （原两处同名：本处 400_000 上下文上限 vs 存储侧 1MB 落盘阈值）。
 *
 * @kind B
 */
export const CONTEXT_MAX_TOOL_RESULT_BYTES = B.contextMaxToolResultBytes;

/**
 * 工具执行期**事件流**心跳间隔（ms）。
 *
 * 真机 `session_mxj8qy66e02e6b018f`：单批工具静默 93.5s / 127.4s
 *（`assistant/tool_call → tool/result` 之间**零事件**）。用户可见性已有两层心跳
 *（`chat/orchestrator/streamMessageToolLoop` 的 5s `execution_phase` chunk、
 * 编排器 45s `status` chunk），但两者**都不落库** ⇒ 复盘无法区分"工具在跑"与"进程挂了"。
 * 该值只决定写入 `events.jsonl` 的留痕密度，因此比可见性心跳更粗。
 *
 * 消费方：`app/src/chat/toolResultPostProcess.ts`（`_startToolRunHeartbeat`）。
 *
 * @kind A（产品策略常数，非 env 可覆盖）
 */
export const TOOL_RUN_HEARTBEAT_MS = 15_000;

/**
 * `agents_list` 单页默认条数（Q-18 接线；B 类上限，`LIRI_AGENTS_LIST_DEFAULT_LIMIT` 可覆盖）
 *
 * @kind B
 */
export const AGENTS_LIST_DEFAULT_LIMIT = B.agentsListDefaultLimit;

/**
 * `agents_list` 单页上限（防止"代理清单"挤占上下文；`LIRI_AGENTS_LIST_MAX_LIMIT` 可覆盖）
 *
 * @kind B
 */
export const AGENTS_LIST_MAX_LIMIT = B.agentsListMaxLimit;

/** shell/code_run 默认命令超时（毫秒）。 @kind B */
export const DEFAULT_SHELL_COMMAND_TIMEOUT_MS = 60_000;

/** 宿主允许的 shell 默认超时上限（毫秒）。 @kind B */
export const DEFAULT_SHELL_TIMEOUT_CAP_MS = 300_000;
/** #2935 / O0-2：agent 工具默认超时预算（与 SubAgentEngine 默认一致 = 600s） @kind A */
export const DEFAULT_AGENT_TOOL_TIMEOUT_MS = 600_000;

/** shell 绝对超时上限（毫秒，24h）。 @kind B */
export const ABSOLUTE_SHELL_TIMEOUT_CAP_MS = 86_400_000;

/** shell 外层包装器宽余量（毫秒）。 @kind B */
export const SHELL_TIMEOUT_GRACE_MS = 5_000;

/** shell 最小可配置超时（毫秒）。 @kind B */
export const MIN_SHELL_TIMEOUT_MS = 1_000;

/** agent 工具默认超时（毫秒，#2935；与 SubAgentEngine 600s 预算对齐）。 @kind B */
export const DEFAULT_AGENT_TOOL_TIMEOUT_MS = 600_000;

/** LLAMA.cpp 崩溃退避重启基数（毫秒）。 @kind B */
export const LLAMA_RESTART_BASE_MS = 1000;

/** LLAMA.cpp 崩溃退避重启上限（毫秒）。 @kind B */
export const LLAMA_RESTART_MAX_MS = 30000;

/** 慢工具耗时告警阈值默认值（毫秒）。 @kind B */
export const DEFAULT_SLOW_TOOL_WARN_MS = 15_000;
