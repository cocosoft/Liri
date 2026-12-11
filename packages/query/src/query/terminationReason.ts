// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 终止原因词汇表与收敛原因闭集（2026-12-11 从 `ReActLoop` 外移，守 R04-001 行数上限）
 *
 * **为什么独立**：`TerminationReason` 是骨架/TAOR/子代理/台账/facet/前端共用的**公开契约**，
 * 与循环执行机制无关；把它（连同 130 行逐值注释）放在 2000 行的 `ReActLoop.ts` 里，
 * 既挤压实现空间，也让"改词表"与"改循环"混在同一文件的 diff 里。
 *
 * **无反向依赖**：本文件不 import `ReActLoop`（反之 `ReActLoop` 从这里再导出），
 * 因此 `check:circular` 不会成环。
 */

/**
 * A2（2026-09-05）：终止原因统一枚举——收口既有 TAOR stopReason 值域 + 骨架
 * 截断/循环检测/预算补充，供 finalize/getTerminationTip/上层决策共用（禁双枚举）。
 */
export type TerminationReason =
  | 'completed'
  | 'error'
  // 二期 O2-1（2026-09-24「会话暴露问题分析与优化方案」§五）：**`error` 大杂烩细分**。
  // 此前 5 个语义迥异的产出点全部折叠为 `phase='error'` ⇒ ① 用户侧/上层无法据相位区分
  // "无进展熔断 / 探索疲劳 / 电路熔断 / 推理错误 / 内部异常"；② 目标层把最该计数的"真·无进展"
  // 映射成了不计数的 `turn_interrupted`（问题清单 G1）。
  | 'reasoning_error'
  | 'no_progress'
  | 'exploration_fatigue'
  /**
   * 2026-12-11（会话 `session_mxhtsz9ea02caf5fca`）：**探索预算二次触顶的强制收敛**。
   *
   * 此前借 `truncated` 收尾 ⇒ 原因码被折叠成 `max_turns`：前端提示说"触发熔断：连续多轮没有
   * 实质进展"、`loop_runs` 记成 `loop_max_turns`、PDCA 当成"轮次耗尽"重排 —— 三处都在说谎。
   * 收敛必须自报原因码（与 `exploration_fatigue` 同档：未完成但可续）。
   */
  | 'explore_budget_exhausted'
  /**
   * 2026-12-11（重读守卫收敛）：同一资源被反复读取（`read_reexplore`）后强制收敛。
   * 与上面两条同档——**不得**再借 `truncated` 折叠成 `max_turns`（否则台账记"轮次耗尽"、
   * 前端说"触发熔断"，而事实是"重复读同一处"）。
   */
  | 'read_reexplore'
  | 'circuit_breaker'
  // LRO-09 步骤 3（2026-10-26）：**环境阻塞**（权限拒绝 / 安全拦截 / 能力未就绪）
  // 与「模型无效输出」分型 —— 前者重试不可能改变结果，必须给出可执行结论。
  | 'environment_blocked'
  | 'internal_error'
  | 'aborted'
  // 二期 O2-1：**系统中止**与"用户主动放弃"区分。此前一律映射 `user_aborted` ⇒
  // `req.on('close')`（页面关闭/断线）与"会话被删除时的清理性中止"都被记成用户意图（G5）。
  | 'system_aborted'
  | 'max_turns'
  | 'budget_exhausted'
  | 'verifier_escalate'
  | 'diminishing_returns'
  | 'loop_detected'
  // A 档（2026-09-05）：对齐 StopHookReason 的 timeout——防未来置 timeout 时被
  // 折叠成 completed（方案 A 复查收口，见 error_repairs）。
  | 'timeout'
  // 三期 F3-2（2026-09-23 修复计划 §六）：上下文压缩失败 ⇒ 终止。此前该支不置相位，
  // 收尾文案与"压缩失败"无任何关联（用户只看到一句通用兜底）。
  | 'compaction_failed'
  // 2026-11-06（审批根因簇 P0-2）：工具已提交审批、本回合主动收尾（等待批准后自动续跑）。
  // **既非完成也非失败**——批准后由 `resumeStream` 重放被拦的 tool_call。
  | 'awaiting_approval'
  // N-13（2026-11-06 真机长程任务）：**输出预算被推理耗尽**——模型把 `max_tokens` 花在
  // thinking 上，正文/工具参数还没开始就被截断，且截断续接额度已用尽。
  // 此前该形态静默落通用兜底（用户只看得到"本次未能生成回复"），无法归因。
  | 'output_budget_exhausted'
  /**
   * RC-3 / D10（2026-12-07）：**任务清单未收尾**——终稿完整，但仍有 `pending` /
   * `in_progress` 项，且一次性收尾提醒已用过。此前落 `completed` ⇒ 归因与事实相反。
   */
  | 'todo_unfinished'
  /**
   * P0-3（2026-11-10）：循环守卫细分（对齐 `StopHookReason`）——
   * 此前两类守卫都折叠为 `aborted`，与用户/任务中止不可区分。
   */
  | 'no_tool_call'
  | 'io_loop'
  /**
   * 2026-12-11（阶段 A / A1-d 补漏）：本轮以 `sessions_yield` **让出** turn（等待子代理结算）。
   *
   * 此前 `phase='yielded'` 没有任何判别分支 ⇒ `getTerminationReason()` 落到 `completed`：
   * `turn/end.terminationReason='completed'`（与同事件的 `finishReason='yielded'` 矛盾）、
   * `loop_runs` 记 `loop_completed`（把"暂停可续"算成成功）、启动对账据此清崩溃痕迹。
   * 让出既不是完成也不是失败，必须自报原因码。
   */
  | 'yielded';

/** 中止来源（二期 O2-1）：`user` = 用户主动停止；`system` = 传输/生命周期等系统侧中止 */
export type AbortSource = 'user' | 'system';

/**
 * 强制收敛的三个原因码（**闭集**，2026-12-11 复查项）。
 *
 * 用途：① `state.phase` 与原因码同源（`exploration_fatigue` / `explore_budget_exhausted` /
 * `read_reexplore` 各有专门相位）；② 收尾并列上报时只接受这个闭集，防止任意字符串灌进
 * `concurrentReasons`。新增收敛码须同批更新此处与 app 侧短语表（`forcedConvergeNotice`）。
 */
export type ConvergeReason =
  | 'exploration_fatigue'
  | 'explore_budget_exhausted'
  | 'read_reexplore';

const FORCE_CONVERGE_REASONS: ReadonlySet<string> = new Set<ConvergeReason>([
  'exploration_fatigue',
  'explore_budget_exhausted',
  'read_reexplore',
]);

/** 是否属收敛原因闭集（新增收敛码只需改上面的联合与该集合，两处相邻、不会漂移） */
export function isConvergePhase(
  reason: string | undefined
): reason is ConvergeReason {
  return reason !== undefined && FORCE_CONVERGE_REASONS.has(reason);
}
