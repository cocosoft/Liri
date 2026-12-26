/**
 * Phase 2.4：项目右栏工作区只读文件面板。
 * 浏览当前会话工作区（effectiveCwd）目录，点击文件后读取文本预览。
 */
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  workspaceFilesService,
  type WorkspaceDirectoryEntry,
} from "@/services/workspaceFilesService";

function joinPath(base: string, name: string): string {
  return base ? `${base}/${name}` : name;
}

function parentPath(path: string): string {
  const index = path.lastIndexOf("/");
  return index >= 0 ? path.slice(0, index) : "";
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  svg: "image/svg+xml",
};

function imageMimeFor(path: string): string | null {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  return IMAGE_MIME_BY_EXT[ext] ?? null;
}

export function ProjectWorkspaceFilesPanel({
  sessionId,
}: {
  sessionId: string | null;
}) {
  const { t } = useTranslation();
  const [currentPath, setCurrentPath] = useState("");
  const [entries, setEntries] = useState<WorkspaceDirectoryEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const [previewText, setPreviewText] = useState<string | null>(null);
  const [previewImage, setPreviewImage] = useState<string | null>(null);
  const [previewOffset, setPreviewOffset] = useState(1);
  const [previewEof, setPreviewEof] = useState(true);
  const [lineInput, setLineInput] = useState("1");
  const [truncated, setTruncated] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const versionRef = useRef<string | null>(null);

  useEffect(() => {
    setCurrentPath("");
    setPreviewPath(null);
    setPreviewText(null);
    setPreviewImage(null);
    setPreviewOffset(1);
    setPreviewEof(true);
    setLineInput("1");
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    workspaceFilesService
      .list(sessionId, currentPath || undefined)
      .then((listing) => {
        if (cancelled) return;
        setEntries(listing.entries);
        setTruncated(listing.truncated);
      })
      .catch((e) => {
        if (cancelled) return;
        setEntries([]);
        setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, currentPath, refreshTick]);

  // Phase 2.5：路径版本轮询（changes 失效信号）——目录变化时自动刷新列表
  useEffect(() => {
    if (!sessionId) return;
    versionRef.current = null;
    let cancelled = false;
    const poll = async () => {
      try {
        const result = await workspaceFilesService.changes(
          sessionId,
          currentPath || undefined,
          versionRef.current ?? undefined
        );
        if (cancelled) return;
        if (versionRef.current !== null && result.changed) {
          setRefreshTick((n) => n + 1);
        }
        versionRef.current = result.version;
      } catch {
        // @ignore-catch — 变更检测失败不打断文件浏览（保留手动刷新）
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 5000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [sessionId, currentPath]);

  if (!sessionId) {
    return (
      <div className="p-4 text-xs text-gray-500 dark:text-gray-400">
        {t("projects.filesNoSession")}
      </div>
    );
  }

  const handleEntryClick = async (entry: WorkspaceDirectoryEntry) => {
    if (entry.kind === "directory") {
      setPreviewPath(null);
      setPreviewText(null);
      setPreviewImage(null);
      setCurrentPath((p) => joinPath(p, entry.name));
      return;
    }
    if (entry.kind !== "file") return;
    const target = joinPath(currentPath, entry.name);
    setPreviewPath(target);
    setPreviewText(null);
    setPreviewImage(null);
    setPreviewOffset(1);
    setPreviewEof(true);
    setLineInput("1");
    setError(null);
    try {
      const imageMime = imageMimeFor(target);
      if (imageMime) {
        const payload = await workspaceFilesService.readBytes(sessionId, target);
        setPreviewImage(`data:${imageMime};base64,${payload.dataBase64}`);
      } else {
        const page = await workspaceFilesService.read(sessionId, target, {
          offset: 1,
        });
        setPreviewOffset(page.offset);
        setPreviewEof(page.eof);
        setLineInput(String(page.offset));
        setPreviewText(page.text);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const jumpToLine = async () => {
    if (!sessionId || !previewPath) return;
    const target = Number.parseInt(lineInput, 10);
    if (!Number.isFinite(target) || target < 1) return;
    setError(null);
    try {
      const page = await workspaceFilesService.read(sessionId, previewPath, {
        offset: target,
      });
      setPreviewOffset(page.offset);
      setPreviewEof(page.eof);
      setLineInput(String(page.offset));
      setPreviewText(page.text);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="flex flex-col gap-2 p-2 text-xs">
      <div className="flex items-center justify-between gap-2">
        <div className="truncate font-medium text-gray-600 dark:text-gray-300">
          {currentPath ? `/${currentPath}` : t("projects.filesRoot")}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            aria-label={t("projects.filesRefresh")}
            title={t("projects.filesRefresh")}
            onClick={() => setRefreshTick((n) => n + 1)}
            className="rounded border border-gray-200 px-1.5 py-0.5 text-gray-500 hover:bg-gray-100 dark:border-gray-700 dark:text-gray-400 dark:hover:bg-gray-800"
          >
            ↻
          </button>
          {currentPath && (
            <button
              type="button"
              onClick={() => {
                setPreviewPath(null);
                setPreviewText(null);
                setPreviewImage(null);
                setCurrentPath(parentPath(currentPath));
              }}
              className="rounded border border-gray-200 px-2 py-0.5 text-gray-500 hover:bg-gray-100 dark:border-gray-700 dark:text-gray-400 dark:hover:bg-gray-800"
            >
              {t("projects.filesBack")}
            </button>
          )}
        </div>
      </div>

      {loading && (
        <div className="text-gray-400">{t("projects.filesLoading")}</div>
      )}
      {error && (
        <div className="rounded bg-red-50 p-2 text-red-600 dark:bg-red-900/20 dark:text-red-400">
          {error}
        </div>
      )}
      {!loading && entries.length === 0 && !error && (
        <div className="text-gray-400">{t("projects.filesEmpty")}</div>
      )}

      <ul className="divide-y divide-gray-100 dark:divide-gray-800">
        {entries.map((entry) => (
          <li key={`${entry.kind}:${entry.name}`}>
            <button
              type="button"
              onClick={() => void handleEntryClick(entry)}
              className="flex w-full items-center gap-2 px-1 py-1.5 text-left text-gray-700 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-800"
            >
              <span className="shrink-0 text-gray-400">
                {entry.kind === "directory" ? "📁" : "📄"}
              </span>
              <span className="truncate">{entry.name}</span>
            </button>
          </li>
        ))}
      </ul>

      {truncated && (
        <div className="text-[11px] text-amber-600 dark:text-amber-400">
          {t("projects.filesTruncated")}
        </div>
      )}

      {previewPath && (
        <div className="mt-1 rounded border border-gray-200 dark:border-gray-700">
          <div className="flex items-center justify-between gap-2 border-b border-gray-200 px-2 py-1 font-mono text-[11px] text-gray-500 dark:border-gray-700 dark:text-gray-400">
            <span className="truncate">{previewPath}</span>
            {!previewImage && (
              <span className="flex shrink-0 items-center gap-1">
                <input
                  aria-label={t("projects.filesJumpLine")}
                  value={lineInput}
                  onChange={(e) => setLineInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void jumpToLine();
                  }}
                  className="w-12 rounded border border-gray-200 px-1 py-0.5 text-right text-[11px] dark:border-gray-700 dark:bg-gray-800"
                />
                <button
                  type="button"
                  onClick={() => void jumpToLine()}
                  className="rounded border border-gray-200 px-1.5 py-0.5 hover:bg-gray-100 dark:border-gray-700 dark:hover:bg-gray-800"
                >
                  {t("projects.filesJump")}
                </button>
              </span>
            )}
          </div>
          {previewImage ? (
            <img
              alt={previewPath}
              src={previewImage}
              className="max-h-72 max-w-full object-contain p-2"
            />
          ) : previewText === null ? (
            <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words p-2 text-[11px] text-gray-700 dark:text-gray-300">
              {t("projects.filesLoading")}
            </pre>
          ) : (
            <div className="max-h-72 overflow-auto p-2 font-mono text-[11px] leading-5 text-gray-700 dark:text-gray-300">
              {previewText.split("\n").map((line, index) => (
                <div key={index} className="flex">
                  <span className="w-9 shrink-0 select-none pr-2 text-right text-gray-400 dark:text-gray-500">
                    {previewOffset + index}
                  </span>
                  <span className="whitespace-pre-wrap break-words">
                    {line || " "}
                  </span>
                </div>
              ))}
            </div>
          )}
          {!previewImage && !previewEof && (
            <div className="border-t border-gray-200 px-2 py-1 text-[11px] text-amber-600 dark:border-gray-700 dark:text-amber-400">
              {t("projects.filesMoreLines")}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
