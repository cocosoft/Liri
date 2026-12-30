/**
 * W6：本机扩展反馈收件箱（只读列表/回放）。
 */
import { useCallback, useEffect, useState } from "react";

export interface FeedbackInboxItem {
  id: string;
  size: number;
  modifiedAt: string;
  eventCount?: number;
  note?: string;
}

export default function ExtensionFeedbackInboxPanel() {
  const [items, setItems] = useState<FeedbackInboxItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [content, setContent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const [candidateStatus, setCandidateStatus] = useState<string | null>(null);

  const loadItems = useCallback(async (): Promise<void> => {
    try {
      const response = await fetch("/v1/extensions/feedback");
      const data = response.ok
        ? ((await response.json()) as { items?: FeedbackInboxItem[] })
        : null;
      if (Array.isArray(data?.items)) setItems(data.items);
    } catch {
      // @ignore-catch — 收件箱读取失败按空处理，不阻塞工作台
    }
  }, []);

  useEffect(() => {
    void loadItems();
  }, [loadItems]);

  const openItem = async (id: string): Promise<void> => {
    setSelectedId(id);
    setContent(null);
    setError(null);
    try {
      const response = await fetch(
        `/v1/extensions/feedback/${encodeURIComponent(id)}`,
      );
      const data = (await response.json().catch(() => null)) as {
        item?: { json?: unknown };
        error?: { message?: string };
      } | null;
      if (!response.ok) {
        throw new Error(data?.error?.message ?? "反馈读取失败");
      }
      setContent(
        typeof data?.item?.json === "string"
          ? data.item.json
          : JSON.stringify(data?.item ?? {}),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const createCandidate = async (id: string): Promise<void> => {
    setCandidateStatus(null);
    try {
      const response = await fetch(
        `/v1/extensions/feedback/${encodeURIComponent(id)}/candidate`,
        { method: "POST" },
      );
      const data = (await response.json().catch(() => null)) as {
        candidate?: { id?: string; result?: string };
        error?: { message?: string };
      } | null;
      if (!response.ok) {
        throw new Error(data?.error?.message ?? "转为候选失败");
      }
      setCandidateStatus(
        `已转为候选：${data?.candidate?.id ?? ""}（${data?.candidate?.result ?? "created"}）`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const removeItem = async (id: string): Promise<void> => {
    try {
      const response = await fetch(
        `/v1/extensions/feedback/${encodeURIComponent(id)}`,
        { method: "DELETE" },
      );
      if (!response.ok) return;
      setItems((prev) => prev.filter((item) => item.id !== id));
      if (selectedId === id) {
        setSelectedId(null);
        setContent(null);
      }
    } catch {
      // @ignore-catch — 删除失败保留当前列表，用户可重试
    }
  };

  if (items.length === 0) return null;
  return (
    <section
      data-testid="extension-feedback-inbox-panel"
      className="mb-4 rounded-lg border border-gray-200 p-3 text-xs dark:border-gray-700"
    >
      <div className="mb-2 flex items-center gap-2">
        <h3 className="text-sm font-semibold">本机反馈收件箱</h3>
        <button
          type="button"
          onClick={() => void loadItems()}
          className="rounded border border-gray-200 px-2 py-0.5 hover:border-blue-400 hover:text-blue-600 dark:border-gray-700"
        >
          刷新列表
        </button>
      </div>
      <ul className="space-y-1">
        {items.map((item) => (
          <li key={item.id} className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void openItem(item.id)}
              className={`flex-1 rounded border px-2 py-1 text-left hover:border-blue-400 ${
                selectedId === item.id
                  ? "border-blue-400"
                  : "border-gray-100 dark:border-gray-700"
              }`}
            >
              <span className="font-medium">{item.id}</span>
              <span className="ml-2 text-gray-500">
                {item.modifiedAt} · {item.size} bytes
                {item.eventCount !== undefined
                  ? ` · ${item.eventCount} 条事件`
                  : ""}
              </span>
              {item.note && (
                <span className="ml-2 text-gray-600 dark:text-gray-300">
                  「{item.note}」
                </span>
              )}
            </button>
            <button
              type="button"
              aria-label={`删除反馈 ${item.id}`}
              onClick={() => void removeItem(item.id)}
              className="rounded border border-gray-200 px-2 py-1 hover:border-red-400 hover:text-red-600 dark:border-gray-700"
            >
              删除
            </button>
          </li>
        ))}
      </ul>
      {error && (
        <p role="alert" className="mt-2 text-red-600">
          {error}
        </p>
      )}
      {content && (
        <>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard
                  .writeText(content)
                  .then(() => setCopyStatus("已复制反馈 JSON"))
                  .catch(() => setCopyStatus("复制失败，请手动选择"));
              }}
              className="rounded border border-gray-200 px-2 py-1 hover:border-blue-400 hover:text-blue-600 dark:border-gray-700"
            >
              复制反馈 JSON
            </button>
            <button
              type="button"
              onClick={() => {
                const blob = new Blob([content], {
                  type: "application/json",
                });
                const url = URL.createObjectURL(blob);
                const anchor = document.createElement("a");
                anchor.href = url;
                anchor.download = `extension-feedback-replay-${Date.now()}.json`;
                anchor.click();
                URL.revokeObjectURL(url);
              }}
              className="rounded border border-gray-200 px-2 py-1 hover:border-blue-400 hover:text-blue-600 dark:border-gray-700"
            >
              下载反馈 JSON
            </button>
            {selectedId && (
              <button
                type="button"
                onClick={() => void createCandidate(selectedId)}
                className="rounded border border-gray-200 px-2 py-1 hover:border-blue-400 hover:text-blue-600 dark:border-gray-700"
              >
                转为 Badcase 候选
              </button>
            )}
            {candidateStatus && (
              <span
                role="status"
                data-testid="feedback-candidate-status"
                className="text-gray-500"
              >
                {candidateStatus}
              </span>
            )}
            {copyStatus && (
              <span role="status" className="text-gray-500">
                {copyStatus}
              </span>
            )}
          </div>
          <pre
            data-testid="extension-feedback-inbox-content"
            className="mt-2 max-h-48 overflow-auto rounded border border-gray-200 p-2 dark:border-gray-700"
          >
            {content}
          </pre>
        </>
      )}
    </section>
  );
}
