/**
 * SegmentResult — SAM 图像分割结果（masks base64 + scores）
 */
import { useTranslation } from "react-i18next";

interface Props {
  data: Record<string, unknown>;
}

export default function SegmentResult({ data }: Props) {
  const { t } = useTranslation();
  const masks = Array.isArray(data.masks)
    ? data.masks.filter((m): m is string => typeof m === "string")
    : [];
  const scores = Array.isArray(data.scores)
    ? data.scores.filter((s): s is number => typeof s === "number")
    : [];

  return (
    <div className="space-y-1">
      <div className="text-[10px] font-medium text-gray-300">
        {t("image.segmentResult")}
      </div>
      <div className="text-[11px] text-gray-300">
        {t("image.maskCount")}: {masks.length}
        {scores.length > 0
          ? ` · ${t("image.similarityScore")}: ${(scores[0] * 100).toFixed(1)}%`
          : ""}
      </div>
      {masks[0] && (
        <img
          src={`data:image/png;base64,${masks[0]}`}
          alt={t("image.segmentResult")}
          className="max-w-[220px] max-h-[160px] rounded border border-gray-700/40 bg-black/20"
        />
      )}
    </div>
  );
}
