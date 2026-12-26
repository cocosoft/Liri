/**
 * DepthResult — MiDaS 深度估计结果
 */
import { useTranslation } from "react-i18next";

interface Props {
  data: Record<string, unknown>;
}

export default function DepthResult({ data }: Props) {
  const { t } = useTranslation();
  const depthImage =
    typeof data.depth_image === "string" ? data.depth_image : "";
  const minDepth =
    typeof data.min_depth === "number" ? data.min_depth : undefined;
  const maxDepth =
    typeof data.max_depth === "number" ? data.max_depth : undefined;

  return (
    <div className="space-y-1">
      <div className="text-[10px] font-medium text-gray-300">
        {t("image.depthResult")}
      </div>
      {minDepth !== undefined && maxDepth !== undefined && (
        <div className="text-[11px] text-gray-300">
          {t("image.depthRange")}: {minDepth.toFixed(2)} ~ {maxDepth.toFixed(2)}
        </div>
      )}
      {depthImage && (
        <img
          src={`data:image/png;base64,${depthImage}`}
          alt={t("image.depthResult")}
          className="max-w-[220px] max-h-[160px] rounded border border-gray-700/40 bg-black/20"
        />
      )}
    </div>
  );
}
