/**
 * attach 端点的失败原因解析（CS02：按 HTTP 状态码 / 结构化错误码映射，不解析文案）
 *
 * F10（2026-12-20）：409 区分 `run_mismatch` 与 `cursor_gap`，并保留响应体里的
 * `runId / oldestSeq / nextSeq` 游标供上层续传或诊断。
 */
export type AttachFailure =
  "no_active_run" | "run_mismatch" | "cursor_gap" | "too_many_attachments";

/** attach 409 响应体的结构化错误信息（含游标） */
export interface AttachErrorInfo {
  code?: AttachFailure | string;
  runId?: string;
  oldestSeq?: number;
  nextSeq?: number;
}

/** 解析 attach 非 2xx 响应体（JSON `{ error: { code, runId, oldestSeq, nextSeq } }`） */
export function parseAttachErrorBody(body?: string): AttachErrorInfo | null {
  if (!body) return null;
  try {
    const parsed = JSON.parse(body) as {
      error?: {
        code?: unknown;
        runId?: unknown;
        oldestSeq?: unknown;
        nextSeq?: unknown;
      };
    };
    const err = parsed?.error;
    if (!err || typeof err !== "object") return null;
    return {
      code: typeof err.code === "string" ? err.code : undefined,
      runId: typeof err.runId === "string" ? err.runId : undefined,
      oldestSeq: typeof err.oldestSeq === "number" ? err.oldestSeq : undefined,
      nextSeq: typeof err.nextSeq === "number" ? err.nextSeq : undefined,
    };
  } catch {
    // @ignore-catch — 非 JSON 响应体：退回按状态码判定（不是需要上报的错误）
    return null;
  }
}

const ATTACH_FAILURE_CODES: readonly AttachFailure[] = [
  "no_active_run",
  "run_mismatch",
  "cursor_gap",
  "too_many_attachments",
];

/**
 * 状态码（+ 可选响应体错误码）⇒ attach 失败原因；非 attach 专属状态返回 null
 * （调用方按普通请求失败处理）。
 */
export function attachFailureForStatus(
  status: number | undefined,
  body?: string,
): AttachFailure | null {
  const info = parseAttachErrorBody(body);
  if (
    info?.code &&
    (ATTACH_FAILURE_CODES as readonly string[]).includes(info.code)
  ) {
    return info.code as AttachFailure;
  }
  if (status === 404) return "no_active_run";
  if (status === 409) return "cursor_gap";
  if (status === 429) return "too_many_attachments";
  return null;
}

/** attach 失败原因 ⇒ i18n 键（静态映射，避免动态拼 key） */
export const ATTACH_FAILURE_KEYS: Record<AttachFailure, string> = {
  no_active_run: "chat.attachFailureNoActiveRun",
  run_mismatch: "chat.attachFailureRunMismatch",
  cursor_gap: "chat.attachFailureCursorGap",
  too_many_attachments: "chat.attachFailureTooMany",
};
