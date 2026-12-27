/**
 * Phase 2.4：项目右栏工作区只读文件面板。
 * 浏览当前会话工作区（effectiveCwd）目录，点击文件后读取文本预览。
 */
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  workspaceFilesService,
  type WorkspaceDirectoryEntry,
  type WorkspaceFileSearchResult,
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
  const [previewPageLines, setPreviewPageLines] = useState(0);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [highlightLine, setHighlightLine] = useState<number | null>(null);
  const highlightRef = useRef<HTMLDivElement | null>(null);
  const [lineInput, setLineInput] = useState("1");
  const [truncated, setTruncated] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const versionRef = useRef<string | null>(null);
  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState<string | null>(null);
  const [searchResults, setSearchResults] = useState<
    WorkspaceFileSearchResult["matches"]
  >([]);
  const [searchTruncated, setSearchTruncated] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [changesTruncated, setChangesTruncated] = useState(false);
  const searchSeqRef = useRef(0);
  const previewSeqRef = useRef(0);
  const refreshSearchRef = useRef<() => void>(() => {});
  const refreshPreviewRef = useRef<() => void>(() => {});
  const pollInFlightRef = useRef(false);

  const clearSearch = () => {
    searchSeqRef.current += 1;
    setSearchInput("");
    setSearchQuery(null);
    setSearchResults([]);
    setSearchTruncated(false);
    setSearching(false);
    setSearchError(null);
  };

  useEffect(() => {
    setCurrentPath("");
    setPreviewPath(null);
    setPreviewText(null);
    setPreviewImage(null);
    setPreviewOffset(1);
    setPreviewEof(true);
    setPreviewPageLines(0);
    setPreviewLoading(false);
    setHighlightLine(null);
    setLineInput("1");
    previewSeqRef.current += 1;
    searchSeqRef.current += 1;
    setSearchInput("");
    setSearchQuery(null);
    setSearchResults([]);
    setSearchTruncated(false);
    setSearching(false);
    setSearchError(null);
    setChangesTruncated(false);
  }, [sessionId]);

  useEffect(() => {
    if (highlightLine === null) return;
    highlightRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [highlightLine]);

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
        setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, currentPath, refreshTick]);

  // Phase 2.5：路径版本轮询（changes 失效信号）——目录变化自动刷新列表，
  // 搜索模式检查工作区根并重跑当前搜索。
  const searchActive = searchQuery !== null;
  useEffect(() => {
    if (!sessionId) return;
    versionRef.current = null;
    setChangesTruncated(false);
    let cancelled = false;
    const pollPath = searchActive ? undefined : currentPath || undefined;
    const poll = async () => {
      if (pollInFlightRef.current || document.hidden) return;
      pollInFlightRef.current = true;
      try {
        const result = await workspaceFilesService.changes(
          sessionId,
          pollPath,
          versionRef.current ?? undefined
        );
        if (cancelled) return;
        setChangesTruncated(result.truncated);
        if (versionRef.current !== null && result.changed) {
          if (searchActive) refreshSearchRef.current();
          else setRefreshTick((n) => n + 1);
          refreshPreviewRef.current();
        }
        versionRef.current = result.version;
      } catch {
        // @ignore-catch — 变更检测失败不打断文件浏览（保留手动刷新）
      } finally {
        pollInFlightRef.current = false;
      }
    };
    const onVisibilityChange = () => {
      if (!document.hidden) void poll();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    void poll();
    const timer = setInterval(() => void poll(), 5000);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [sessionId, currentPath, searchActive]);

  if (!sessionId) {
    return (
      <div className="p-4 text-xs text-gray-500 dark:text-gray-400">
        {t("projects.filesNoSession")}
      </div>
    );
  }

  const loadPreviewPage = async (
    targetPath: string,
    offset: number,
    seq: number = ++previewSeqRef.current,
    highlightTarget?: number,
  ) => {
    setError(null);
    setPreviewLoading(true);
    try {
      const page = await workspaceFilesService.read(sessionId, targetPath, {
        offset,
      });
      if (seq !== previewSeqRef.current) return;
      setPreviewOffset(page.offset);
      setPreviewEof(page.eof);
      setPreviewPageLines(Math.max(1, page.lines));
      setLineInput(String(page.offset));
      setPreviewText(page.text);
      if (
        highlightTarget !== undefined &&
        highlightTarget >= page.offset &&
        highlightTarget < page.offset + page.lines
      ) {
        setHighlightLine(highlightTarget);
      } else {
        setHighlightLine(null);
      }
      setPreviewLoading(false);
    } catch (e) {
      if (seq !== previewSeqRef.current) return;
      setError(e instanceof Error ? e.message : String(e));
      setPreviewLoading(false);
    }
  };

  const openFilePreview = async (target: string) => {
    const seq = ++previewSeqRef.current;
    setPreviewPath(target);
    setPreviewText(null);
    setPreviewImage(null);
    setPreviewOffset(1);
    setPreviewEof(true);
    setPreviewPageLines(0);
    setPreviewLoading(true);
    setLineInput("1");
    setError(null);
    const imageMime = imageMimeFor(target);
    if (imageMime) {
      try {
        const payload = await workspaceFilesService.readBytes(sessionId, target);
        if (seq !== previewSeqRef.current) return;
        setPreviewImage(`data:${imageMime};base64,${payload.dataBase64}`);
        setPreviewLoading(false);
      } catch (e) {
        if (seq !== previewSeqRef.current) return;
        setError(e instanceof Error ? e.message : String(e));
        setPreviewLoading(false);
      }
      return;
    }
    await loadPreviewPage(target, 1, seq);
  };

  const handleEntryClick = async (entry: WorkspaceDirectoryEntry) => {
    if (entry.kind === "directory") {
      previewSeqRef.current += 1;
      setPreviewPath(null);
      setPreviewText(null);
      setPreviewImage(null);
      setPreviewLoading(false);
      setCurrentPath((p) => joinPath(p, entry.name));
      return;
    }
    if (entry.kind !== "file") return;
    await openFilePreview(joinPath(currentPath, entry.name));
  };

  const runSearch = async (queryOverride?: string) => {
    const query = (queryOverride ?? searchInput).trim();
    if (!query) {
      clearSearch();
      return;
    }
    const seq = ++searchSeqRef.current;
    setSearchQuery(query);
    setSearchResults([]);
    setSearchTruncated(false);
    setSearching(true);
    setSearchError(null);
    try {
      const result = await workspaceFilesService.search(sessionId, query);
      if (seq !== searchSeqRef.current) return;
      setSearchResults(result.matches);
      setSearchTruncated(result.truncated);
    } catch (e) {
      if (seq !== searchSeqRef.current) return;
      setSearchError(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === searchSeqRef.current) setSearching(false);
    }
  };
  refreshSearchRef.current = () => {
    if (searchQuery !== null) void runSearch(searchQuery);
  };

  const handleSearchResultClick = async (
    match: WorkspaceFileSearchResult["matches"][number],
  ) => {
    if (match.kind === "directory") {
      previewSeqRef.current += 1;
      clearSearch();
      setPreviewPath(null);
      setPreviewText(null);
      setPreviewImage(null);
      setPreviewLoading(false);
      setCurrentPath(match.path);
      return;
    }
    await openFilePreview(match.path);
  };

  const jumpToLine = async () => {
    if (!sessionId || !previewPath) return;
    const target = Number.parseInt(lineInput, 10);
    if (!Number.isFinite(target) || target < 1) return;
    await loadPreviewPage(previewPath, target, undefined, target);
  };

  const goPrevPage = () => {
    if (!previewPath) return;
    const step = Math.max(1, previewPageLines);
    void loadPreviewPage(previewPath, Math.max(1, previewOffset - step));
  };

  const goNextPage = () => {
    if (!previewPath) return;
    const step = Math.max(1, previewPageLines);
    void loadPreviewPage(previewPath, previewOffset + step);
  };

  const reloadCurrentPreview = () => {
    if (!previewPath) return;
    if (previewImage !== null) {
      void openFilePreview(previewPath);
    } else {
      void loadPreviewPage(previewPath, previewOffset);
    }
  };
  refreshPreviewRef.current = reloadCurrentPreview;

  const handleRefresh = () => {
    if (searchQuery !== null) void runSearch(searchQuery);
    else setRefreshTick((n) => n + 1);
    reloadCurrentPreview();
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
            onClick={handleRefresh}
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

      <div className="flex items-center gap-1">
        <input
          aria-label={t("projects.filesSearchPlaceholder")}
          placeholder={t("projects.filesSearchPlaceholder")}
          value={searchInput}
          onChange={(e) => setSearchInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void runSearch();
          }}
          className="min-w-0 flex-1 rounded border border-gray-200 bg-white px-2 py-1 text-[11px] text-gray-700 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300"
        />
        <button
          type="button"
          onClick={() => void runSearch()}
          className="shrink-0 rounded border border-gray-200 px-2 py-1 text-[11px] text-gray-600 hover:bg-gray-100 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
        >
          {t("projects.filesSearch")}
        </button>
        {searchQuery !== null && (
          <button
            type="button"
            onClick={clearSearch}
            className="shrink-0 rounded border border-gray-200 px-2 py-1 text-[11px] text-gray-500 hover:bg-gray-100 dark:border-gray-700 dark:text-gray-400 dark:hover:bg-gray-800"
          >
            {t("projects.filesClearSearch")}
          </button>
        )}
      </div>

      {changesTruncated && (
        <div className="text-[11px] text-amber-600 dark:text-amber-400">
          {t("projects.filesChangesTruncated")}
        </div>
      )}

      {searchQuery !== null ? (
        <div className="flex flex-col gap-1">
          {searching && (
            <div className="text-gray-400">{t("projects.filesSearching")}</div>
          )}
          {searchError && (
            <div className="rounded bg-red-50 p-2 text-red-600 dark:bg-red-900/20 dark:text-red-400">
              {searchError}
            </div>
          )}
          {!searching && !searchError && searchResults.length === 0 && (
            <div className="text-gray-400">{t("projects.filesSearchEmpty")}</div>
          )}
          {searchResults.length > 0 && (
            <ul className="divide-y divide-gray-100 dark:divide-gray-800">
              {searchResults.map((match) => (
                <li key={`${match.kind}:${match.path}`}>
                  <button
                    type="button"
                    onClick={() => void handleSearchResultClick(match)}
                    className="flex w-full items-center gap-2 px-1 py-1.5 text-left text-gray-700 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-800"
                  >
                    <span className="shrink-0 text-gray-400">
                      {match.kind === "directory" ? "📁" : "📄"}
                    </span>
                    <span className="truncate">{match.path}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {searchTruncated && (
            <div className="text-[11px] text-amber-600 dark:text-amber-400">
              {t("projects.filesSearchTruncated")}
            </div>
          )}
        </div>
      ) : (
        <>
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
            {entries.map((entry) =>
              entry.kind === "symlink" ? (
                <li key={`${entry.kind}:${entry.name}`}>
                  <div
                    title={t("projects.filesSymlink")}
                    aria-label={`${t("projects.filesSymlink")}: ${entry.name}`}
                    className="flex w-full cursor-not-allowed items-center gap-2 px-1 py-1.5 text-left text-gray-400 dark:text-gray-500"
                  >
                    <span className="shrink-0">🔗</span>
                    <span className="truncate">{entry.name}</span>
                  </div>
                </li>
              ) : (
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
              ),
            )}
          </ul>

          {truncated && (
            <div className="text-[11px] text-amber-600 dark:text-amber-400">
              {t("projects.filesTruncated")}
            </div>
          )}
        </>
      )}

      {previewPath && (
        <div className="mt-1 rounded border border-gray-200 dark:border-gray-700">
          <div className="flex items-center justify-between gap-2 border-b border-gray-200 px-2 py-1 font-mono text-[11px] text-gray-500 dark:border-gray-700 dark:text-gray-400">
            <span className="truncate">{previewPath}</span>
            {!previewImage && (
              <span className="flex shrink-0 items-center gap-1">
                {previewLoading && previewText !== null && (
                  <span className="text-gray-400">
                    {t("projects.filesLoading")}
                  </span>
                )}
                <button
                  type="button"
                  disabled={previewLoading || previewOffset <= 1}
                  onClick={goPrevPage}
                  className="rounded border border-gray-200 px-1.5 py-0.5 hover:bg-gray-100 disabled:opacity-40 dark:border-gray-700 dark:hover:bg-gray-800"
                >
                  {t("projects.filesPrevPage")}
                </button>
                <button
                  type="button"
                  disabled={previewLoading || previewEof}
                  onClick={goNextPage}
                  className="rounded border border-gray-200 px-1.5 py-0.5 hover:bg-gray-100 disabled:opacity-40 dark:border-gray-700 dark:hover:bg-gray-800"
                >
                  {t("projects.filesNextPage")}
                </button>
                <input
                  aria-label={t("projects.filesJumpLine")}
                  value={lineInput}
                  onChange={(e) => setLineInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !previewLoading) void jumpToLine();
                  }}
                  className="w-12 rounded border border-gray-200 px-1 py-0.5 text-right text-[11px] dark:border-gray-700 dark:bg-gray-800"
                />
                <button
                  type="button"
                  disabled={previewLoading}
                  onClick={() => void jumpToLine()}
                  className="rounded border border-gray-200 px-1.5 py-0.5 hover:bg-gray-100 disabled:opacity-40 dark:border-gray-700 dark:hover:bg-gray-800"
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
              {previewText.split("\n").map((line, index) => {
                const lineNumber = previewOffset + index;
                const isHighlighted = lineNumber === highlightLine;
                return (
                  <div
                    key={index}
                    data-line-number={lineNumber}
                    data-highlighted={isHighlighted ? "true" : undefined}
                    ref={isHighlighted ? highlightRef : undefined}
                    className={`flex ${
                      isHighlighted
                        ? "-mx-1 rounded bg-amber-100 px-1 dark:bg-amber-900/30"
                        : ""
                    }`}
                  >
                    <span className="w-9 shrink-0 select-none pr-2 text-right text-gray-400 dark:text-gray-500">
                      {lineNumber}
                    </span>
                    <span className="whitespace-pre-wrap break-words">
                      {line || " "}
                    </span>
                  </div>
                );
              })}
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
