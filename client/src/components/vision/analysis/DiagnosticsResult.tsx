/**
 * DiagnosticsResult — 视觉能力诊断（本地引擎 / Python worker / 云端配置）
 */
import { useTranslation } from "react-i18next";
import type { VisionDiagnostics } from "../../../services/visionService";

interface Props {
  data: Record<string, unknown>;
}

export default function DiagnosticsResult({ data }: Props) {
  const { t } = useTranslation();
  const caps = data.diagnostics as VisionDiagnostics | undefined;
  if (!caps) return null;

  const worker = caps.worker;
  return (
    <div className="space-y-2">
      <div className="text-[10px] font-medium text-gray-300">
        {t("image.diagnosticsResult")}
      </div>
      <div className="text-[11px] text-gray-300 space-y-0.5">
        <div>
          {t("image.diagnosticsEngines")}: sharp=
          {caps.engines.sharp ? "✓" : "✗"} ffmpeg=
          {caps.engines.ffmpeg ? "✓" : "✗"} ffprobe=
          {caps.engines.ffprobe ? "✓" : "✗"}
        </div>
        <div>
          {t("image.diagnosticsWorker")}:{" "}
          {worker.reachable
            ? `${t("image.installed")}${worker.pythonVersion ? ` · ${worker.pythonVersion.split(" ")[0]}` : ""}`
            : `${t("image.workerUnreachable")}${worker.error ? ` (${worker.error})` : ""}`}
        </div>
        {caps.cloudVision && (
          <div>
            {t("image.diagnosticsCloud")}:{" "}
            {caps.cloudVision.configured
              ? t("image.configured")
              : t("image.notConfigured")}
            {caps.cloudVision.visionModel
              ? ` · ${caps.cloudVision.visionModel}`
              : ""}
            {caps.cloudVision.ocrModel
              ? ` · OCR: ${caps.cloudVision.ocrModel}`
              : ""}
            {caps.cloudVision.error ? ` (${caps.cloudVision.error})` : ""}
          </div>
        )}
      </div>
      {worker.reachable && worker.models && (
        <div className="space-y-0.5">
          <div className="text-[10px] text-gray-400">
            {t("image.diagnosticsModels")}
          </div>
          <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 text-[10px]">
            {Object.entries(worker.models).map(([name, model]) => (
              <div
                key={name}
                className={model.installed ? "text-green-500" : "text-gray-500"}
              >
                {name}:{" "}
                {model.installed
                  ? t("image.installed")
                  : `${t("image.missing")}${model.installHint ? ` (${model.installHint})` : ""}`}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
