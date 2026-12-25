/**
 * VisionDiagnosticsModal — 媒体工作台视觉能力诊断弹窗（复用共享诊断结果卡）
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  getVisionDiagnostics,
  type VisionDiagnostics,
} from "../../../services/visionService";
import VisionResultCard from "../../vision/VisionResultCard";

interface Props {
  open: boolean;
  onClose: () => void;
}

export default function VisionDiagnosticsModal({ open, onClose }: Props) {
  const { t } = useTranslation();
  const [caps, setCaps] = useState<VisionDiagnostics | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    getVisionDiagnostics()
      .then((result) => {
        if (!cancelled) setCaps(result);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="w-full max-w-lg rounded-lg bg-white p-4 shadow-xl dark:bg-gray-800">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-200">
            {t("image.diagnosticsResult")}
          </h3>
          <button
            onClick={onClose}
            className="text-xs text-gray-400 hover:text-gray-600 bg-transparent border-0 cursor-pointer"
          >
            ✕
          </button>
        </div>
        {loading && (
          <div className="text-xs text-gray-400">
            {t("image.diagnosticsResult")}…
          </div>
        )}
        {error && <div className="text-xs text-red-500">{error}</div>}
        {caps && (
          <VisionResultCard
            data={{ diagnostics: caps as unknown as Record<string, unknown> }}
            toolName="image_analysis"
          />
        )}
      </div>
    </div>
  );
}
