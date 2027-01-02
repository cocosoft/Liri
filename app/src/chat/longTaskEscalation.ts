// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 长任务信号 ⇒ 自动升级闸门（D3，2026-09-25，`.trae/specs/long-task-routing.md` §3.6）
 *
 * 背景：自动升级到 PDCA 的通道**本仓早已存在**（裸会话执行意图 / 项目会话 goal / 研究型分流），
 * 但判据只有"**消息文本** + 轮次闸"——**运行中**才展开成长任务（多 todo / 多轮）时不会被接管。
 * 本模块只提供该通道的**闸门判定**（纯函数，可单测）；真正的动作（建项目 + `_maybeLaunchPdca`）
 * 仍由 `ChatManager` 用**既有**实现完成（不新建第二套升级链路 —— CS01）。
 *
 * 闸门口径与既有"裸会话 + 执行意图"分支保持一致：裸会话 + 轮次闸 ≥2 + 非 Code Mode。
 */
import { isConversationalClosing } from './taskIntent.js';

/** 输入（全部为**事实**，判定方不自行取数 —— 便于单测与复用） */
export interface LongTaskEscalationInput {
  /** 运行中长任务信号（`ReActToolLoop.getLongTaskSignal().isLongTask`） */
  longTask: boolean;
  /** 是否已有项目/工作区归属（#2934：不再排除项目会话，升级时复用既有项目） */
  hasProjectContext?: boolean;
  /** 命中 Code Mode（互斥：Code Mode 任务由沙箱链路负责，见既有 CM-6 口径） */
  codeMode: boolean;
  /** 会话内用户消息数（轮次闸） */
  userMessageCount: number;
  /** 本轮最后一条用户消息（用于识别“继续/收尾”等短确认，防止误升级） */
  userMessageText?: string;
  /** 本轮最后一条用户消息长度（字符数；可选，未提供时保持旧行为） */
  userMessageLength?: number;
}

/** 轮次闸：≥2 轮才允许按"运行中信号"自动升级（防"首条消息即被自动建项目 + 起编排"） */
export const LONG_TASK_ESCALATION_MIN_USER_TURNS = 2;

/**
 * 自动升级要求本轮用户消息具备最小实质内容量。
 *
 * 真机（issue #2977）：用户 11 字说“代码做了变更，请复检”/“继续”，助手刚生成的
 * 长报告被当作新任务 planSource ⇒ 强制分解出无关计划并把后续步骤阻断。
 * 短确认/收尾句不应自动拉起编排；用户仍可显式使用 `/goal start`。
 */
export const LONG_TASK_ESCALATION_MIN_USER_CHARS = 20;

/**
 * 是否应按运行中长任务信号升级到 PDCA 编排。
 *
 * #2934：项目/工作区归属不再作为排除条件（原有「既有 goal 通道负责」假设实际不会
 * 自动接管）。三个条件同时成立：
 * ① 长任务信号；② 非 Code Mode；③ 用户消息数 ≥ 轮次闸。
 * 已有 projectId 的会话升级时通过 autoCreateProject 的既有归属守卫复用原项目，不重复建项目。
 */
export function shouldEscalateLongTask(
  input: LongTaskEscalationInput
): boolean {
  const base =
    input.longTask &&
    !input.codeMode &&
    input.userMessageCount >= LONG_TASK_ESCALATION_MIN_USER_TURNS;
  if (!base) return false;
  if (
    input.userMessageLength !== undefined &&
    input.userMessageLength < LONG_TASK_ESCALATION_MIN_USER_CHARS
  ) {
    return false;
  }
  if (input.userMessageText && isConversationalClosing(input.userMessageText)) {
    return false;
  }
  return true;
}
