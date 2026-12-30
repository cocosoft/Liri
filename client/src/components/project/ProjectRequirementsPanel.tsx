/**
 * 项目需求覆盖面板（issue #1044）
 * 展示 requirements.json 中的需求及其产物证据，未覆盖需求高亮提示。
 */
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { RefreshCw, AlertTriangle, CheckCircle2 } from "lucide-react";
import {
  fetchProjectRequirements,
  type ProjectRequirementCoverage,
} from "../../services/projectArtifactService";

interface Props {
  projectId: string;
  refreshKey?: number;
}

export function ProjectRequirementsPanel({ projectId, refreshKey }: Props) {
  const { t } = useTranslation();
  const [items, setItems] = useState<ProjectRequirementCoverage[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await fetchProjectRequirements(projectId);
      setItems(Array.isArray(data) ? data : []);
    } catch {
      setError(t("projects.requirementsLoadFailed"));
    } finally {
      setLoading(false);
    }
  }, [projectId, t]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const covered = items.filter((item) => item.covered).length;
  const uncovered = items.length - covered;

  if (loading) {
    return (
      <div className="p-4 text-sm text-gray-400 text-center">
        {t("projects.requirementsLoading")}
      </div>
    );
  }

  if (error) {
    return (
      <div className="p-4 space-y-2">
        <p className="text-sm text-red-600 dark:text-red-400">{error}</p>
        <button
          type="button"
          onClick={() => void load()}
          className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded border border-gray-200 dark:border-gray-700"
        >
          <RefreshCw size={12} />
          {t("projects.requirementsRefresh")}
        </button>
      </div>
    );
  }

  return (
    <div className="p-3 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="text-xs text-gray-500 dark:text-gray-400">
          {t("projects.requirementsSummary", {
            total: items.length,
            covered,
            uncovered,
          })}
        </div>
        <button
          type="button"
          onClick={() => void load()}
          className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded border border-gray-200 dark:border-gray-700"
        >
          <RefreshCw size={12} />
          {t("projects.requirementsRefresh")}
        </button>
      </div>

      {items.length === 0 ? (
        <div className="p-4 text-sm text-gray-400 text-center">
          {t("projects.requirementsEmpty")}
        </div>
      ) : (
        <ul className="space-y-2">
          {items.map((item) => (
            <li
              key={item.requirement.id}
              data-covered={item.covered ? "true" : "false"}
              className={`rounded border p-2 ${
                item.covered
                  ? "border-emerald-200 dark:border-emerald-900"
                  : "border-amber-300 bg-amber-50 dark:border-amber-800 dark:bg-amber-900/20"
              }`}
            >
              <div className="flex items-center gap-1.5 text-xs font-medium">
                {item.covered ? (
                  <CheckCircle2
                    size={14}
                    className="text-emerald-500 shrink-0"
                  />
                ) : (
                  <AlertTriangle
                    size={14}
                    className="text-amber-500 shrink-0"
                  />
                )}
                <span className="text-gray-500 dark:text-gray-400">
                  {item.requirement.type}
                </span>
                {!item.covered && (
                  <span className="text-amber-600 dark:text-amber-400">
                    {t("projects.requirementsUncovered")}
                  </span>
                )}
              </div>
              <p className="mt-1 text-xs text-gray-700 dark:text-gray-200 whitespace-pre-wrap">
                {item.requirement.content}
              </p>
              {item.evidence.length > 0 && (
                <div className="mt-1 text-[11px] text-gray-500 dark:text-gray-400">
                  <span>{t("projects.requirementsEvidence")}: </span>
                  <ul className="inline list-disc list-inside">
                    {item.evidence.map((title, idx) => (
                      <li
                        key={`${item.requirement.id}-${idx}`}
                        className="inline mr-2"
                      >
                        {title}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export default ProjectRequirementsPanel;
