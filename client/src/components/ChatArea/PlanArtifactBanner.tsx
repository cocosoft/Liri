/**
 * PlanArtifactBanner — Plan 模式计划产物展示与批准入口（#1618）
 *
 * 事实来源：会话 metadata.planArtifact（后端 PlanTool action=submit 持久化）。
 * - pending_review：展示标题/修订，可展开 Markdown，可一键批准（切换到 Do 模式）
 * - approved：展示已批准态，不再提供批准按钮
 * 不合法/缺失产物 ⇒ 不渲染（不臆造状态）。
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { PlanArtifact } from "../../types";
import { sessionService } from "../../services/sessionService";
import { handleClientError } from "../../utils/handleError";
import { toastError } from "../../stores/toastStore";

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
    (record.status === "pending_review" || record.status === "approved") &&
    typeof record.submittedAt === "number" &&
    Number.isFinite(record.submittedAt) &&
    (record.title === undefined || typeof record.title === "string") &&
    (record.approvedAt === undefined ||
      (typeof record.approvedAt === "number" &&
        Number.isFinite(record.approvedAt)))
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
  const [localApprovedKey, setLocalApprovedKey] = useState<string | null>(
    null,
  );
  const artifact = isValidPlanArtifact(planArtifact) ? planArtifact : undefined;
  const artifactKey = artifact
    ? `${artifact.id}:${artifact.revision}`
    : undefined;

  useEffect(() => {
    setExpanded(false);
    setLocalApprovedKey(null);
  }, [artifactKey]);

  if (!artifact) return null;

  const approved =
    artifact.status === "approved" || localApprovedKey === artifactKey;
  const title = resolvePlanArtifactTitle(artifact);

  const handleApprove = async () => {
    if (!sessionId || approving || approved) return;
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

  return (
    <div className="w-full px-3 pb-1">
      <div className={fluid ? "w-full" : "max-w-3xl mx-auto"}>
        <div
          data-testid="plan-artifact-banner"
          data-status={approved ? "approved" : "pending_review"}
          className={`flex flex-col gap-1.5 px-4 py-2 rounded-xl border text-xs ${
            approved
              ? "bg-green-50 dark:bg-green-900/20 border-green-200 dark:border-green-800 text-green-700 dark:text-green-400"
              : "bg-amber-50 dark:bg-amber-900/20 border-amber-200 dark:border-amber-800 text-amber-700 dark:text-amber-400"
          }`}
        >
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm shrink-0 leading-5">
              {approved ? "✅" : "🗒"}
            </span>
            <span className="flex-1 min-w-0 leading-5">
              {approved
                ? t("chat.planArtifactApproved")
                : t("chat.planArtifactPending")}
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
            {!approved && sessionId ? (
              <button
                type="button"
                data-testid="plan-artifact-approve"
                onClick={handleApprove}
                disabled={approving}
                className="shrink-0 rounded border border-current px-1.5 py-0.5 font-medium hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {t("chat.planArtifactApprove")}
              </button>
            ) : null}
          </div>
          {!approved ? (
            <div className="opacity-80">{t("chat.planArtifactHint")}</div>
          ) : null}
          {expanded ? (
            <pre
              data-testid="plan-artifact-markdown"
              className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-white/60 dark:bg-black/20 p-2 font-mono text-[11px] leading-4"
            >
              {artifact.markdown}
            </pre>
          ) : null}
        </div>
      </div>
    </div>
  );
}
