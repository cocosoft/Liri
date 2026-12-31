/**
 * 状态驱动虚拟人契约（状态驱动虚拟人形象 2026-12-31）
 *
 * 纯类型/常量/纯函数：不 import React、store、网络或 DOM。
 * 只消费权威源派生出的布尔/枚举/短错误码信号，不接收 prompt、路径、正文。
 */
import { SESSION_STATUS } from "@shared/types/status-types";

export const AVATAR_STATE = {
  IDLE: "idle",
  LISTENING: "listening",
  THINKING: "thinking",
  TOOL_RUNNING: "tool_running",
  AWAITING_APPROVAL: "awaiting_approval",
  WAITING_EXTERNAL: "waiting_external",
  SPEAKING: "speaking",
  PAUSED: "paused",
  ERROR: "error",
  OFFLINE: "offline",
} as const;

export type AvatarState = (typeof AVATAR_STATE)[keyof typeof AVATAR_STATE];

export const AVATAR_SKIN = {
  LIRI: "liri",
  BUDDY: "buddy",
} as const;

export type AvatarSkinId = (typeof AVATAR_SKIN)[keyof typeof AVATAR_SKIN];

export const AVATAR_SKIN_VALUES: readonly AvatarSkinId[] = [
  AVATAR_SKIN.LIRI,
  AVATAR_SKIN.BUDDY,
];

export function normalizeAvatarSkin(value: unknown): AvatarSkinId {
  return typeof value === "string" &&
    (AVATAR_SKIN_VALUES as readonly string[]).includes(value)
    ? (value as AvatarSkinId)
    : AVATAR_SKIN.LIRI;
}

export interface AvatarSignal {
  sessionStatus?: "idle" | "running" | "paused" | "error" | "active" | string;
  streaming?: boolean;
  toolRunning?: boolean;
  pendingApproval?: boolean;
  /** 外部回复/审批等待；无权威信号时保持缺省 */
  waitingExternal?: boolean;
  /** 真实录音/唤醒监听中（非假动画） */
  voiceListening?: boolean;
  /** 真实 TTS 播放中（含实时语音播放） */
  ttsSpeaking?: boolean;
  /** 0..1 可选口型振幅 */
  speechAmplitude?: number;
  /** 仅用于判定是否出错，不渲染原始文本 */
  error?: string | null;
  connected?: boolean;
  /** 图片/相机/文档视觉输入处于聚焦上下文（仅眼睛反馈，不改变主状态） */
  visionFocused?: boolean;
}

/**
 * 规格优先级表（从高到低）。
 * 注：`paused` 在 `deriveAvatarState` 中按服务端权威状态提升到 `tool_running`/`thinking`
 * 之前检查（#2727），此常量保留规格表展示顺序。
 */
export const AVATAR_STATE_PRIORITY: readonly AvatarState[] = [
  AVATAR_STATE.OFFLINE,
  AVATAR_STATE.ERROR,
  AVATAR_STATE.AWAITING_APPROVAL,
  AVATAR_STATE.WAITING_EXTERNAL,
  AVATAR_STATE.SPEAKING,
  AVATAR_STATE.LISTENING,
  AVATAR_STATE.TOOL_RUNNING,
  AVATAR_STATE.THINKING,
  AVATAR_STATE.PAUSED,
  AVATAR_STATE.IDLE,
];

function normalizeStatus(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function hasError(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  return Boolean(value);
}

/**
 * 纯派生：任一时刻只返回一个主状态。
 *
 * `sessionStatus=paused` 是服务端权威状态，优先于 `streaming`/`toolRunning` 的
 * 假运行态（#2727 收敛前仍避免显示 running）。
 *
 * `thinking` 只由实时 `streaming` 信号驱动：持久化 `active` / `running` 是正常
 * 静止态（active = 可继续对话，不是“正在跑”），不得伪造思考动画。
 */
export function deriveAvatarState(signal: AvatarSignal = {}): AvatarState {
  const input = signal ?? {};
  const status = normalizeStatus(input.sessionStatus);

  if (input.connected === false) return AVATAR_STATE.OFFLINE;
  if (hasError(input.error) || status === SESSION_STATUS.ERROR) {
    return AVATAR_STATE.ERROR;
  }
  if (
    input.pendingApproval === true ||
    status === SESSION_STATUS.REQUIRES_ACTION
  ) {
    return AVATAR_STATE.AWAITING_APPROVAL;
  }
  if (input.waitingExternal === true) return AVATAR_STATE.WAITING_EXTERNAL;
  if (input.ttsSpeaking === true) return AVATAR_STATE.SPEAKING;
  if (input.voiceListening === true) return AVATAR_STATE.LISTENING;
  if (status === SESSION_STATUS.PAUSED) return AVATAR_STATE.PAUSED;
  if (input.toolRunning === true) return AVATAR_STATE.TOOL_RUNNING;
  if (input.streaming === true) return AVATAR_STATE.THINKING;
  return AVATAR_STATE.IDLE;
}
