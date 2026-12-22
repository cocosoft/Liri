// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 前端会话可见状态派生（P3-2，2026-12-21）
 *
 * 所有用户可见的运行/等待审批/暂停/异常状态由后端事件字段派生，不凭本地定时器猜测。
 */
import { SESSION_STATUS } from "@shared/types/status-types";

export type SessionViewPhase =
  "idle" | "running" | "waiting_approval" | "paused" | "error";

export type SessionViewAction =
  "stop" | "retry" | "continue" | "approve" | "none";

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
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function deriveSessionViewState(
  input: SessionViewInput,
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
  const sessionStatus = normalizeNullable(input.sessionStatus);
  if (
    input.awaitingApproval ||
    suspensionPhase === "suspended" ||
    sessionStatus === SESSION_STATUS.REQUIRES_ACTION
  ) {
    return {
      phase: "waiting_approval",
      ...(suspensionPhase
        ? { reasonCode: suspensionPhase }
        : sessionStatus === SESSION_STATUS.REQUIRES_ACTION
          ? { reasonCode: SESSION_STATUS.REQUIRES_ACTION }
          : {}),
      action: "approve",
      labelKey: "session.status.waitingApproval",
    };
  }

  if (
    suspensionPhase === "paused" ||
    suspensionPhase === "stopped" ||
    sessionStatus === SESSION_STATUS.PAUSED
  ) {
    return {
      phase: "paused",
      reasonCode: suspensionPhase ?? SESSION_STATUS.PAUSED,
      action: "continue",
      labelKey: "session.status.paused",
    };
  }

  if (sessionStatus === SESSION_STATUS.ERROR) {
    return {
      phase: "error",
      reasonCode: SESSION_STATUS.ERROR,
      action: "retry",
      labelKey: "session.status.error",
    };
  }

  if (
    input.streaming ||
    input.backgroundActivity?.running ||
    sessionStatus === SESSION_STATUS.RUNNING ||
    sessionStatus === SESSION_STATUS.ACTIVE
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
