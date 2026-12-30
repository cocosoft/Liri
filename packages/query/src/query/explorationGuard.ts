// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * explorationGuard — 探索预算 / 探索疲劳 / 产出分类（纯函数，2026-12-11 从 `ReActLoop` 外移）
 *
 * 抽取理由：`ReActLoop.ts` 触到 R04-001 的 2000 行硬门禁；这些判定与循环状态机无关，
 * 且与 `loopGuard.ts`（轮签名熔断）同属"循环守卫"。本模块**不 import ReActLoop**，
 * 避免 `ReActLoop → explorationGuard → ReActLoop` 静态环（与 `loopGuard.ts` 同款约束）。
 */

import { checkCompoundReadOnly } from '@openliri/infra/security/compoundReadOnly';

/**
 * 外部内容获取/探索类工具（2026-09-01 P1）：no_progress 熔断时若最近轮次
 * 命中这些工具，判定"任务卡在外部内容获取"并给出可操作降级提示（提供正文/换源），
 * 而非冰冷报错。协议级工具名集合（与 TOOL_CATEGORIES 同类）。
 * P10：同时用于动态轮次扩容判定（ReActToolLoop 复用）。
 */
export const EXTERNAL_FETCH_TOOLS = new Set([
  'web_fetch',
  'web_search',
  // P1（2026-10-30）：`skill_view` / `skills_list` 并入 `skill`（op=view|list）⇒ 只保留真名
  'skill',
  'tool_search',
  // ⚠️ 2026-09-29（工具名漂移修复，台账 D-37）：原列 `'search_codebase'` —— 该名在本仓
  // **不存在**（CC 风格）⇒ 永不命中；按既定策略"无对应工具者**直接移除**、不臆造近义名"清理。
  // **开放问题（登记 D-39，未决）**：本集合语义是"外部内容获取 / 探索"，是否应把**本地检索**
  //（`grep`/`glob`，事实源 = `query/tool-constants.ts` 的 `SEARCH_TOOLS`）并入，属**设计判断**
  //（会改变探索预算与探索疲劳的判定口径）⇒ 本轮**未擅自加入**。
]);

/**
 * P14（2026-09-01）：探索预算 + 探索疲劳——信息收集型任务收敛保护。
 * 实测（session_mtj88709u6kj3uens7）：模型 50 轮全部花在搜索上（web_search 查询词
 * 微调、tool_search "todo"、skills_list），微调查询词绕过 no_progress 签名检测，
 * 44 万 token 无实质产出。方案 A 探索预算：累计探索达阈值强制整合；方案 B 探索疲劳：
 * 窗口内探索占比高且无产出型工具 → 先软提示，仍不收敛则硬熔断。
 */
export const EXPLORE_BUDGET = 14;
/**
 * R1（2026-12-08）：探索疲劳窗口 8 → 12、占比 5 → 8。
 *
 * 真机 `session_mxene16h360a2fef4b`：用户问的是"现在能不能推出去"这类**判断题**，
 * 模型需要跨多个模块取证；第 8 轮即被判"探索疲劳"并要求立即停止（5 次 steering），
 * 模型 thinking 明确写"但 steering 提示我已陷入探索疲劳……还需要确认一点关键事实"。
 * 窗口放宽后仍有 `EXPLORE_BUDGET`（外部 14 / 本地 60）与 `no_progress` 兜底。
 */
export const EXPLORE_FATIGUE_WINDOW = 12;
export const EXPLORE_FATIGUE_RATIO = 8;
/**
 * 2026-12-12（真机 `session_mxj8qy66e02e6b018f`）：疲劳判据由**轮数**改为**信息增量**。
 *
 * 旧口径把"这一轮用了探索类工具"直接计为疲劳轮 ⇒ 只要读的是**新文件**也会累加。
 * 该会话 11 个回合里 6 个（t2/t3/t8/t9/t10/t11）以 `exploration_fatigue` 收尾，
 * 每次都稳定切在 16–22 轮；按新判据回放这 6 个回合，**重复探索轮数为 0**
 * （每轮读的都是窗口内没出现过的文件/行段/查询）⇒ 全部属误伤，用户只能反复「继续」。
 *
 * 新口径：只有"本轮探索目标里**过半**在窗口内已出现过"才算一个疲劳轮；
 * 换文件、换行段（offset/limit）、换查询/命令都是**信息增量**，不计。
 * 空转仍有兜底：`LOCAL_EXPLORE_BUDGET` / `LOCAL_EXPLORE_FORCE_BUDGET` / `no_progress`。
 */
export const EXPLORE_REPEAT_ROUND_RATIO = 0.5;
/**
 * C9（2026-12-12）：**本地只读取证为主**的任务（代码复查类）用更长的窗口与更高的占比。
 *
 * 基线（本机 222 份 `events.jsonl`，915 个回合，脚本一次性只读扫描）：
 * - 实际 `exploration_fatigue` 终止 17 次，**全部**落在本地只读探索（`ext=0`，每回合
 *   16–25 轮 / 24–48 次本地读取），无一例来自外部抓取；
 * - 这些回合后的用户消息 14 条里多为「继续 / 再复查一下 / 请继续排查」 ⇒ 误伤信号；
 * - 按现行判据重放：本地为主的 525 个回合中 **176 个（33.5%）**会在第 12.6 轮被判疲劳，
 *   其中 **119 个（68%）在被判之后仍产出了写类结果**（说明当时并未空转）；
 * - 换成 20/14：触发降到 116（22.1%）、首次触发轮 21.1（提前量够了再收敛）。
 *
 * 为什么外部抓取**不**跟着放宽：外部失败多为反爬/来源不可达，换轮重试价值低且单轮成本高，
 * 短窗口仍是对的（见 `EXPLORE_FATIGUE_RECHECK_ROUNDS_EXTERNAL`）。
 *
 * ⚠️ 2026-12-12 起 `ratio` 计的是**重复探索轮**（目标已在窗口内出现过），不是任意探索轮 ——
 * 见 `EXPLORE_REPEAT_ROUND_RATIO`。上面的基线读数按旧口径统计，故触发率已进一步下降。
 */
export const EXPLORE_FATIGUE_WINDOW_LOCAL = 20;
export const EXPLORE_FATIGUE_RATIO_LOCAL = 14;
/** 观测窗口的物理上限（取两种画像的最大值；判定只看尾部 `profile.window` 条） */
export const EXPLORE_FATIGUE_WINDOW_MAX = Math.max(
  EXPLORE_FATIGUE_WINDOW,
  EXPLORE_FATIGUE_WINDOW_LOCAL
);

/** 疲劳判据画像（窗口长度 + 需要的探索轮数） */
export interface FatigueProfile {
  window: number;
  ratio: number;
}

/**
 * 按**探索构成**选疲劳画像（与 `resolveFatigueRecheckRounds` 同一口径与设计语言）。
 *
 * 外部抓取过半 ⇒ 12/8（成本高、换轮价值低）；否则（本地取证为主 / 混合）⇒ 20/14。
 * 计数取 **run 累计值**（含本轮）：随 run 推进单调变化，不引入额外 run 级状态。
 */
export function resolveFatigueProfile(input: {
  externalExploreCalls: number;
  localExploreCalls: number;
}): FatigueProfile {
  const total = input.externalExploreCalls + input.localExploreCalls;
  return total > 0 && input.externalExploreCalls * 2 > total
    ? { window: EXPLORE_FATIGUE_WINDOW, ratio: EXPLORE_FATIGUE_RATIO }
    : {
        window: EXPLORE_FATIGUE_WINDOW_LOCAL,
        ratio: EXPLORE_FATIGUE_RATIO_LOCAL,
      };
}
/**
 * 2026-12-11（复查方案：软提示后的**快速复核**）—— 授权探索疲劳软提示后，再给模型
 * 这么多轮机会；仍全是探索、且无任何落盘产出/实质结论 ⇒ 直接强制收敛。
 *
 * 为什么不再"清空窗口重新积满 12 轮"：旧实现在软提示时把窗口清零，于是硬收敛必须
 * 再等 `EXPLORE_FATIGUE_WINDOW` 轮（12 + 12 ≈ 第 24 轮）——而软提示**已经明确要求**
 * "先给阶段性结论、只补关键缺口"。再看 12 轮不是"给空间"，是机械等待：真机
 * `session_mxhtsz9ea02caf5fca` 每轮都稳定停在第 24 轮，用户读到的是"跑了很久才停"。
 *
 * 为什么是 4 轮：至少留出"写结论 / 落盘产物"的一次完整机会（一次 reason + act 轮），
 * 再多 3 轮用于换检索角度；低于此值会在模型刚收到提示、尚未响应时就被收尾。
 */
export const EXPLORE_FATIGUE_RECHECK_ROUNDS = 4;
/**
 * 2026-12-11：**外部抓取为主**的任务复核轮数（比默认更短）。
 *
 * 判据：外部抓取（`web_fetch` / `web_search` / `skill` / `tool_search`）占本轮探索调用
 * **过半** ⇒ 复核 3 轮。理由：外部抓取失败多为反爬/来源不可达，**换轮次重试价值低**，
 * 而每次等待成本高（网络 + 大正文）；反例是本地只读检索（`grep`/`file_read`），
 * 换角度、换分页往往真能拿到信息，所以保留默认 4 轮。
 */
export const EXPLORE_FATIGUE_RECHECK_ROUNDS_EXTERNAL = 3;

/** 探索预算软提示文案（**唯一来源**；宿主只负责入队与日志，禁再写第二份字符串） */
export function buildExploreBudgetSteering(): string {
  return (
    '探索预算已达上限：你已调用大量搜索/浏览/技能加载类工具。请立即停止搜索，' +
    '基于已有搜索结果整合输出（总结/回答/报告），不要再调用任何搜索类工具。' +
    '若仍有未完成探索项：请用 todo_write 落成清晰待办（写明已查范围与具体缺口），' +
    '在回答中输出结构化缺口清单，并明确询问用户是否追加预算后继续检索；' +
    '不要静默丢弃未验证项，也不要把缺口伪装成已确认结论。'
  );
}

/** #2632：探索预算触顶时的结构化缺口摘要（供日志/收尾/事件回放） */
export interface ExploreBudgetGapSummary {
  iteration: number;
  exploreCalls: number;
  externalExploreCalls: number;
  localExploreCalls: number;
  pendingItems: string[];
  options: ['continue_with_extra_budget', 'accept_partial_result'];
}

export function buildExploreBudgetGapSummary(input: {
  iteration: number;
  exploreCalls: number;
  externalExploreCalls: number;
  localExploreCalls: number;
  pendingItems?: readonly string[];
}): ExploreBudgetGapSummary {
  return {
    iteration: input.iteration,
    exploreCalls: input.exploreCalls,
    externalExploreCalls: input.externalExploreCalls,
    localExploreCalls: input.localExploreCalls,
    pendingItems: [...(input.pendingItems ?? [])],
    options: ['continue_with_extra_budget', 'accept_partial_result'],
  };
}

/** 探索疲劳软提示文案（`recheckLimit` 由 `resolveFatigueRecheckRounds` 决定） */
export function buildExploreFatigueSteering(recheckLimit: number): string {
  return (
    '收敛提示：最近多轮在**反复检索同一批目标**（同样的文件/行段/查询/命令）且尚未落盘产出。' +
    '请先输出一段**阶段性结论**（已核实的事实 + 仍未验证的项），再决定是否继续；' +
    '若要继续，只补关键缺口，不要重新铺开检索。信息确实不足时再向用户确认。' +
    `（若继续这种重复检索，最多再给 ${recheckLimit} 轮就会强制收尾。）`
  );
}

/** 一轮探索的观测样本（窗口元素）：本轮是否探索 + 本轮命中的目标键 */
export interface ExploreRoundSample {
  /** 本轮是否计入探索（有探索调用，且未给出实质结论） */
  explore: boolean;
  /** 本轮探索的目标键（去重；空 = 目标不可识别，不计入重复） */
  targets: string[];
}

/** 目标键归一化：允许数字参数（`offset`/`limit` 是 number）；去首尾空白 + 折叠空白 */
function normalizeTarget(value: unknown): string {
  if (typeof value === 'number') return String(value);
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
}

/**
 * 探索调用的「目标键」—— **信息增量**判据的输入（同键 = 已经查过的东西）。
 *
 * 取键口径与 `app/src/chat/services/readFileAnchor`（已读锚定）一致：文件读 = 路径，
 * 检索 = 路径 + 模式；差异在于这里把 `offset`/`limit` 也纳入键——同一文件换行段重读是
 * **增量阅读**，不是重复。只读 shell 用命令文本（折叠空白）作键。
 *
 * 目标不可识别 ⇒ `null`（该调用不计入重复：宁可不判，预算与 `no_progress` 仍是兜底）。
 */
export function buildExploreTargetKey(tc: GuardToolCall): string | null {
  const input = tc.input ?? {};
  switch (tc.name) {
    case 'file_read':
    case 'read_file': {
      const file = normalizeTarget(input.file_path ?? input.path);
      if (!file) return null;
      return `file:${file}:${normalizeTarget(input.offset)}:${normalizeTarget(
        input.limit
      )}`;
    }
    case 'grep': {
      const pattern = normalizeTarget(input.pattern);
      if (!pattern) return null;
      return `grep:${pattern}:${normalizeTarget(
        input.searchPath ?? input.path ?? input.include
      )}`;
    }
    case 'glob': {
      const pattern = normalizeTarget(input.pattern);
      if (!pattern) return null;
      return `glob:${pattern}:${normalizeTarget(input.searchPath ?? input.path)}`;
    }
    case 'bash':
    case 'BashTool': {
      const command = normalizeTarget(input.command);
      return command ? `bash:${command}` : null;
    }
    case 'web_fetch': {
      const url = normalizeTarget(input.url);
      return url ? `fetch:${url}` : null;
    }
    case 'web_search': {
      const query = normalizeTarget(input.query ?? input.q);
      return query ? `search:${query}` : null;
    }
    case 'skill': {
      const name = normalizeTarget(input.name ?? input.skill ?? input.op);
      return name ? `skill:${name}` : null;
    }
    case 'tool_search': {
      const query = normalizeTarget(input.query ?? input.select);
      return query ? `tool:${query}` : null;
    }
    default:
      return null;
  }
}

/**
 * 窗口内**重复探索轮**计数（信息增量判据的唯一判定点）。
 *
 * 逐轮推进"已见目标"集合：本轮目标里出现过半已在集合里 ⇒ 记一个疲劳轮；
 * 否则视为拿到了新信息（新文件 / 新行段 / 新查询 / 新命令）。
 * 目标不可识别的轮次**不计数**（见 `buildExploreTargetKey`）。
 */
export function countRepeatedExploreRounds(
  window: readonly ExploreRoundSample[]
): number {
  const seen = new Set<string>();
  let repeated = 0;
  for (const sample of window) {
    if (!sample.explore || sample.targets.length === 0) continue;
    const hit = sample.targets.filter((target) => seen.has(target)).length;
    for (const target of sample.targets) seen.add(target);
    if (hit / sample.targets.length >= EXPLORE_REPEAT_ROUND_RATIO)
      repeated += 1;
  }
  return repeated;
}

/**
 * 每轮 act 后的探索观测（2026-12-11 从 `ReActLoop` 外移）：推进窗口 → 判疲劳 → 累计复核轮数。
 *
 * 就地推进 `window`（宿主持有的 run 级数组，**按物理上限保留**，判定只看尾部
 * `profile.window` 条 —— 画像按 run 内的探索构成解析，见 `resolveFatigueProfile`）。
 * 复核轮数在**判定前**累计，使"提示后第 N 轮"精确等于第 N 次复核；本轮有落盘产出 /
 * 给了实质结论 / 不再探索 ⇒ 视为已按提示收手，归零。
 *
 * 2026-12-12：`fatigueRounds` 的语义改为**窗口内重复探索轮数**（见 `countRepeatedExploreRounds`），
 * 不再是"探索轮数"。
 */
export function observeExploreRound(input: {
  window: ExploreRoundSample[];
  profile: FatigueProfile;
  /** 本轮**探索类**工具调用（调用方已按 `isExploreCall` 过滤） */
  roundExploreCalls: readonly GuardToolCall[];
  roundHasProductive: boolean;
  roundHasSubstantiveText: boolean;
  fatiguePrompted: boolean;
  recheck: number;
}): { fatigueRounds: number; fatigue: boolean; recheck: number } {
  const targets: string[] = [];
  for (const call of input.roundExploreCalls) {
    const key = buildExploreTargetKey(call);
    if (key !== null && !targets.includes(key)) targets.push(key);
  }
  input.window.push({
    explore:
      !input.roundHasSubstantiveText && input.roundExploreCalls.length > 0,
    targets,
  });
  if (input.window.length > EXPLORE_FATIGUE_WINDOW_MAX) input.window.shift();
  const recent = input.window.slice(-input.profile.window);
  const fatigueRounds = countRepeatedExploreRounds(recent);
  const fatigue = isExploreFatigue({
    exploreWindow: recent,
    fatigueRounds,
    roundHasProductive: input.roundHasProductive,
    roundHasSubstantiveText: input.roundHasSubstantiveText,
    window: input.profile.window,
    ratio: input.profile.ratio,
  });
  const stoppedExploring =
    input.roundHasProductive ||
    input.roundHasSubstantiveText ||
    input.roundExploreCalls.length === 0;
  const recheck = input.fatiguePrompted
    ? stoppedExploring
      ? 0
      : input.recheck + 1
    : input.recheck;
  return { fatigueRounds, fatigue, recheck };
}

/**
 * 按探索构成选复核轮数（纯函数，导出供门禁用例）。
 *
 * `external + local === 0`（无探索计数，理论上不会发生在疲劳提示点）⇒ 默认值。
 */
export function resolveFatigueRecheckRounds(input: {
  externalExploreCalls: number;
  localExploreCalls: number;
}): number {
  const total = input.externalExploreCalls + input.localExploreCalls;
  if (total <= 0) return EXPLORE_FATIGUE_RECHECK_ROUNDS;
  return input.externalExploreCalls * 2 > total
    ? EXPLORE_FATIGUE_RECHECK_ROUNDS_EXTERNAL
    : EXPLORE_FATIGUE_RECHECK_ROUNDS;
}
/** R1：本轮已产出"实质性文字结论"的判定阈值（字符） */
export const SUBSTANTIVE_TEXT_MIN_CHARS = 200;
/**
 * 2026-12-07（会话 `session_mxd9pwvi7a66313739`）：**本地检索**同样计入探索预算。
 *
 * 旧口径只统计 `EXTERNAL_FETCH_TOOLS`（web / skill / tool_search），而该会话 713 次工具调用中
 * `file_read` 256 / `grep` 174 / 只读 `bash` 222 —— 全部落在预算之外 ⇒ 探索预算与疲劳从未生效。
 * 本地检索阈值高于外部（60 次），避免正常的长代码库阅读被误判。
 */
export const LOCAL_EXPLORE_TOOLS = new Set([
  'file_read',
  'read_file',
  'grep',
  'glob',
]);
export const LOCAL_EXPLORE_BUDGET = 60;
/** 本地探索累计到此值 ⇒ 请求强制收敛（两倍阈值，给出一次软提示的机会）。 */
export const LOCAL_EXPLORE_FORCE_BUDGET = 120;

/** 产出型工具（写操作/任务落地）——探索疲劳判定中"无产出"的对照 */
export const PRODUCTIVE_TOOLS = new Set([
  'knowledge_save',
  'knowledge_write',
  'knowledge_import',
  'file_write',
  'FileWriteTool',
  'write_file',
  'file_edit',
  'FileEditTool',
  'edit_file',
  // `bash` / `BashTool` 不再无条件算产出：只读 shell（dir/where/findstr…）属探索，
  // 由 `isProductiveCall()` 按命令内容判定（2026-12-07）。
  // P1（2026-10-30）：`cron_create` 并入 `cron`（op=create 为写分支）
  'cron',
  'CronCreateTool',
]);
// 2026-12-10（真机 `session_mxhlesj1a944eadb81`）：`todo_write` **不**直接算产出
// （防"刷 todo"绕过疲劳守卫）；改用**弱信号** —— completed 数较上次增加才算进展。
// 见 `countCompletedTodos()` 与 run 内的 `todoAdvanced`。

/** 工具调用最小结构面（避免本模块 import `ReActLoop` 形成静态环） */
export interface GuardToolCall {
  name: string;
  input?: Record<string, unknown>;
}

/** `todo_write` 载荷里 `status==='completed'` 的条目数（弱产出信号；非法载荷 ⇒ 0） */
export function countCompletedTodos(tc: GuardToolCall): number {
  const todos = (tc.input as { todos?: unknown } | undefined)?.todos;
  if (!Array.isArray(todos)) return 0;
  return todos.filter(
    (item) =>
      typeof item === 'object' &&
      item !== null &&
      (item as { status?: unknown }).status === 'completed'
  ).length;
}

/** 只读 shell 判定：复用 Bash 安全层（命令名 / 复合结构同一口径）。 */
function isReadOnlyShellCall(tc: GuardToolCall): boolean {
  const command = tc.input?.command;
  if (typeof command !== 'string' || command.trim().length === 0) return false;
  return checkCompoundReadOnly(command).allowed;
}

/** 本地探索：文件读 / 检索 / 列目录，以及**只读** shell。 */
export function isLocalExploreCall(tc: GuardToolCall): boolean {
  if (LOCAL_EXPLORE_TOOLS.has(tc.name)) return true;
  if (tc.name === 'bash' || tc.name === 'BashTool')
    return isReadOnlyShellCall(tc);
  return false;
}

/** 导出仅供门禁用例断言（防"本地检索不计预算 / 只读 bash 算产出"回归）。 */
export function isExploreCall(tc: GuardToolCall): boolean {
  return EXTERNAL_FETCH_TOOLS.has(tc.name) || isLocalExploreCall(tc);
}

/** 产出型判定：只读 bash 不算产出（2026-12-07）。导出仅供门禁用例断言。 */
export function isProductiveCall(tc: GuardToolCall): boolean {
  if (tc.name === 'bash' || tc.name === 'BashTool')
    return !isReadOnlyShellCall(tc);
  return PRODUCTIVE_TOOLS.has(tc.name);
}

/**
 * R1（2026-12-08）：探索疲劳判定（纯函数，导出供门禁用例）。
 *
 * 与旧内联式的唯一差异：本轮已产出**实质性文字结论**（≥200 字）时不算疲劳 ——
 * "给出阶段结论"本身就是进展，不能因为没写文件就判定"无任何实质产出"。
 *
 * C9（2026-12-12）：`window` / `ratio` 可覆盖（缺省沿用 12/8）—— 由
 * `resolveFatigueProfile` 按 run 的探索构成给出（本地取证为主 ⇒ 20/14）。
 * 2026-12-12：`fatigueRounds` 由 `countRepeatedExploreRounds` 给出（**重复**轮数，非任意探索轮）。
 */
export function isExploreFatigue(input: {
  exploreWindow: readonly ExploreRoundSample[];
  fatigueRounds: number;
  roundHasProductive: boolean;
  roundHasSubstantiveText: boolean;
  window?: number;
  ratio?: number;
}): boolean {
  if (input.roundHasSubstantiveText) return false;
  return (
    input.exploreWindow.length >= (input.window ?? EXPLORE_FATIGUE_WINDOW) &&
    input.fatigueRounds >= (input.ratio ?? EXPLORE_FATIGUE_RATIO) &&
    !input.roundHasProductive
  );
}
