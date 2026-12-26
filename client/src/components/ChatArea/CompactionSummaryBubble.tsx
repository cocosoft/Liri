import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { LiriEvent, Message } from "../../types";
import { trajectoryService } from "../../services/trajectoryService";
import { handleClientError } from "../../utils/handleError";
import { stripSystemInfoTags } from "../../utils/messageBoundaryTags";

export interface CompactionEventRange {
  fromSeq: number;
  toSeq: number;
}

/** 从压缩摘要正文提取被折叠的 seq 区间（如 `折叠区间 seq 1913–4293`） */
export function parseCompactionEventRange(
  text: string
): CompactionEventRange | null {
  const match = text.match(/折叠区间\s*seq\s*(\d+)\s*[–—-]\s*(\d+)/);
  if (!match) return null;
  const fromSeq = Number(match[1]);
  const toSeq = Number(match[2]);
  if (
    !Number.isInteger(fromSeq) ||
    !Number.isInteger(toSeq) ||
    fromSeq <= 0 ||
    toSeq < fromSeq
  ) {
    return null;
  }
  return { fromSeq, toSeq };
}

function eventPreview(event: LiriEvent): string {
  const data = (event.data ?? {}) as Record<string, unknown>;
  if (typeof data.content === "string" && data.content.trim()) {
    return data.content.slice(0, 400);
  }
  if (typeof data.message === "string" && data.message.trim()) {
    return data.message.slice(0, 400);
  }
  try {
    return JSON.stringify(data).slice(0, 400);
  } catch {
    // @ignore-catch — 事件载荷异常不可序列化时展示占位
    return "[unserializable]";
  }
}

function CompactionRawEventsModal({
  sessionId,
  range,
  onClose,
}: {
  sessionId: string;
  range: CompactionEventRange;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [events, setEvents] = useState<LiriEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    void trajectoryService
      .getEvents(sessionId, {
        fromSeq: range.fromSeq,
        toSeq: range.toSeq,
        limit: 500,
      })
      .then((res) => {
        if (cancelled) return;
        setEvents(res.events ?? []);
        setTruncated(res.hasMore === true);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(t("chat.compactionRawEventsFailed", "读取原始事件失败"));
        handleClientError(
          err,
          { module: "ui:compaction-summary", action: "loadRawEvents" },
          "warn"
        );
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, range.fromSeq, range.toSeq, t]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={t("chat.compactionRawEventsTitle", "被折叠的原始事件")}
      data-testid="compaction-raw-events-modal"
    >
      <div className="flex max-h-[80vh] w-[720px] max-w-[94vw] flex-col overflow-hidden rounded-xl bg-white shadow-xl dark:bg-gray-800">
        <div className="flex items-center justify-between border-b border-gray-200 px-4 py-3 dark:border-gray-700">
          <div className="text-sm font-medium text-gray-700 dark:text-gray-200">
            {t("chat.compactionRawEventsTitle", "被折叠的原始事件")} · seq{" "}
            {range.fromSeq}–{range.toSeq}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300"
            aria-label={t("chat.compactionRawEventsClose", "关闭")}
          >
            ×
          </button>
        </div>
        <div className="flex-1 overflow-y-auto p-4 text-xs">
          {loading && (
            <div className="text-gray-400">
              {t("chat.compactionRawEventsLoading", "加载原始事件中...")}
            </div>
          )}
          {error && <div className="mb-2 text-red-500">{error}</div>}
          {!loading && !error && events.length === 0 && (
            <div className="text-gray-400">
              {t("chat.compactionRawEventsEmpty", "该区间没有可读取的事件")}
            </div>
          )}
          {events.map((event) => (
            <div
              key={`${event.seq}-${event.type}`}
              className="border-b border-gray-100 py-1.5 last:border-b-0 dark:border-gray-700"
            >
              <div className="text-[10px] text-gray-400">
                #{event.seq} · {event.type} ·{" "}
                {new Date(event.time).toLocaleString()}
              </div>
              <pre className="whitespace-pre-wrap break-words text-[11px] text-gray-600 dark:text-gray-300">
                {eventPreview(event)}
              </pre>
            </div>
          ))}
          {truncated && (
            <div className="mt-2 text-[10px] text-amber-600 dark:text-amber-400">
              {t(
                "chat.compactionRawEventsTruncated",
                "仅显示前 500 条原始事件（只读）"
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** 压缩摘要折叠块：入口显示一行，点开摘要正文；支持查看被折叠的原始事件（只读） */
export default function CompactionSummaryBubble({
  message,
}: {
  message: Message;
}) {
  const { t } = useTranslation();
  const text = useMemo(
    () => stripSystemInfoTags(message.content ?? ""),
    [message.content]
  );
  const range = useMemo(() => parseCompactionEventRange(text), [text]);
  const [rawOpen, setRawOpen] = useState(false);

  return (
    <>
      <div className="max-w-none text-sm break-words">
        <details className="rounded-[10px] border border-gray-400/20 bg-gray-400/[0.04] px-2.5 py-1.5">
          <summary className="cursor-pointer select-none text-[11px] text-gray-500 dark:text-gray-400">
            📦 {t("chat.compactionSummary", "历史摘要（已压缩）")}
          </summary>
          <pre className="mt-1 max-h-[320px] overflow-y-auto whitespace-pre-wrap break-words text-[11px] leading-relaxed text-gray-600 dark:text-gray-300">
            {text}
          </pre>
          {range && (
            <div className="mt-1">
              <button
                type="button"
                data-testid="compaction-view-raw-events"
                onClick={() => setRawOpen(true)}
                className="rounded bg-gray-100 px-1.5 py-0.5 text-[10px] text-blue-600 hover:bg-gray-200 dark:bg-gray-700 dark:text-blue-300 dark:hover:bg-gray-600"
              >
                {t("chat.compactionViewRawEvents", "查看被折叠的原始事件")}
              </button>
            </div>
          )}
        </details>
      </div>
      {rawOpen && range && (
        <CompactionRawEventsModal
          sessionId={message.session_id}
          range={range}
          onClose={() => setRawOpen(false)}
        />
      )}
    </>
  );
}
