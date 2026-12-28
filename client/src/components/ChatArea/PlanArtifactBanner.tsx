/**
 * PlanArtifactBanner — Plan 模式计划产物展示、批准与修订请求入口（#1618）
 *
 * 事实来源：会话 metadata.planArtifact（后端 PlanTool action=submit 持久化）。
 * - pending_review：展示标题/修订，可展开 Markdown，可一键批准（切换到 Do 模式）或请求修订
 * - revision_requested：展示反馈内容，等待模型重新提交修订版
 * - approved：展示已批准态，不再提供批准/修订按钮
 * 不合法/缺失产物 ⇒ 不渲染（不臆造状态）。
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { PlanArtifact } from "../../types";
import { sessionService } from "../../services/sessionService";
import { handleClientError } from "../../utils/handleError";
import { toastError } from "../../stores/toastStore";

function isValidStatus(value: unknown): boolean {
  return (
    value === "pending_review" ||
    value === "revision_requested" ||
    value === "rejected" ||
    value === "approved"
  );
}

function isValidRevision(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.markdown === "string" &&
    typeof record.revision === "number" &&
    Number.isInteger(record.revision) &&
    record.revision >= 1 &&
    isValidStatus(record.status) &&
    typeof record.submittedAt === "number" &&
    Number.isFinite(record.submittedAt)
  );
}

function isValidPlanArtifact(value: unknown): value is PlanArtifact {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === "string" &&
    record.id.trim().length > 0 &&
    typeof record.markdown === "string" &&
    typeof record.revision === "number" &&
    Number.isInteger(record.revision) &&
    record.revision >= 1 &&
    isValidStatus(record.status) &&
    typeof record.submittedAt === "number" &&
    Number.isFinite(record.submittedAt) &&
    (record.title === undefined || typeof record.title === "string") &&
    (record.approvedAt === undefined ||
      (typeof record.approvedAt === "number" &&
        Number.isFinite(record.approvedAt))) &&
    (record.feedback === undefined || typeof record.feedback === "string") &&
    (record.feedbackAt === undefined ||
      (typeof record.feedbackAt === "number" &&
        Number.isFinite(record.feedbackAt))) &&
    (record.rejectionReason === undefined ||
      typeof record.rejectionReason === "string") &&
    (record.rejectedAt === undefined ||
      (typeof record.rejectedAt === "number" &&
        Number.isFinite(record.rejectedAt))) &&
    (record.history === undefined ||
      (Array.isArray(record.history) &&
        record.history.every((item) => isValidRevision(item))))
  );
}

/** 计划显示标题：显式 title > Markdown 首个标题 > 首行 > 默认 */
export function resolvePlanArtifactTitle(artifact: PlanArtifact): string {
  if (typeof artifact.title === "string" && artifact.title.trim().length > 0) {
    return artifact.title.trim();
  }
  const lines = artifact.markdown.split("\n").map((line) => line.trim());
  const heading = lines.find((line) => line.startsWith("#"));
  if (heading) {
    const stripped = heading.replace(/^#+\s*/, "").trim();
    if (stripped.length > 0) return stripped;
  }
  const first = lines.find((line) => line.length > 0);
  return first ?? "计划产物";
}

interface PlanArtifactBannerProps {
  fluid?: boolean;
  sessionId?: string;
  planArtifact?: PlanArtifact;
  onApproved?: (mode: "do") => void;
}

export default function PlanArtifactBanner({
  fluid = false,
  sessionId,
  planArtifact,
  onApproved,
}: PlanArtifactBannerProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [approving, setApproving] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [feedbackText, setFeedbackText] = useState("");
  const [localApprovedKey, setLocalApprovedKey] = useState<string | null>(
    null,
  );
  const [localRevision, setLocalRevision] = useState<{
    key: string;
    feedback: string;
  } | null>(null);
  const [localRejected, setLocalRejected] = useState<{
    key: string;
    reason: string;
  } | null>(null);
  const artifact = isValidPlanArtifact(planArtifact) ? planArtifact : undefined;
  const artifactKey = artifact
    ? `${artifact.id}:${artifact.revision}`
    : undefined;

  useEffect(() => {
    setExpanded(false);
    setLocalApprovedKey(null);
    setLocalRevision(null);
    setLocalRejected(null);
    setFeedbackOpen(false);
    setFeedbackText("");
  }, [artifactKey]);

  if (!artifact) return null;

  const localRevisionMatches =
    localRevision !== null && localRevision.key === artifactKey;
  const localRejectedMatches =
    localRejected !== null && localRejected.key === artifactKey;
  const approved =
    artifact.status === "approved" || localApprovedKey === artifactKey;
  const rejected =
    !approved &&
    (localRejectedMatches || artifact.status === "rejected");
  const revisionRequested =
    !approved &&
    !rejected &&
    (localRevisionMatches || artifact.status === "revision_requested");
  const feedback = localRevisionMatches
    ? localRevision.feedback
    : artifact.feedback;
  const rejectionReason = localRejectedMatches
    ? localRejected.reason
    : artifact.rejectionReason;
  const title = resolvePlanArtifactTitle(artifact);

  const handleApprove = async () => {
    if (
      !sessionId ||
      approving ||
      approved ||
      revisionRequested ||
      rejected
    )
      return;
    setApproving(true);
    try {
      const ok = await sessionService.updateSessionMeta(sessionId, {
        workMode: "do",
      });
      if (!ok) {
        toastError(new Error(t("chat.planArtifactApproveFailed")));
        return;
      }
      setLocalApprovedKey(artifactKey ?? null);
      onApproved?.("do");
    } catch (err) {
      handleClientError(err, {
        module: "components:chat:PlanArtifactBanner",
        action: "approve",
      });
      toastError(new Error(t("chat.planArtifactApproveFailed")));
    } finally {
      setApproving(false);
    }
  };

  const handleRequestRevision = async () => {
    if (!sessionId || requesting || approved || rejected) return;
    const trimmed = feedbackText.trim();
    if (trimmed.length === 0) return;
    setRequesting(true);
    try {
      const ok = await sessionService.updateSessionMeta(sessionId, {
        planRevisionFeedback: trimmed,
      });
      if (!ok) {
        toastError(new Error(t("chat.planArtifactRevisionFailed")));
        return;
      }
      setLocalRevision({ key: artifactKey ?? "", feedback: trimmed });
      setFeedbackOpen(false);
      setFeedbackText("");
    } catch (err) {
      handleClientError(err, {
        module: "components:chat:PlanArtifactBanner",
        action: "requestRevision",
      });
      toastError(new Error(t("chat.planArtifactRevisionFailed")));
    } finally {
      setRequesting(false);
    }
  };

  const handleReject = async () => {
    if (!sessionId || rejecting || approved || rejected) return;
    setRejecting(true);
    try {
      const reason = t("chat.planArtifactRejectedDefaultReason");
      const ok = await sessionService.updateSessionMeta(sessionId, {
        planRejectionReason: reason,
      });
      if (!ok) {
        toastError(new Error(t("chat.planArtifactRejectFailed")));
        return;
      }
      setLocalRejected({ key: artifactKey ?? "", reason });
      setFeedbackOpen(false);
    } catch (err) {
      handleClientError(err, {
        module: "components:chat:PlanArtifactBanner",
        action: "reject",
      });
      toastError(new Error(t("chat.planArtifactRejectFailed")));
    } finally {
      setRejecting(false);
    }
  };

  const statusLabel = approved
    ? t("chat.planArtifactApproved")
    : rejected
      ? t("chat.planArtifactRejected")
      : revisionRequested
        ? t("chat.planArtifactRevisionRequested")
        : t("chat.planArtifactPending");

  return (
    <div className="w-full px-3 pb-1">
      <div className={fluid ? "w-full" : "max-w-3xl mx-auto"}>
        <div
          data-testid="plan-artifact-banner"
          data-status={
            approved
              ? "approved"
              : rejected
                ? "rejected"
                : revisionRequested
                  ? "revision_requested"
                  : "pending_review"
          }
          className={`flex flex-col gap-1.5 px-4 py-2 rounded-xl border text-xs ${
            approved
              ? "bg-green-50 dark:bg-green-900/20 border-green-200 dark:border-green-800 text-green-700 dark:text-green-400"
              : rejected
                ? "bg-red-50 dark:bg-red-900/20 border-red-200 dark:border-red-800 text-red-700 dark:text-red-400"
                : revisionRequested
                  ? "bg-orange-50 dark:bg-orange-900/20 border-orange-200 dark:border-orange-800 text-orange-700 dark:text-orange-400"
                  : "bg-amber-50 dark:bg-amber-900/20 border-amber-200 dark:border-amber-800 text-amber-700 dark:text-amber-400"
          }`}
        >
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm shrink-0 leading-5">
              {approved ? "✅" : rejected ? "🚫" : revisionRequested ? "✏️" : "🗒"}
            </span>
            <span className="flex-1 min-w-0 leading-5">
              {statusLabel}
              {" · "}
              {title}
              {" · "}
              {t("chat.planArtifactRevision")} {artifact.revision}
            </span>
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="shrink-0 underline hover:no-underline"
            >
              {expanded
                ? t("chat.planArtifactCollapse")
                : t("chat.planArtifactView")}
            </button>
            {!approved && !rejected && sessionId ? (
              <button
                type="button"
                data-testid="plan-artifact-request-revision"
                onClick={() => {
                  setFeedbackOpen((v) => !v);
                  setFeedbackText((prev) => prev || feedback || "");
                }}
                disabled={requesting}
                className="shrink-0 rounded border border-current px-1.5 py-0.5 font-medium hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {t("chat.planArtifactRequestRevision")}
              </button>
            ) : null}
            {!approved && !revisionRequested && !rejected && sessionId ? (
              <>
                <button
                  type="button"
                  data-testid="plan-artifact-approve"
                  onClick={handleApprove}
                  disabled={approving}
                  className="shrink-0 rounded border border-current px-1.5 py-0.5 font-medium hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {t("chat.planArtifactApprove")}
                </button>
                <button
                  type="button"
                  data-testid="plan-artifact-reject"
                  onClick={handleReject}
                  disabled={rejecting}
                  className="shrink-0 rounded border border-current px-1.5 py-0.5 font-medium hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {t("chat.planArtifactReject")}
                </button>
              </>
            ) : null}
          </div>
          {rejected ? (
            rejectionReason ? (
              <div
                data-testid="plan-artifact-rejection-reason"
                className="whitespace-pre-wrap break-words opacity-90"
              >
                {t("chat.planArtifactRejectedReason")}: {rejectionReason}
              </div>
            ) : null
          ) : revisionRequested ? (
            <div
              data-testid="plan-artifact-feedback"
              className="whitespace-pre-wrap break-words opacity-90"
            >
              {t("chat.planArtifactFeedbackLabel")}: {feedback}
            </div>
          ) : !approved ? (
            <div className="opacity-80">{t("chat.planArtifactHint")}</div>
          ) : null}
          {feedbackOpen && !approved && !rejected ? (
            <div className="flex flex-col gap-1.5">
              <textarea
                data-testid="plan-artifact-feedback-input"
                value={feedbackText}
                onChange={(e) => setFeedbackText(e.target.value)}
                rows={2}
                placeholder={t("chat.planArtifactRevisionFeedbackPlaceholder")}
                className="w-full rounded border border-current/30 bg-white/70 dark:bg-black/20 px-2 py-1 text-xs"
              />
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-testid="plan-artifact-submit-revision"
                  onClick={handleRequestRevision}
                  disabled={requesting || feedbackText.trim().length === 0}
                  className="rounded border border-current px-1.5 py-0.5 font-medium hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {t("chat.planArtifactSubmitRevision")}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setFeedbackOpen(false);
                    setFeedbackText("");
                  }}
                  disabled={requesting}
                  className="underline hover:no-underline disabled:opacity-50"
                >
                  {t("chat.planArtifactCancel")}
                </button>
              </div>
            </div>
          ) : null}
          {expanded ? (
            <pre
              data-testid="plan-artifact-markdown"
              className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-white/60 dark:bg-black/20 p-2 font-mono text-[11px] leading-4"
            >
              {artifact.markdown}
            </pre>
          ) : null}
          {artifact.history && artifact.history.length > 0 ? (
            <div data-testid="plan-artifact-history" className="opacity-80">
              {t("chat.planArtifactHistory")}
              {": "}
              {artifact.history
                .map(
                  (item) =>
                    `${t("chat.planArtifactRevision")} ${item.revision} · ${item.status}`,
                )
                .join(" / ")}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
