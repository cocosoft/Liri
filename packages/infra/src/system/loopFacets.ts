/**
 * 循环语义 facet（P1-1，2026-12-10）
 *
 * 方案：`dev_docs/20261210/循环语义治理-下一步工作计划.md` §4 P1。
 *
 * 背景：`TerminationReason`（packages/query）有 22 个值，而 `loop_runs` 只有 8 个粗桶，
 * 旧映射把 13 个值统一塌陷成 `loop_error`（审批挂起、任务未收尾都被记为失败）。
 * 包边界又不允许 infra import query（反向依赖）⇒ 在 infra 建一张**纯数据表**，
 * 由 query 侧的测试反向穷尽校验（`app/tests/infra/loopSemanticsCoverage.test.ts`）。
 *
 * 口径：
 * - `outcome` 是**精确语义**（success / incomplete / paused / failed / aborted）；
 * - `bucket` 是**粗桶**（`loop_runs.stop_reason`，用于聚合与兼容）；
 * - 未登记原因（含 `undefined` / `''`）一律落 `loop_unclassified` 且 `unclassified: true`，
 *   聚合侧单独计数 —— 不再混入 `loop_error`（否则缺陷永远数不出来）。
 *
 * 纪律：本表只做「原因 → 语义」的纯映射，不读库、不写事件、不依赖运行态。
 *
 * 分工（P4）：`loop_runs` 记**结果语义**（本文件提供 facet）；`loopShadow` 记
 * 「若没拦会执行什么」的**决策依据**，两表共用 `LoopType` / `LoopTriggerKind`。
 */
import type { LoopStopReason } from './loopRuns';

/** 未分类桶（`loop_runs.stop_reason` 的第 10 个取值；2026-12-11 新增 `loop_converged` 后顺序后移） */
export const LOOP_UNCLASSIFIED_STOP_REASON = 'loop_unclassified' as const;

/** 精确语义（facet 主维度） */
export const LOOP_OUTCOMES = [
  'success',
  'incomplete',
  'paused',
  'failed',
  'aborted',
] as const;
export type LoopOutcome = (typeof LOOP_OUTCOMES)[number];

/**
 * 失败语义的**规范常量**（2026-12-11）。
 *
 * 供消费方比较 facet 结果时引用，避免在别的文件裸写 `=== 'failed'`
 * （状态字面量棘轮 `lint:state-ratchet` 把裸状态词视为需报备的新出现点）。
 */
export const LOOP_OUTCOME_FAILED: LoopOutcome = 'failed';

/**
 * 成功语义的**规范常量**（2026-12-11，P1-C4 同批）。
 *
 * 只有「正常完成」的轮次才可能以 `tool_use` 收尾（provider 末次响应仍带 tool_calls）；
 * 消费方（`terminationOutput.resolveTurnDisposition`）引用本常量比较，不裸写状态词。
 */
export const LOOP_OUTCOME_SUCCESS: LoopOutcome = 'success';

/**
 * 中止语义的**规范常量**（2026-12-11，与 `LOOP_OUTCOME_FAILED` 同批）。
 *
 * `turn/end.finishReason` 的两条写入路径（流式 `ChatStreamFinalize` / 非流式 TAOR 的
 * `resolveTurnFinishReason`）都靠它判定「用户/系统中止 ⇒ `canceled`」，
 * 避免各自裸写 `=== 'aborted'` 而漏掉 `system_aborted`。
 */
export const LOOP_OUTCOME_ABORTED: LoopOutcome = 'aborted';

/**
 * 「未达成目标」的结果语义集合（2026-12-11）。
 *
 * `success` 之外的四种里，`paused` **不算**未收敛 —— 审批挂起 / 验证升级 / 环境阻塞 /
 * 让出 turn 各有自己的通道（等批准、等人修环境、等子代理结算），把它们计入"未收敛"
 * 会让步骤重跑或误判失败。
 *
 * 其余三种（failed / aborted / incomplete）都意味着"这一轮没把目标做完"⇒ 步骤不得记为完成。
 * 消费方（如 LRO 的 `isNonConvergedTermination`）应引用本集合，**不要**再手工维护一份
 * 原因清单（历史上每漏一个原因就复现一次"假完成"）。
 */
export const LOOP_OUTCOMES_NOT_CONVERGED: ReadonlySet<LoopOutcome> = new Set([
  'failed',
  'aborted',
  'incomplete',
]);

/** 一次循环结束的语义面（不新增数据库列，P1 只用于写入时派生与读取时解释） */
export interface LoopFacet {
  outcome: LoopOutcome;
  /** 是否可在**同一循环**内续跑（不重做已完成工作） */
  resumable: boolean;
  /** 是否需要人介入才能继续（审批 / 环境修复 / 验证器无法判定） */
  needsHuman: boolean;
  /** 粗桶：落 `loop_runs.stop_reason` */
  bucket: LoopStopReason;
  /** 未登记原因的显式标记（聚合可数，不冒充已知失败） */
  unclassified?: boolean;
}

/**
 * 25 个 `TerminationReason` → facet。
 *
 * 每行注明产出点（2026-12-11 核对），新增原因必须同时补本表 **和** 覆盖率测试；
 * `bucket` 允许比 `outcome` 粗，但**不得把"主动收敛"记进失败桶**（本会话暴露的塌陷）。
 */
export const LOOP_FACET_BY_TERMINATION_REASON: Readonly<
  Record<string, LoopFacet>
> = {
  // ReActLoop.ts:934-980 getTerminationReason
  completed: {
    outcome: 'success',
    resumable: false,
    needsHuman: false,
    bucket: 'loop_completed',
  },
  // TAORLoop.ts:469 / 520 —— 未捕获异常收口
  error: {
    outcome: 'failed',
    resumable: false,
    needsHuman: false,
    bucket: 'loop_error',
  },
  // ReActLoop.ts:1407 —— 推理阶段异常
  reasoning_error: {
    outcome: 'failed',
    resumable: false,
    needsHuman: false,
    bucket: 'loop_error',
  },
  // ReActLoop.ts:1685-1717 —— 重复轮次硬熔断（纠偏额度已用完）
  //
  // 2026-12-11（C3 口径统一）：**主动熔断不是失败**。产出点明确「主动停下以免空转」、
  // 不 yield error 事件、收尾文案给出三条出路（指文件 / 换问法 / 换排查方式）；
  // 会话状态自 2026-11-25 真机复盘起已是 `paused`（可续）。此前本表记 `failed` + `loop_error`
  // ⇒ `decideTurnEnd` 判 `turn/end=error`、看板计失败，与 paused 徽标自相矛盾。
  // 与 `exploration_fatigue` 同族（守卫主动收尾）⇒ 同档 `incomplete` + `loop_converged`。
  // 注：Goal 的"无进展计数"走 `mapTerminationToGoalReason`（按原因码），不读本表 ⇒ 不受影响。
  no_progress: {
    outcome: 'incomplete',
    resumable: true,
    needsHuman: false,
    bucket: 'loop_converged',
  },
  // ReActLoop.ts:1738 —— 探索疲劳后强制收敛：交付已有摘要即止，属未完成而非失败
  exploration_fatigue: {
    outcome: 'incomplete',
    resumable: true,
    needsHuman: false,
    // 2026-12-11（会话 `session_mxhtsz9ea02caf5fca`）：**收敛不再借 loop_error**——
    // 下游看板若只读 `loop_runs.stop_reason`，旧桶会把"主动收敛"计成失败。
    bucket: 'loop_converged',
  },
  // ReActLoop.ts:1019-1026 —— 探索预算二次触顶的强制收敛（2026-12-11 新增原因码）
  explore_budget_exhausted: {
    outcome: 'incomplete',
    resumable: true,
    needsHuman: false,
    bucket: 'loop_converged',
  },
  // ReActLoop.ts:1067-1080 —— 重读守卫收敛（同一资源反复读取，2026-12-11 新增原因码）
  read_reexplore: {
    outcome: 'incomplete',
    resumable: true,
    needsHuman: false,
    bucket: 'loop_converged',
  },
  // ReActLoop.ts:1765 / TAORLoop.ts:1200 —— 连续无效轮熔断
  circuit_breaker: {
    outcome: 'failed',
    resumable: false,
    needsHuman: false,
    bucket: 'loop_error',
  },
  // ReActLoop.ts:1757 —— 权限拒绝 / 安全拦截 / 能力未就绪：需人修复环境
  environment_blocked: {
    outcome: 'paused',
    resumable: true,
    needsHuman: true,
    bucket: 'loop_environment_blocked',
  },
  // ReActLoop.ts:1791 —— 骨架内部异常
  internal_error: {
    outcome: 'failed',
    resumable: false,
    needsHuman: false,
    bucket: 'loop_error',
  },
  // TAORLoop.ts:852 / 1759 / 1843 —— 用户主动中止
  aborted: {
    outcome: 'aborted',
    resumable: true,
    needsHuman: false,
    bucket: 'loop_aborted',
  },
  // ReActLoop.ts:938 —— abortSource === 'system'（断线 / 生命周期中止）
  system_aborted: {
    outcome: 'aborted',
    resumable: true,
    needsHuman: false,
    bucket: 'loop_aborted',
  },
  // ReActLoop.ts:969-974 / TAORLoop.ts:1765 / 1810 —— 迭代上限或截断
  max_turns: {
    outcome: 'incomplete',
    resumable: true,
    needsHuman: false,
    bucket: 'loop_max_turns',
  },
  // ReActLoop.ts:956 / TAORLoop.ts:1110 / 1772
  budget_exhausted: {
    outcome: 'incomplete',
    resumable: true,
    needsHuman: false,
    bucket: 'loop_budget_exhausted',
  },
  // TAORLoop.ts:943 —— 验证器 ESCALATE：无法确定修改正确性，需人工判断
  verifier_escalate: {
    outcome: 'paused',
    resumable: true,
    needsHuman: true,
    bucket: 'loop_blocked',
  },
  // TAORLoop.ts:1204-1210 —— 收益递减（按日预算 / 词元进度判定）⇒ 预算类
  diminishing_returns: {
    outcome: 'incomplete',
    resumable: true,
    needsHuman: false,
    bucket: 'loop_budget_exhausted',
  },
  // ReActLoop.ts:975 isLoopDetectedReason()
  loop_detected: {
    outcome: 'failed',
    resumable: false,
    needsHuman: false,
    bucket: 'loop_error',
  },
  // ReActLoop.ts:959 —— 超时必须先于 completed 判别
  timeout: {
    outcome: 'incomplete',
    resumable: true,
    needsHuman: false,
    bucket: 'loop_timeout',
  },
  // ReActLoop.ts:961 —— 上下文压缩失败（下一回合可重试压缩）
  compaction_failed: {
    outcome: 'failed',
    resumable: true,
    needsHuman: false,
    bucket: 'loop_error',
  },
  // ReActLoop.ts:964 —— 工具已提交审批、本回合主动收尾（批准后自动续跑）
  awaiting_approval: {
    outcome: 'paused',
    resumable: true,
    needsHuman: true,
    bucket: 'loop_blocked',
  },
  // ReActLoop.ts:967 —— N-13：输出预算被推理耗尽
  output_budget_exhausted: {
    outcome: 'incomplete',
    resumable: true,
    needsHuman: false,
    bucket: 'loop_budget_exhausted',
  },
  // ReActLoop.ts:979 —— 终稿完整但任务清单仍有未收尾项
  todo_unfinished: {
    outcome: 'incomplete',
    resumable: true,
    needsHuman: false,
    bucket: 'loop_blocked',
  },
  // TAORLoop.ts:587 —— 连续无工具调用（守卫命中）
  no_tool_call: {
    outcome: 'failed',
    resumable: false,
    needsHuman: false,
    bucket: 'loop_error',
  },
  // TAORLoop.ts:695 —— 同一文件 IO 重复（守卫命中）
  io_loop: {
    outcome: 'failed',
    resumable: false,
    needsHuman: false,
    bucket: 'loop_error',
  },
  // ReActLoop.ts:1067 —— sessions_yield 让出 turn，等待子代理结算后续跑（2026-12-11）
  // 既非完成也非失败：此前无判别分支 ⇒ 被折叠成 completed（台账把"暂停可续"记成成功）。
  yielded: {
    outcome: 'paused',
    resumable: true,
    needsHuman: false,
    bucket: 'loop_blocked',
  },
};

/**
 * 非 ReAct 循环的**本地原因** → facet（P4，2026-12-10）。
 *
 * 为什么单列一张表：上面 22 键表是 query `TerminationReason` 的**精确契约**
 * （覆盖率测试断言键集相等，不能掺入别的词汇）；而 stage / dream / adaptation
 * 有自己的终态词汇（`stage_awaiting_approval` / `skipped` / `partial` …）。
 * 只按桶反推会把「阶段等审批」记成失败 —— 本地原因提供精确覆盖，未知值仍走 unclassified。
 */
/** 本地/共享原因字面量（供写入侧引用，避免裸状态词散落到新的扫描点） */
export const LOOP_REASON_COMPLETED = 'completed' as const;
export const LOOP_REASON_SKIPPED = 'skipped' as const;

export const LOOP_FACET_BY_LOCAL_REASON: Readonly<Record<string, LoopFacet>> = {
  // 2026-12-15（P0-6）：审批卡 TTL 过期 ⇒ 挂起轮以「系统结案」收尾（不可续跑，非未分类失败）
  approval_expired: {
    outcome: 'aborted',
    resumable: false,
    needsHuman: false,
    bucket: 'loop_aborted',
  },
  // 2026-12-15（P0-4 / B14）：审批已通过但续跑未发生 ⇒ 历史孤儿按未执行结案
  approval_not_resumed: {
    outcome: 'aborted',
    resumable: false,
    needsHuman: false,
    bucket: 'loop_aborted',
  },
  // 2026-12-15（P0-1 / B15）：普通用户输入取代未闭合/挂起轮 ⇒ 旧轮按中止收口
  superseded_by_user_input: {
    outcome: 'aborted',
    resumable: false,
    needsHuman: false,
    bucket: 'loop_aborted',
  },
  // 2026-12-30（#2622）：PDCA 自动接管收口未闭合父轮 —— 父轮已完整输出正文，
  // 属正常收尾（非用户中止、非失败），仅由内部接管开启新轮。
  superseded_by_auto_takeover: {
    outcome: 'success',
    resumable: false,
    needsHuman: false,
    bucket: 'loop_completed',
  },
  // StageOrchestrator：StageChainPhase（必须覆盖全部成员；见 app 侧穷尽守卫测试）
  stage_awaiting_approval: {
    outcome: 'paused',
    resumable: true,
    needsHuman: true,
    bucket: 'loop_blocked',
  },
  // 阶段链正常失败（子 PDCA failed / 预算 terminate）；此前漏登记 ⇒ 被记成 unclassified
  failed: {
    outcome: 'failed',
    resumable: false,
    needsHuman: false,
    bucket: 'loop_error',
  },
  // 阶段链的孤儿扫描/审批过期收口（阶段侧词汇是 `abort`，与 ReAct 的 `aborted` 同义）
  abort: {
    outcome: 'aborted',
    resumable: true,
    needsHuman: false,
    bucket: 'loop_aborted',
  },
  // 'running' 不应作为收尾相位；如实按「未完成」记，**不冒充失败**
  //（2026-12-11 订正：旧桶 loop_error 与下方注释自相矛盾，聚合把它计成失败）。
  running: {
    outcome: 'incomplete',
    resumable: true,
    needsHuman: false,
    bucket: 'loop_blocked',
  },
  // Dream / Adaptation：跳过与部分完成（并非真失败）
  skipped: {
    outcome: 'incomplete',
    resumable: true,
    needsHuman: false,
    bucket: 'loop_blocked',
  },
  // 2026-12-11 订正：部分完成不是失败（旧桶 loop_error 会让看板把它计成失败）。
  partial: {
    outcome: 'incomplete',
    resumable: true,
    needsHuman: false,
    bucket: 'loop_blocked',
  },
  // 空输出收尾（本轮无可见正文；`terminationOutput` 的 `empty_output`）——
  // 收尾文案就是"直接回复「继续」即可"，可续、不是失败。
  // 2026-12-11（P1-C4 归一）：此前未登记 ⇒ 落 unclassified（failed），
  // `turn/end` 记 `error` 而会话状态记 `paused`，同一条原因两个面相矛盾。
  empty_output: {
    outcome: 'incomplete',
    resumable: true,
    needsHuman: false,
    bucket: 'loop_blocked',
  },
};

/**
 * 10 个粗桶的默认 facet（2026-12-11 新增 `loop_converged`）。
 *
 * 用途：① 直接写桶的调用方（cron / dream / adaptation / PDCA 等）没有原始终止原因时兜底；
 * ② 读取历史行（P1 之前只存了桶）时给出**能确定的那部分**语义。
 * 注意：`loop_blocked` 同时承载「跳过未执行」与「审批挂起」，读侧无法区分 ——
 * 精确语义必须在写入时由 `terminationReason` 决定。
 */
export const LOOP_FACET_BY_STOP_REASON: Readonly<
  Record<LoopStopReason, LoopFacet>
> = {
  loop_completed: {
    outcome: 'success',
    resumable: false,
    needsHuman: false,
    bucket: 'loop_completed',
  },
  loop_max_turns: {
    outcome: 'incomplete',
    resumable: true,
    needsHuman: false,
    bucket: 'loop_max_turns',
  },
  loop_budget_exhausted: {
    outcome: 'incomplete',
    resumable: true,
    needsHuman: false,
    bucket: 'loop_budget_exhausted',
  },
  loop_aborted: {
    outcome: 'aborted',
    resumable: true,
    needsHuman: false,
    bucket: 'loop_aborted',
  },
  loop_timeout: {
    outcome: 'incomplete',
    resumable: true,
    needsHuman: false,
    bucket: 'loop_timeout',
  },
  loop_environment_blocked: {
    outcome: 'paused',
    resumable: true,
    needsHuman: true,
    bucket: 'loop_environment_blocked',
  },
  // 跳过 / 冻结 / 验证升级等：未执行完但可再来，不是失败
  loop_blocked: {
    outcome: 'incomplete',
    resumable: true,
    needsHuman: false,
    bucket: 'loop_blocked',
  },
  // 2026-12-11：强制收敛（探索疲劳 / 探索预算触顶）——未完成但可续，不冒充失败
  loop_converged: {
    outcome: 'incomplete',
    resumable: true,
    needsHuman: false,
    bucket: 'loop_converged',
  },
  loop_error: {
    outcome: 'failed',
    resumable: false,
    needsHuman: false,
    bucket: 'loop_error',
  },
  loop_unclassified: {
    outcome: 'failed',
    resumable: false,
    needsHuman: false,
    bucket: LOOP_UNCLASSIFIED_STOP_REASON,
    unclassified: true,
  },
};

/** 原始终止原因 → facet；未登记 / 空值 ⇒ 未分类（可数，不冒充 loop_error） */
export function facetForTerminationReason(
  reason: string | undefined
): LoopFacet {
  if (!reason) return LOOP_FACET_BY_STOP_REASON.loop_unclassified;
  return (
    LOOP_FACET_BY_TERMINATION_REASON[reason] ??
    LOOP_FACET_BY_LOCAL_REASON[reason] ??
    LOOP_FACET_BY_STOP_REASON.loop_unclassified
  );
}

/**
 * 粗桶 → 默认 facet（历史行 / 直接写桶的调用方）。
 *
 * 入参用 `string`：`loop_runs.stop_reason` 无 CHECK 约束，读侧可能拿到枚举外的脏值，
 * 签名如实反映「这里要接脏值」，不假装 `LoopStopReason` 能覆盖运行时。
 */
export function facetForStopReason(reason: string): LoopFacet {
  return (
    LOOP_FACET_BY_STOP_REASON[reason as LoopStopReason] ??
    LOOP_FACET_BY_STOP_REASON.loop_unclassified
  );
}
