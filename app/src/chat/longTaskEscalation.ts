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
 * 闸门口径与既有"裸会话 + 执行意图"分支保持一致：长任务信号 + 轮次闸 ≥2 + 非 Code Mode；
 * #2934 项目归属会话同等适用（升级时复用既有项目），并支持会话/设置级 opt-out。
 */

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
}

/** 轮次闸：≥2 轮才允许按"运行中信号"自动升级（防"首条消息即被自动建项目 + 起编排"；常量单一事实源在 infra） */
import { LONG_TASK_ESCALATION_MIN_USER_TURNS } from '@openliri/infra/constants/common';
export { LONG_TASK_ESCALATION_MIN_USER_TURNS };

/** 自动接管开关（C5 / #2934）：默认开启，允许用户按会话或全局设置 opt-out（单一事实源在 infra 能力注册表） */
export { LONG_TASK_AUTO_ESCALATION_SETTINGS_KEY } from '@openliri/infra/config/orchestrationCapabilities';
/** 会话级覆盖键（`session.metadata.longTaskAutoEscalation: boolean`） */
export const LONG_TASK_AUTO_ESCALATION_METADATA_KEY =
  'longTaskAutoEscalation';

/**
 * 自动接管是否开启：会话级布尔值 > 设置级布尔值 > 默认开启（true）。
 * 非布尔值视为未配置（不臆造 opt-out）。
 */
export function isLongTaskAutoEscalationEnabled(input: {
  sessionValue?: unknown;
  settingValue?: unknown;
}): boolean {
  if (typeof input.sessionValue === 'boolean') return input.sessionValue;
  if (typeof input.settingValue === 'boolean') return input.settingValue;
  return true;
}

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
  return (
    input.longTask &&
    !input.codeMode &&
    input.userMessageCount >= LONG_TASK_ESCALATION_MIN_USER_TURNS
  );
}
