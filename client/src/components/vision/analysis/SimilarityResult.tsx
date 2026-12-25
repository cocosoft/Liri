/**
 * SimilarityResult — 图片语义相似度（CLIP）
 */
import { useTranslation } from "react-i18next";

interface Props {
  data: Record<string, unknown>;
}

export default function SimilarityResult({ data }: Props) {
  const { t } = useTranslation();
  const similarity = typeof data.similarity === "number" ? data.similarity : 0;
  const label = typeof data.label === "string" ? data.label : "";
  const mode = typeof data.mode === "string" ? data.mode : "";
  const allScores =
    data.allScores && typeof data.allScores === "object"
      ? (data.allScores as Record<string, number>)
      : undefined;

  return (
    <div className="space-y-1">
      <div className="text-[10px] font-medium text-gray-300">
        {t("image.similarityResult")}
      </div>
      <div className="text-[11px] text-gray-300">
        {t("image.similarityScore")}: {(similarity * 100).toFixed(1)}%
        {label ? ` · ${t("image.bestMatch")}: ${label}` : ""}
        {mode ? ` · ${mode}` : ""}
      </div>
      {allScores && (
        <div className="space-y-0.5">
          {Object.entries(allScores).map(([key, value]) => (
            <div
              key={key}
              className="flex items-center gap-2 text-[10px] text-gray-400"
            >
              <span className="w-24 truncate">{key}</span>
              <div className="flex-1 h-1 rounded bg-gray-700/40 overflow-hidden">
                <div
                  className="h-full bg-blue-500/70"
                  style={{
                    width: `${Math.max(0, Math.min(1, Number(value) || 0)) * 100}%`,
                  }}
                />
              </div>
              <span className="w-10 text-right">
                {(Number(value) * 100).toFixed(0)}%
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
