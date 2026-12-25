/**
 * VideoAnalysisResult — 视频分析结果（汇总 + 逐帧）
 */
import { useTranslation } from "react-i18next";

interface Props {
  data: Record<string, unknown>;
  onSeekTimestamp?: (seconds: number) => void;
}

function formatTimestamp(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

export default function VideoAnalysisResult({ data, onSeekTimestamp }: Props) {
  const { t } = useTranslation();
  const summary = typeof data.summary === "string" ? data.summary : "";
  const frameCount = typeof data.frameCount === "number" ? data.frameCount : 0;
  const durationMs =
    typeof data.durationMs === "number" ? data.durationMs : undefined;
  const frames = Array.isArray(data.frames)
    ? (data.frames as Array<{
        index?: number;
        timestamp?: number;
        analysis?: string;
      }>)
    : [];

  return (
    <div className="space-y-2">
      <div className="text-[10px] font-medium text-gray-300">
        {t("image.videoAnalysis")}
      </div>
      {summary && (
        <div className="text-[11px] text-gray-300 leading-relaxed whitespace-pre-wrap break-words max-h-[200px] overflow-y-auto">
          {summary}
        </div>
      )}
      {frames.length > 0 && (
        <div className="space-y-1">
          <div className="text-[10px] text-gray-400">
            {t("image.videoFrames")} ({t("image.videoFrameCount")}: {frameCount}
            )
          </div>
          <div className="space-y-0.5 max-h-[180px] overflow-y-auto">
            {frames.map((frame, idx) => (
              <div
                key={`${frame.index ?? idx}-${frame.timestamp ?? idx}`}
                className="text-[10px] text-gray-400 flex gap-2"
              >
                {onSeekTimestamp && typeof frame.timestamp === "number" ? (
                  <button
                    type="button"
                    onClick={() => onSeekTimestamp(frame.timestamp as number)}
                    title={t("image.videoSeekTo")}
                    className="shrink-0 text-blue-500 hover:underline bg-transparent border-0 cursor-pointer px-0"
                  >
                    [{frame.index ?? idx + 1}]{" "}
                    {formatTimestamp(frame.timestamp)}
                  </button>
                ) : (
                  <span className="shrink-0 text-gray-500">
                    [{frame.index ?? idx + 1}]{" "}
                    {formatTimestamp(frame.timestamp ?? 0)}
                  </span>
                )}
                <span className="break-words">{frame.analysis ?? ""}</span>
              </div>
            ))}
          </div>
        </div>
      )}
      {durationMs !== undefined && (
        <div className="text-[10px] text-gray-500">
          {t("image.duration")}: {(durationMs / 1000).toFixed(1)}s
        </div>
      )}
    </div>
  );
}
