/**
 * W6：扩展 Badcase 反馈预览面板。
 *
 * 只调用宿主脱敏接口生成预览（不上传）；真实轨迹由宿主/会话侧提供 events，
 * 本组件默认空事件，仅用于工作台入口与用户备注预览。
 */
import { useRef, useState } from "react";

type FeedbackPreviewBody = {
  events?: unknown[];
  sessionId?: string;
  note?: string;
};

export interface ExtensionFeedbackPreviewPanelProps {
  events?: readonly unknown[];
  /** 当前会话 id；提供时由宿主端读取该会话尾部事件用于脱敏预览 */
  sessionId?: string;
  requestPreview?: (body: FeedbackPreviewBody) => Promise<string>;
  requestSave?: (
    body: FeedbackPreviewBody,
  ) => Promise<{ id?: string; path?: string; savedAt?: string }>;
}

async function defaultRequestSave(
  body: FeedbackPreviewBody,
): Promise<{ id?: string; path?: string; savedAt?: string }> {
  const response = await fetch("/v1/extensions/feedback/save", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await response.json().catch(() => null)) as {
    saved?: { id?: string; path?: string; savedAt?: string };
    error?: { message?: string };
  } | null;
  if (!response.ok) {
    throw new Error(data?.error?.message ?? "反馈保存失败");
  }
  return data?.saved ?? {};
}

async function defaultRequestPreview(
  body: FeedbackPreviewBody,
): Promise<string> {
  const response = await fetch("/v1/extensions/feedback/preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await response.json().catch(() => null)) as {
    feedback?: { json?: unknown };
    error?: { message?: string };
  } | null;
  if (!response.ok) {
    throw new Error(data?.error?.message ?? "反馈预览生成失败");
  }
  return typeof data?.feedback?.json === "string"
    ? data.feedback.json
    : JSON.stringify(data?.feedback ?? {});
}

export default function ExtensionFeedbackPreviewPanel({
  events = [],
  sessionId,
  requestPreview,
  requestSave,
}: ExtensionFeedbackPreviewPanelProps) {
  const [note, setNote] = useState("");
  const [preview, setPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const [saveStatus, setSaveStatus] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const lastBodyRef = useRef<FeedbackPreviewBody | null>(null);

  const saveToInbox = async (): Promise<void> => {
    if (saving || !lastBodyRef.current) return;
    setSaving(true);
    setSaveStatus(null);
    try {
      const saved = await (requestSave ?? defaultRequestSave)(
        lastBodyRef.current,
      );
      setSaveStatus(
        saved.id ? `已保存到本机反馈箱：${saved.id}` : "已保存到本机反馈箱",
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const copyPreview = async (): Promise<void> => {
    if (!preview) return;
    try {
      await navigator.clipboard.writeText(preview);
      setCopyStatus("已复制到剪贴板");
    } catch {
      // @ignore-catch — 剪贴板不可用时仅提示，不阻断反馈流程
      setCopyStatus("复制失败，请手动选择文本");
    }
  };

  const downloadPreview = (): void => {
    if (!preview) return;
    const blob = new Blob([preview], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `extension-feedback-${Date.now()}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const hasInput = Boolean(sessionId) || events.length > 0;
  const submit = async (): Promise<void> => {
    if (busy) return;
    // #2708：无当前会话且无 events 时明确阻止，不发送空数组制造 0 事件假成功
    if (!hasInput) {
      setError("当前没有可用会话或事件，无法生成反馈预览");
      setPreview(null);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const body = sessionId
        ? {
            sessionId,
            ...(note.trim() ? { note: note.trim() } : {}),
          }
        : {
            events: [...events],
            ...(note.trim() ? { note: note.trim() } : {}),
          };
      lastBodyRef.current = body;
      setSaveStatus(null);
      const json = await (requestPreview ?? defaultRequestPreview)(body);
      setPreview(json);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPreview(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <details
      data-testid="extension-feedback-preview-panel"
      className="mb-4 rounded-lg border border-gray-200 p-3 text-xs dark:border-gray-700"
    >
      <summary className="cursor-pointer text-sm font-semibold">
        反馈预览（脱敏）
      </summary>
      <p className="mt-2 text-gray-500 dark:text-gray-400">
        预览仅在本机生成脱敏 JSON，不会自动上传；密钥与用户路径会被替换。
      </p>
      <textarea
        aria-label="反馈备注"
        value={note}
        onChange={(event) => setNote(event.target.value)}
        placeholder="补充问题描述（可选）"
        className="mt-2 w-full rounded border border-gray-200 p-1.5 text-xs dark:border-gray-700 dark:bg-gray-800"
        rows={2}
      />
      <button
        type="button"
        disabled={busy || !hasInput}
        title={!hasInput ? "当前没有可用会话或事件" : undefined}
        onClick={() => void submit()}
        className="mt-2 rounded border border-gray-200 px-2 py-1 hover:border-blue-400 hover:text-blue-600 disabled:opacity-50 dark:border-gray-700"
      >
        {busy ? "生成中…" : "生成脱敏反馈预览"}
      </button>
      {!hasInput && (
        <p className="mt-2 text-gray-500 dark:text-gray-400">
          当前没有可用会话或事件，无法生成反馈预览。
        </p>
      )}
      {error && (
        <p role="alert" className="mt-2 text-red-600">
          {error}
        </p>
      )}
      {preview && (
        <>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void copyPreview()}
              className="rounded border border-gray-200 px-2 py-1 hover:border-blue-400 hover:text-blue-600 dark:border-gray-700"
            >
              复制 JSON
            </button>
            <button
              type="button"
              onClick={downloadPreview}
              className="rounded border border-gray-200 px-2 py-1 hover:border-blue-400 hover:text-blue-600 dark:border-gray-700"
            >
              下载 JSON
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => void saveToInbox()}
              className="rounded border border-gray-200 px-2 py-1 hover:border-blue-400 hover:text-blue-600 disabled:opacity-50 dark:border-gray-700"
            >
              {saving ? "保存中…" : "保存到本机反馈箱"}
            </button>
            {saveStatus && (
              <span
                role="status"
                data-testid="feedback-save-status"
                className="text-gray-500 dark:text-gray-400"
              >
                {saveStatus}
              </span>
            )}
            {copyStatus && (
              <span role="status" className="text-gray-500 dark:text-gray-400">
                {copyStatus}
              </span>
            )}
          </div>
          <pre
            data-testid="extension-feedback-preview-output"
            className="mt-2 max-h-48 overflow-auto rounded border border-gray-200 p-2 dark:border-gray-700"
          >
            {preview}
          </pre>
        </>
      )}
    </details>
  );
}
