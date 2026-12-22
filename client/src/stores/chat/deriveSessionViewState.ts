// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 前端会话可见状态派生（P3-2，2026-12-21）
 *
 * 所有用户可见的运行/等待审批/暂停/异常状态由后端事件字段派生，不凭本地定时器猜测。
 */

export type SessionViewPhase =
  | "idle"
  | "running"
  | "waiting_approval"
  | "paused"
  | "error";

export type SessionViewAction =
  | "stop"
  | "retry"
  | "continue"
  | "approve"
  | "none";

export interface SessionViewErrorInput {
  code?: string;
  kind?: string;
  message?: string;
}

export interface SessionViewInput {
  sessionStatus?: string | null;
  streaming?: boolean;
  awaitingApproval?: boolean;
  suspension?: { phase?: string | null; reason?: string | null } | null;
  lastError?: SessionViewErrorInput | null;
  backgroundActivity?: { kind?: string; running?: boolean } | null;
}

export interface SessionViewState {
  phase: SessionViewPhase;
  reasonCode?: string;
  action: SessionViewAction;
  labelKey: string;
}

function normalizeNullable(value: string | null | undefined): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

export function deriveSessionViewState(
  input: SessionViewInput
): SessionViewState {
  const error = input.lastError;
  if (error && (error.code || error.kind || error.message)) {
    return {
      phase: "error",
      ...(error.code || error.kind
        ? { reasonCode: error.code ?? error.kind ?? undefined }
        : {}),
      action: "retry",
      labelKey: "session.status.error",
    };
  }

  const suspensionPhase = normalizeNullable(input.suspension?.phase);
  if (input.awaitingApproval || suspensionPhase === "suspended") {
    return {
      phase: "waiting_approval",
      ...(suspensionPhase ? { reasonCode: suspensionPhase } : {}),
      action: "approve",
      labelKey: "session.status.waitingApproval",
    };
  }

  if (suspensionPhase === "paused" || suspensionPhase === "stopped") {
    return {
      phase: "paused",
      reasonCode: suspensionPhase,
      action: "continue",
      labelKey: "session.status.paused",
    };
  }

  if (
    input.streaming ||
    input.backgroundActivity?.running ||
    normalizeNullable(input.sessionStatus) === "running" ||
    normalizeNullable(input.sessionStatus) === "active"
  ) {
    return {
      phase: "running",
      action: "stop",
      labelKey: "session.status.running",
    };
  }

  return {
    phase: "idle",
    action: "none",
    labelKey: "session.status.idle",
  };
}
