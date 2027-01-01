// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * toolEffects — 工具**副作用与幂等性**声明（13-P1-2，2026-10-05）
 *
 * 背景：《Agentic Design Patterns》21 模式复查 §13 A3 —— 全仓 `idempotent|sideEffect`
 * 命中**全在无关域**（`AgentRunLedger`/`rollback`/`SettlementOutbox`），**工具注册表无幂等声明**
 * ⇒ 非幂等工具被（模型或代码）重试时可能产生**重复副作用**。
 *
 * 设计：
 * - **唯一事实源**：`TOOL_EFFECTS: Record<ToolName, ToolEffect>` —— 键取自
 *   `constants/toolNames.generated.ts` 的编译期联合 ⇒ **漏声明 / 拼错名 ⇒ `typecheck` 失败**
 *   （比运行时测试更强的守卫）。
 * - **声明依据（取证）**：2026-10-05 以脚本对全部内置工具实测其自带元数据
 *   （`BaseTool.isReadOnly()` / `isDestructive()`，见本节末「取证口径」），据此得出：
 *   ① `readOnly === true` ⇒ `{ idempotent: true, sideEffect: 'none' }`；
 *   ② **可重放无害**类（等待/展示/播放/只读分析）⇒ 同上（显式列出，不靠猜测）；
 *   ③ **对外部系统有可见影响**类 ⇒ `{ idempotent: false, sideEffect: 'external' }`；
 *   ④ 其余（本地状态变更）⇒ `{ idempotent: false, sideEffect: 'local' }`。
 * - **重试策略输入**：`shouldBlindRetryTool()` —— 非幂等工具**不得盲目重试**（改为询问/补偿）。
 *
 * 取证口径：临时脚本遍历 `getAllBuiltinToolLoaders()`，对每个工具调用
 * `isReadOnly({})` / `isDestructive()` 取真实返回值（脚本已删除，结论固化于下表）。
 */

import type { ToolName } from '@openliri/infra/constants/toolNames.generated';

/** 副作用范围：`none` 无副作用 · `local` 本地状态 · `external` 对外部系统/用户可见 */
export type ToolSideEffect = 'none' | 'local' | 'external';

/** 按子操作（`op` / `mode`）的覆盖片段 */
export type ToolEffectOverride = Partial<
  Pick<ToolEffect, 'idempotent' | 'sideEffect'>
>;

/** 工具效果声明 */
export interface ToolEffect {
  /** 重复调用（含并发）是否与单次等价 */
  idempotent: boolean;
  /** 副作用范围 */
  sideEffect: ToolSideEffect;
  /**
   * 复合工具（`FamilyTool`）的**判别字段**（2026-11-20，第 ② 步）。
   *
   * 仅当同一工具的不同子操作风险不同时才声明；缺省 = 不做按子操作覆盖（零行为变更）。
   */
  discriminator?: 'op' | 'mode' | 'target_format';
  /**
   * 按判别字段值（= `FamilyMember.key`）覆盖 `idempotent` / `sideEffect`。
   *
   * 语义边界（保守）：**`input` 缺失或判别值未登记 ⇒ 回退工具级声明**（即"最保守的那一档"）。
   */
  byOperation?: Readonly<Record<string, ToolEffectOverride>>;
}

const NONE: ToolEffect = { idempotent: true, sideEffect: 'none' };
const LOCAL: ToolEffect = { idempotent: false, sideEffect: 'local' };
const EXTERNAL: ToolEffect = { idempotent: false, sideEffect: 'external' };

/**
 * 内建工具效果声明（**唯一事实源**；`Record<ToolName, …>` ⇒ 漏声明编译失败）。
 *
 * ⚠️ 新增内置工具时必须在此显式声明（typecheck 会强制）。
 */
export const TOOL_EFFECTS: Record<ToolName, ToolEffect> = {
  agent: EXTERNAL,
  // Q-18（2026-10-23）：`agents_list` 接线 —— 只读运行态投影（不启停代理）
  agents_list: NONE,
  // 2026-12-02（风险复核）：保持 EXTERNAL —— 重复提问 = 重复打扰用户 ⇒ 禁止盲重试
  // （`toolEffects.test.ts` 已锁定该语义）。风险类别由工具显式声明 `discuss`，
  // 可见性报表读显式声明（不再由 effects 派生为高风险）。
  ask_user_question: EXTERNAL,
  // 2026-10-16：`propose_plan` 已下线 ⇒ 其 effects 声明随之移除（`Record<ToolName,…>` 亦会强制）。
  audio_play: NONE,
  bash: EXTERNAL,
  brief: LOCAL,
  broadcast: EXTERNAL,
  browser: EXTERNAL,
  browser_vision: EXTERNAL,
  // 2026-12-16：摄像头采集（本地设备 + 本地文件；高风险由工具 riskClass=external + 审批链承担）
  camera: LOCAL,
  canvas: LOCAL,
  channel: EXTERNAL,
  clipboard: LOCAL,
  // 2026-11-23：`code_analysis` 接线 —— 只读静态分析（structure/complexity/dependencies/quality）
  code_analysis: NONE,
  code_run: EXTERNAL,
  computer_use: EXTERNAL,
  config: LOCAL,
  // 2026-12-28（P0-2 / issue #1817）：登记一次模型请求压缩（本地会话上下文状态变更）
  context_compact: LOCAL,
  create_project: LOCAL,
  // P1（2026-10-30）：cron 四件合并为 `cron`（含 create/stop/delete 写操作 ⇒ LOCAL；list 只读）
  // 2026-11-20（第 ② 步）：按 op 覆盖 —— `list` 只读 ⇒ 幂等且无副作用（可安全重试）
  cron: {
    ...LOCAL,
    discriminator: 'op',
    byOperation: { list: NONE, view: NONE },
  },
  doc_generate: LOCAL,
  // #2907：生成最小复现用例产物到受管 temp（本地写、非幂等）
  distill_repro: LOCAL,
  // 2026-12-21：按 target_format 分档 —— md 只读提取（NONE，可复放）；
  // docx/pdf/xlsx 会在全局输出目录写产物（LOCAL，非幂等）。
  file_convert: {
    ...LOCAL,
    discriminator: 'target_format',
    byOperation: { md: NONE },
  },
  file_delete: LOCAL,
  file_edit: LOCAL,
  file_read: NONE,
  file_write: LOCAL,
  glob: NONE,
  grep: NONE,
  image: LOCAL,
  image_analysis: NONE,
  image_display: NONE,
  image_generate: LOCAL,
  image_svg_generate: LOCAL,
  // Q-18（2026-10-23）：`kanban` 接线 —— 读写本地 `kanban_cards`（非幂等）
  kanban: LOCAL,
  // 2026-12-13：知识库 7 件恢复接线（`be299590d` 误摘）—— 检索/版本浏览只读，其余写本地
  knowledge_delete: LOCAL,
  knowledge_export: LOCAL,
  knowledge_import: LOCAL,
  knowledge_restore: LOCAL,
  knowledge_save: LOCAL,
  knowledge_search: NONE,
  knowledge_snapshots: NONE,
  knowledge_write: LOCAL,
  list_peers: NONE,
  lsp: LOCAL,
  // Q-18（2026-10-23）：`mcp_auth` 接线 —— OAuth 授权/撤销（对外部系统可见影响）
  mcp_auth: EXTERNAL,
  mcp_resource: NONE,
  mcp_tool: EXTERNAL,
  monitor: LOCAL,
  music: LOCAL,
  notebook: LOCAL,
  plan: LOCAL,
  // P4b（2026-10-16）：`pdf` 接线后须声明。generate 会**写盘**（产物落全局输出目录）⇒ LOCAL；
  // extract/info 已在同日收口为 fail-closed（本构建不可用，故不影响该声明）。
  pdf: LOCAL,
  powershell: EXTERNAL,
  read_project_file: NONE,
  // 2026-11-23：记忆召回 —— 只读查询（会话记忆 / 全局长期记忆）
  recall_memory: NONE,
  repl: LOCAL,
  save_conversation: LOCAL,
  // 2026-10-20（U-03 收口）：`send_message` 随 flag 默认开启进入生效面 ⇒ 必须显式声明。
  // 语义：把消息投递给另一个智能体（跨会话可见）⇒ 对外部系统有可见影响 ⇒ `external`。
  send_message: EXTERNAL,
  sessions: LOCAL,
  sessions_yield: LOCAL,
  // 2026-11-20（第 ② 步）：`view` / `list` 只读 ⇒ 幂等无副作用；`run`（执行技能）按工具级 LOCAL
  skill: {
    ...LOCAL,
    discriminator: 'op',
    byOperation: { view: NONE, list: NONE },
  },
  sleep: NONE,
  task_stop: LOCAL,
  // P1（2026-10-30）：`task_list` = 长任务清单三件的合并体（create/update 写本地状态 ⇒ LOCAL）
  // 2026-11-20（第 ② 步）：`get` 只读 ⇒ 幂等且无副作用
  task_list: {
    ...LOCAL,
    discriminator: 'op',
    byOperation: { get: NONE },
  },
  // P4b（2026-10-16）：`task_output` 接线进生效面后须声明（`Record<ToolName,…>` 强制）。
  // 只读（`TaskOutputTool.isReadOnly() === true`，TaskOutputTool.ts:208）⇒ NONE。
  task_output: NONE,
  // D1 接线（2026-10-11）：coding 变体下 `TEAM_CREATE`/`TEAM_DELETE` 默认生效 ⇒ 成为生成物工具名，
  // `Record<ToolName, …>` 强制在此声明（团队操作对**其他参与者/外部系统**可见 ⇒ EXTERNAL）。
  team_create: EXTERNAL,
  team_delete: EXTERNAL,
  todo_write: LOCAL,
  tool_search: NONE,
  trace_recording: NONE,
  // Q-18（2026-10-23）：`tts` 接线 —— 朗读/落盘音频（本地、非幂等）
  tts: LOCAL,
  // 2026-12-16：`voice_input` 装配接线 —— 读取本地音频 / 录音临时文件（本地、非幂等）
  voice_input: LOCAL,
  tungsten: LOCAL,
  video: LOCAL,
  video_analysis: NONE,
  video_display: NONE,
  video_generate: LOCAL,
  // P1（2026-10-30）：VFS 四件合并为 `vfs`（含 write ⇒ LOCAL；read/list/stat 为只读但同一工具）
  // 2026-11-20（第 ② 步）：只读三个 op 覆盖为 NONE（可安全重试）；`write` 保持 LOCAL
  vfs: {
    ...LOCAL,
    discriminator: 'op',
    byOperation: { read: NONE, list: NONE, stat: NONE, write: LOCAL },
  },
  // P1（2026-10-30）：`enter_worktree` / `exit_worktree` 合并为 `worktree`（本地状态变更）
  worktree: LOCAL,
  web_fetch: NONE,
  web_search: NONE,
  // P0（2026-12-07）：本机/开发 HTTP 探测（只读；POST 形态由 riskClassFor 收紧为 external）
  http_probe: NONE,
  // P2（2026-12-08）：可执行技能包在沙箱内执行任意入口脚本 ⇒ 外部副作用、禁止盲重试
  skill_run: EXTERNAL,
  write_project_file: LOCAL,
};

/**
 * 取工具效果声明；未声明（MCP / 插件等外部工具）⇒ `undefined`。
 *
 * 2026-11-20（第 ② 步）：复合工具支持**按子操作覆盖** —— 传入 `input` 且命中
 * `discriminator`（`op` / `mode`）时返回 `{...工具级, ...byOperation[key]}`；
 * **不传 `input` / 判别值未登记 ⇒ 回退工具级声明**（保守，与既有调用点零行为变更）。
 */
export function resolveToolEffect(
  name: string,
  input?: Record<string, unknown>
): ToolEffect | undefined {
  const base = TOOL_EFFECTS[name as ToolName];
  if (!base) return undefined;
  if (!base.discriminator || !base.byOperation || !input) return base;
  const key = input[base.discriminator];
  if (typeof key !== 'string' || key.length === 0) return base;
  const override = base.byOperation[key];
  return override ? { ...base, ...override } : base;
}

/**
 * **重试策略输入**（13-P1-2）：是否允许对该工具"盲目重试"。
 *
 * - 已声明且 `idempotent === true` ⇒ 允许；
 * - 已声明但非幂等 ⇒ **禁止**（调用方应改为"询问用户 / 补偿"）；
 * - **未声明**（MCP/插件工具）⇒ **禁止**（保守：无法证明幂等即不重试）。
 */
export function shouldBlindRetryTool(
  name: string,
  input?: Record<string, unknown>
): boolean {
  return resolveToolEffect(name, input)?.idempotent === true;
}

/** 幂等工具的执行失败**盲目重试**上限（`ErrorHandler.handleAsync` 口径：最多 2 次） */
export const BLIND_RETRY_MAX_ATTEMPTS = 2;

/** 工具级重试预算（`ErrorHandler` 选项子集；非幂等/未声明 ⇒ 不重试） */
export interface ToolRetryBudget {
  recoveryStrategy: 'retry' | 'ignore';
  maxRetries: number;
}

/**
 * **工具级重试的策略输入**（2026-11-02 接线修复）。
 *
 * 此前 `ToolExecutionService` 对所有工具写死 `{ recoveryStrategy: 'retry', maxRetries: 2 }`
 * ⇒ 非幂等工具（bash / file_write / 发消息）在**已产生副作用后抛错**时会被原样重放
 * （文件头 §「重试策略输入」名实不符）。现统一由此函数派生：
 * - 幂等（`shouldBlindRetryTool` 为真）⇒ 允许 `BLIND_RETRY_MAX_ATTEMPTS` 次；
 * - 非幂等 / **未声明**（MCP·插件）⇒ `maxRetries: 0`（保守：无法证明幂等 ⇒ 不自动重放）。
 */
export function resolveToolRetryBudget(
  name: string,
  input?: Record<string, unknown>
): ToolRetryBudget {
  return shouldBlindRetryTool(name, input)
    ? { recoveryStrategy: 'retry', maxRetries: BLIND_RETRY_MAX_ATTEMPTS }
    : { recoveryStrategy: 'ignore', maxRetries: 0 };
}

/** 供门禁/测试断言的声明总数（漂移守护：只增不减，新增工具必须显式声明） */
export const TOOL_EFFECTS_COUNT = Object.keys(TOOL_EFFECTS).length;

/**
 * T25-07（2026-10-25）：**不可信来源（渠道入站）下该工具是否必须拒绝**。
 *
 * 判据（唯一事实源 = 本文件的 `TOOL_EFFECTS`，**不按工具名硬编码**）：
 * - `sideEffect === 'none'`（纯只读） ⇒ **放行**；
 * - `sideEffect === 'local' | 'external'` ⇒ **拒绝**（用户裁定：external + local）；
 * - **未声明**（MCP / 插件等外部工具）⇒ **拒绝**（fail-closed：无法证明无副作用）。
 */
export function isBlockedForUntrustedOrigin(
  name: string,
  input?: Record<string, unknown>
): boolean {
  const effect = resolveToolEffect(name, input);
  if (!effect) return true;
  return effect.sideEffect !== 'none';
}

/**
 * 工具调用**恢复策略**（P0-4，`.trae/specs/unknown-tool-call-recovery.md`）。
 *
 * 用途：崩溃恢复后对 `tool_calls.status='unknown'`（**副作用是否已发生不可知**）的处置判定。
 *
 * - `retryable`：幂等 ⇒ 可安全重放；
 * - `manual`：非幂等 / **未声明** ⇒ **禁止自动重放**，须人工确认或补偿。
 *
 * 边界（CS03）：外部审查建议的第三档「**可查询远端**」**本版不实现** —— 无任一内置工具声明了
 * 通用的"远端状态查询"能力（实现即投机扩展）；触发条件已登记于 spec §2。
 */
export type ToolRecoveryPolicy = 'retryable' | 'manual';

/**
 * 由「幂等性」推导恢复策略（**纯函数**；与 `shouldBlindRetryTool` 同源）。
 *
 * 未声明（MCP / 插件）⇒ `manual`（保守：无法证明幂等 ⇒ **不自动重放**）。
 */
export function resolveToolRecoveryPolicy(
  name: string,
  input?: Record<string, unknown>
): ToolRecoveryPolicy {
  return resolveToolEffect(name, input)?.idempotent === true
    ? 'retryable'
    : 'manual';
}

/**
 * 崩溃恢复后，对某工具调用（状态 `unknown`）**是否允许自动重放**。
 *
 * 仅幂等工具可自动重放；其余（含未声明）一律返回 `false` ⇒ 交由人工/补偿处理
 * （避免"数据库恢复正常但外部世界已重复操作"这一隐蔽错误）。
 */
export function canReplayAfterUnknown(
  name: string,
  input?: Record<string, unknown>
): boolean {
  return resolveToolRecoveryPolicy(name, input) === 'retryable';
}

/** 一次**已发生**的工具调用（判定「重试」所需的最小历史；由调用方提供） */
export interface PriorToolCall {
  toolName: string;
  arguments: Record<string, unknown>;
  /** 上次该调用的失败原因；缺省/空 ⇒ 视为成功 */
  error?: string;
}

/** 递归深比较（**键序无关**，数组按下标）—— 仅供本文件的参数比对，不引跨层工具 */
function deepEqualArgs(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    return a.every((v, i) => deepEqualArgs(v, (b as unknown[])[i]));
  }
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  if (ka.length !== kb.length) return false;
  return ka.every(
    (k, i) =>
      k === kb[i] &&
      deepEqualArgs(
        (a as Record<string, unknown>)[k],
        (b as Record<string, unknown>)[kb[i]]
      )
  );
}

/**
 * 是否为**非幂等工具的「重试」**（R07-3，2026-10-07）
 *
 * 与 `shouldBlindRetryTool()` 同源（同取 `resolveToolEffect`），区别是这里回答的是
 * **"这一次调用是不是在重放已失败的那一次"**，供执行前**主动分流**（升级为审批）使用。
 *
 * 判据（spec `non-idempotent-retry-approval.md` **D1**）：
 * **同工具名 + 同参数 + 上次失败** —— 精确表达"原样重放"，与「换参数再试」（合法）区分开。
 *
 * - 幂等（`shouldBlindRetryTool(name) === true`）⇒ **不是重试**（可自动重试）；
 * - **未声明**工具（MCP / 插件）⇒ 按 **D3** 保守纳入（与 `shouldBlindRetryTool` 同口径）；
 * - 历史由调用方提供（`toolResultRegistry.listBySession`）⇒ **纯函数、可单测**。
 */
export function isNonIdempotentRetry(
  name: string,
  args: Record<string, unknown>,
  history: readonly PriorToolCall[],
  options?: { declaredIdempotent?: boolean }
): boolean {
  if (options?.declaredIdempotent === true) return false; // 运行期治理声明幂等 ⇒ 允许自动重试
  if (shouldBlindRetryTool(name, args)) return false; // 幂等（含按 op 覆盖）⇒ 允许自动重试
  return history.some(
    (c) =>
      c.toolName === name &&
      Boolean(c.error) &&
      deepEqualArgs(c.arguments, args)
  );
}
