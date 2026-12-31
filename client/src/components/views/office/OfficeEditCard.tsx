/**
 * 改动卡片（阶段 2，2026-12-25）
 * 展示 office:edit 的结构化变更摘要；可展开查看文本级增删，点击文件名定位预览。
 */
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { OfficeEditCard as OfficeEditCardData } from "../../../types/office";
import type { OfficeFocusTarget } from "../../../types/office";
import { splitOfficeMessageSegments } from "./officeContext";

function locateTarget(reference?: string): OfficeFocusTarget | undefined {
  if (!reference) return undefined;
  for (const segment of splitOfficeMessageSegments(reference)) {
    if (segment.type === "locator") return segment.target;
  }
  return undefined;
}

export function OfficeEditCard({
  card,
  onFocus,
  onUndoStep,
}: {
  card: OfficeEditCardData;
  onFocus: (fileName: string, target?: OfficeFocusTarget) => void;
  /** 草稿模式：撤销该卡片的最新一步（仅当前 revision 匹配时提供） */
  onUndoStep?: () => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const target = useMemo(() => locateTarget(card.reference), [card.reference]);
  const { changeSummary } = card;
  const removals = changeSummary.removals ?? [];
  const additions = changeSummary.additions ?? [];
  const hasLines = removals.length > 0 || additions.length > 0;
  const isDraft = card.saveMode === "draft";
  return (
    <div
      data-testid="office-edit-card"
      className="mt-1 rounded-lg border border-emerald-200 bg-emerald-50/60 px-2 py-1.5 text-[11px] text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-200"
    >
      <div className="flex flex-wrap items-center gap-1">
        <button
          type="button"
          data-testid="office-edit-card-file"
          onClick={() => onFocus(card.fileName, target)}
          title={card.file}
          className="inline-flex max-w-full items-center gap-0.5 rounded px-1 py-0.5 font-medium underline decoration-emerald-300 underline-offset-2 hover:bg-emerald-100 dark:hover:bg-emerald-900/40"
        >
          ✎ <span className="truncate">{card.fileName}</span>
        </button>
        <span
          data-testid="office-edit-card-mode"
          className="shrink-0 rounded bg-emerald-100 px-1 py-0.5 text-[10px] dark:bg-emerald-900/50"
        >
          {isDraft
            ? t("office.editCardDraft", "草稿修改（待发布）")
            : card.overwritten
              ? t("office.editCardOverwrite", "已覆盖原文件")
              : t("office.editCardCopy", "另存副本")}
        </span>
        {isDraft && card.revision !== undefined && (
          <span
            data-testid="office-edit-card-revision"
            className="shrink-0 text-[10px] text-emerald-700 dark:text-emerald-300"
          >
            {t("office.editCardRevision", "第 {{revision}} 步", {
              revision: card.revision,
            })}
          </span>
        )}
        <span className="min-w-0 flex-1 break-words text-emerald-800 dark:text-emerald-300">
          {changeSummary.summary}
        </span>
        {isDraft && onUndoStep && (
          <button
            type="button"
            data-testid="office-edit-card-undo"
            onClick={onUndoStep}
            className="shrink-0 rounded border border-emerald-200 px-1.5 py-0.5 text-[10px] hover:bg-emerald-100 dark:border-emerald-800 dark:hover:bg-emerald-900/40"
          >
            {t("office.editCardUndoStep", "撤销本步")}
          </button>
        )}
        <button
          type="button"
          data-testid="office-edit-card-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
          className="ml-auto shrink-0 rounded border border-emerald-200 px-1.5 py-0.5 text-[10px] hover:bg-emerald-100 dark:border-emerald-800 dark:hover:bg-emerald-900/40"
        >
          {expanded
            ? t("office.editCardCollapse", "收起")
            : t("office.editCardExpand", "展开差异")}
        </button>
      </div>
      {expanded && (
        <div
          data-testid="office-edit-card-diff"
          className="mt-1 space-y-0.5 border-t border-emerald-200/70 pt-1 dark:border-emerald-800/60"
        >
          {changeSummary.mode === "coarse" && (
            <div
              data-testid="office-edit-card-coarse"
              className="text-amber-700 dark:text-amber-400"
            >
              {t(
                "office.editCardCoarse",
                "仅元数据摘要（coarse，未取得文本视图）",
              )}
            </div>
          )}
          {removals.map((line, index) => (
            <div
              key={`-${index}`}
              className="whitespace-pre-wrap break-all text-red-700 dark:text-red-300"
            >
              - {line}
            </div>
          ))}
          {additions.map((line, index) => (
            <div
              key={`+${index}`}
              className="whitespace-pre-wrap break-all text-green-700 dark:text-green-300"
            >
              + {line}
            </div>
          ))}
          {!hasLines && changeSummary.mode === "text" && (
            <div className="text-gray-500 dark:text-gray-400">
              {t(
                "office.editCardNoTextDiff",
                "文本级内容未变化（仅字节/元数据变化）",
              )}
            </div>
          )}
          {changeSummary.note && (
            <div className="text-gray-500 dark:text-gray-400">
              {changeSummary.note}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
