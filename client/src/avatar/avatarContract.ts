/**
 * 状态驱动虚拟人契约（状态驱动虚拟人形象 2026-12-31）
 *
 * 纯类型/常量/纯函数：不 import React、store、网络或 DOM。
 * 只消费权威源派生出的布尔/枚举/短错误码信号，不接收 prompt、路径、正文。
 */

export type AvatarState =
  | "idle"
  | "listening"
  | "thinking"
  | "tool_running"
  | "awaiting_approval"
  | "waiting_external"
  | "speaking"
  | "paused"
  | "error"
  | "offline";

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

export const AVATAR_STATE_PRIORITY: readonly AvatarState[] = [
  "offline",
  "error",
  "awaiting_approval",
  "waiting_external",
  "speaking",
  "listening",
  "tool_running",
  "thinking",
  "paused",
  "idle",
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
 */
export function deriveAvatarState(signal: AvatarSignal = {}): AvatarState {
  const input = signal ?? {};
  const status = normalizeStatus(input.sessionStatus);

  if (input.connected === false) return "offline";
  if (hasError(input.error) || status === "error") return "error";
  if (
    input.pendingApproval === true ||
    status === "requires_action"
  ) {
    return "awaiting_approval";
  }
  if (input.waitingExternal === true) return "waiting_external";
  if (input.ttsSpeaking === true) return "speaking";
  if (input.voiceListening === true) return "listening";
  if (status === "paused") return "paused";
  if (input.toolRunning === true) return "tool_running";
  if (
    input.streaming === true ||
    status === "running" ||
    status === "active"
  ) {
    return "thinking";
  }
  return "idle";
}
