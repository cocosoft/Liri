/**
 * VideoAnalysisResult — 视频分析结果（汇总 + 逐帧）
 */
import { useTranslation } from "react-i18next";

interface Props {
  data: Record<string, unknown>;
  onSeekTimestamp?: (seconds: number) => void;
  /** 视频静态 URL（提供时逐帧展示服务端截帧缩略图） */
  videoUrl?: string;
}

function frameThumbnailUrl(
  videoUrl: string | undefined,
  seconds: number,
): string | undefined {
  if (!videoUrl?.startsWith("/v1/videos/static/")) return undefined;
  const rel = videoUrl.replace(/^\/v1\/videos\/static\//, "");
  return `/v1/videos/thumbnail?path=${encodeURIComponent(rel)}&t=${seconds}`;
}

function formatTimestamp(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

export default function VideoAnalysisResult({
  data,
  onSeekTimestamp,
  videoUrl,
}: Props) {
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
            {frames.map((frame, idx) => {
              const timestamp = frame.timestamp ?? 0;
              const thumbnail = frameThumbnailUrl(videoUrl, timestamp);
              return (
                <div
                  key={`${frame.index ?? idx}-${frame.timestamp ?? idx}`}
                  className="text-[10px] text-gray-400 flex gap-2"
                >
                  {thumbnail &&
                    (onSeekTimestamp ? (
                      <button
                        type="button"
                        onClick={() => onSeekTimestamp(timestamp)}
                        title={t("image.videoSeekTo")}
                        className="shrink-0 bg-transparent border-0 p-0 cursor-pointer"
                      >
                        <img
                          src={thumbnail}
                          alt=""
                          loading="lazy"
                          className="h-10 w-16 rounded object-cover border border-gray-700/40"
                        />
                      </button>
                    ) : (
                      <img
                        src={thumbnail}
                        alt=""
                        loading="lazy"
                        className="shrink-0 h-10 w-16 rounded object-cover border border-gray-700/40"
                      />
                    ))}
                  {onSeekTimestamp && typeof frame.timestamp === "number" ? (
                    <button
                      type="button"
                      onClick={() => onSeekTimestamp(timestamp)}
                      title={t("image.videoSeekTo")}
                      className="shrink-0 text-blue-500 hover:underline bg-transparent border-0 cursor-pointer px-0"
                    >
                      [{frame.index ?? idx + 1}] {formatTimestamp(timestamp)}
                    </button>
                  ) : (
                    <span className="shrink-0 text-gray-500">
                      [{frame.index ?? idx + 1}] {formatTimestamp(timestamp)}
                    </span>
                  )}
                  <span className="break-words">{frame.analysis ?? ""}</span>
                </div>
              );
            })}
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
