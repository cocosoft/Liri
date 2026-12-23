import { useEffect, useRef, useState, useMemo, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { useFileStore } from "../../stores/fileStore";
import { useNavigationStore } from "../../stores/navigationStore";
import { useToastStore } from "../../stores/toastStore";
import { SkeletonTable } from "../common/Skeleton";
import SearchInput from "../common/SearchInput";
import { fileService } from "../../services/fileService";
import type {
  FileEntry,
  FileCategory,
  FilePreview,
  FileStats,
} from "../../types";
import type { FileReadDetail } from "../../services/fileService";
import FileListView from "./FileListView";
import DirectoryTree from "./DirectoryTree";
import DetailedFileList from "./DetailedFileList";
import CodePreview from "../ChatArea/CodePreview";
import HtmlPreview from "../ChatArea/HtmlPreview";
import ImagePreview from "../ChatArea/ImagePreview";
import MarkdownRenderer from "../ChatArea/MarkdownRenderer";
import MarkdownFrontmatterView from "../ChatArea/markdown/MarkdownFrontmatterView";
import OfficePreview from "../ChatArea/OfficePreview";
import PdfPreview from "../ChatArea/PdfPreview";
import { parseMarkdownFrontmatter } from "./office/markdownFrontmatter";
import { currentLocale } from "../../utils/format";
import { formatJsonContent } from "../../utils/jsonPreview";
import { handleClientError } from "../../utils/handleError";
import {
  downloadPreviewFile,
  openPreviewFileInSystem,
} from "../../utils/previewFileActions";

/**
 * 格式化文件大小
 */
function formatSize(bytes?: number): string {
  if (bytes === undefined || bytes === null) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024)
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/**
 * 格式化日期
 */
function formatDate(ts?: number): string {
  if (!ts) return "";
  return new Date(ts).toLocaleString(currentLocale(), {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

type ViewMode = "grid" | "list";

/** 分类配置（P0 去重：不呈现知识库分类——raw/ 底层目录归知识库「数据源」管，跳转走工具栏「前往知识库」） */
const CATEGORY_CONFIG: Partial<
  Record<
    FileCategory,
    { labelKey: string; icon: string; color: string; path: string }
  >
> = {
  all: { labelKey: "common.all", icon: "🗂️", color: "bg-gray-500", path: "" },
  output: {
    labelKey: "files.catOutput",
    icon: "📤",
    color: "bg-blue-500",
    path: "output",
  },
  downloads: {
    labelKey: "files.catDownloads",
    icon: "📥",
    color: "bg-green-500",
    path: "downloads",
  },
  attachments: {
    labelKey: "files.catAttachments",
    icon: "📁",
    color: "bg-purple-500",
    path: "attachments",
  },
  memory: {
    labelKey: "files.memory",
    icon: "🧠",
    color: "bg-pink-500",
    path: "memory",
  },
  inbound: {
    labelKey: "files.zoneInbound",
    icon: "📥",
    color: "bg-teal-500",
    path: "inbound",
  },
  media: {
    labelKey: "files.zoneMedia",
    icon: "🎬",
    color: "bg-red-500",
    path: "media",
  },
  artifact: {
    labelKey: "files.zoneArtifact",
    icon: "🔧",
    color: "bg-indigo-500",
    path: "artifact",
  },
  notebook: {
    labelKey: "files.zoneNotebook",
    icon: "📓",
    color: "bg-yellow-500",
    path: "notebook",
  },
};

/** 目录树根配置（`labelKey` 由渲染处 t() 解析） */
/** Markdown 预览/源码切换按钮样式 */
const filePagePreviewButtonClass = (active: boolean) =>
  `rounded px-2 py-0.5 transition-colors ${
    active
      ? "bg-blue-600 text-white"
      : "text-gray-600 hover:bg-gray-200 dark:text-gray-300 dark:hover:bg-gray-700"
  }`;

/** 由预览组件自行从 /api/file/stream 读取内容的文件类型（不走文本读取） */
const FILE_EXPLORER_SELF_LOADING_TYPES: ReadonlyArray<FilePreview["type"]> = [
  "image",
  "html",
  "pdf",
  "docx",
  "xlsx",
  "pptx",
];

/** 头部「复制内容」只对直接持有文本内容的类型展示 */
const FILE_EXPLORER_TEXT_PREVIEW_TYPES: ReadonlyArray<FilePreview["type"]> = [
  "code",
  "yaml",
  "text",
  "json",
  "markdown",
];

const TREE_ROOTS = [
  { key: "all", labelKey: "files.rootAll", path: "", icon: "🗂️" },
  { key: "output", labelKey: "files.catOutput", path: "output", icon: "📤" },
  {
    key: "downloads",
    labelKey: "files.catDownloads",
    path: "downloads",
    icon: "📥",
  },
  {
    key: "attachments",
    labelKey: "files.catAttachments",
    path: "attachments",
    icon: "📁",
  },
  { key: "memory", labelKey: "files.memory", path: "memory", icon: "🧠" },
];

/**
 * 文件探索页面
 * 集成目录树侧边栏 + 网格/列表双视图 + 文件管理(Registry)视图
 */
function FileExplorerPage() {
  const { t } = useTranslation();
  const {
    entries,
    currentPath,
    currentCategory,
    currentWorkspace,
    workspaces,
    isLoading,
    error,
    uploading,
    selectedFile,
    loadDir,
    navigateTo,
    goUp,
    uploadFile,
    selectFile,
    setCategory,
    loadWorkspaces,
    setWorkspace,
    sendToAI,
    saveToKnowledge,
    saveToMemory,
  } = useFileStore();

  const setActivePage = useNavigationStore((s) => s.setActivePage);
  const navigate = useNavigate();
  const addToast = useToastStore((s) => s.addToast);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [searchQuery, setSearchQuery] = useState("");
  // 2026-12-07：全局搜索点击文件结果 → 带着关键词进入文件页（消费一次后清空）
  const pendingFileSearch = useNavigationStore((s) => s.pendingFileSearch);
  const setPendingFileSearch = useNavigationStore(
    (s) => s.setPendingFileSearch,
  );
  useEffect(() => {
    if (!pendingFileSearch) return;
    setSearchQuery(pendingFileSearch);
    setPendingFileSearch(null);
  }, [pendingFileSearch, setPendingFileSearch]);
  const [activeMenu, setActiveMenu] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [viewMode, setViewMode] = useState<ViewMode>("grid");
  const [previewFile, setPreviewFile] = useState<FilePreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [fileStats, setFileStats] = useState<FileStats | null>(null);
  const [showRegistry, setShowRegistry] = useState(false);
  const [showTree, setShowTree] = useState(true);
  const retryCountRef = useRef(0);
  const FILE_EXPLORER_MAX_RETRIES = 5;

  /** 初始化加载（带重试机制：后端可能还未启动完成） */
  useEffect(() => {
    const loadWithRetry = async () => {
      try {
        await loadDir(currentPath);
        // 加载成功后重置重试计数
        retryCountRef.current = 0;
      } catch {
        // 加载失败时重试
        if (retryCountRef.current < FILE_EXPLORER_MAX_RETRIES) {
          retryCountRef.current++;
          const delay = Math.min(
            1000 * Math.pow(2, retryCountRef.current - 1),
            8000,
          );
          setTimeout(loadWithRetry, delay);
        }
      }
    };

    loadWithRetry();
    loadWorkspaces();
    fileService
      .getFileStats()
      .then(setFileStats)
      .catch(() => {});
  }, []);

  /** 过滤和排序条目 */
  const sortedEntries = useMemo(() => {
    const filtered = entries.filter((entry) => {
      if (!searchQuery) return true;
      return entry.name.toLowerCase().includes(searchQuery.toLowerCase());
    });

    return [...filtered].sort((a, b) => {
      if (a.type === "directory" && b.type !== "directory") return -1;
      if (a.type !== "directory" && b.type === "directory") return 1;
      return a.name.localeCompare(b.name);
    });
  }, [entries, searchQuery]);

  /** 获取文件预览类型 */
  const getFilePreviewType = useCallback(
    (fileName: string): FilePreview["type"] => {
      const ext = fileName.split(".").pop()?.toLowerCase() || "";
      const imageExts = ["jpg", "jpeg", "png", "gif", "bmp", "webp", "svg"];
      const codeExts = [
        "js",
        "ts",
        "tsx",
        "jsx",
        "py",
        "java",
        "cpp",
        "c",
        "go",
        "rs",
        "rb",
        "php",
        "swift",
        "kt",
        "scala",
        "hs",
        "lua",
        "pl",
        "pm",
        "r",
        "m",
        "h",
        "hpp",
        "css",
        "scss",
        "less",
        "sh",
        "bash",
        "zsh",
        "ps1",
        "bat",
        "cmd",
        "sql",
        "graphql",
        "proto",
        "gradle",
      ];
      const jsonExts = ["json", "jsonc"];
      const yamlExts = ["yaml", "yml"];
      const markdownExts = ["md", "markdown", "mdx"];
      const htmlExts = ["html", "htm"];
      const pdfExts = ["pdf"];
      const docxExts = ["docx", "doc"];
      const xlsxExts = ["xlsx", "xlsm", "xls"];
      const pptxExts = ["pptx", "ppt"];

      if (imageExts.includes(ext)) return "image";
      if (htmlExts.includes(ext)) return "html";
      if (pdfExts.includes(ext)) return "pdf";
      if (docxExts.includes(ext)) return "docx";
      if (xlsxExts.includes(ext)) return "xlsx";
      if (pptxExts.includes(ext)) return "pptx";
      if (codeExts.includes(ext)) return "code";
      if (jsonExts.includes(ext)) return "json";
      if (yamlExts.includes(ext)) return "yaml";
      if (markdownExts.includes(ext)) return "markdown";
      return "text";
    },
    [],
  );

  /** 处理文件预览 */
  const handlePreview = useCallback(
    async (entry: { name: string; path: string; size?: number }) => {
      try {
        setPreviewLoading(true);
        const fileType = getFilePreviewType(entry.name);

        // 图片/HTML/PDF/Office 二进制预览由对应预览组件经 /api/file/stream 自行读取，
        // 不经过 /v1/files/read 按文本读取（二进制会被当文本解码而损坏）
        if (FILE_EXPLORER_SELF_LOADING_TYPES.includes(fileType)) {
          setPreviewFile({
            name: entry.name,
            path: entry.path,
            content: "",
            type: fileType,
            size: entry.size,
          });
          return;
        }

        const detail: FileReadDetail = await fileService.readFileDetail(
          entry.path,
        );

        setPreviewFile({
          name: entry.name,
          path: entry.path,
          content: detail.content,
          type: fileType,
          size: entry.size,
        });
      } catch (e) {
        addToast("error", t("files.toastPreviewFailed", { error: String(e) }));
      } finally {
        setPreviewLoading(false);
      }
    },
    [getFilePreviewType, addToast, t],
  );

  /** 关闭预览 */
  const closePreview = useCallback(() => {
    setPreviewFile(null);
  }, []);

  /** 处理文件/目录点击 */
  const handleItemClick = useCallback(
    (entry: FileEntry) => {
      if (entry.type === "directory") {
        // P1-1：目录导航用 relPath（相对），不用绝对 path（后端 resolveStorePath 会越权拦截）
        navigateTo(entry.relPath ?? entry.path);
        selectFile(null);
      } else {
        selectFile({ name: entry.name, path: entry.path });
      }
    },
    [navigateTo, selectFile],
  );

  /** 处理上传按钮点击 */
  const handleUploadClick = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  /** 处理文件选择（P1-3：input 声明 multiple，循环上传全部所选文件，对齐拖拽行为） */
  const handleFileChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files ?? []);
      files.forEach((file) => uploadFile(file));
      e.target.value = "";
    },
    [uploadFile],
  );

  /** 拖拽上传处理 */
  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  }, []);

  const handleDragLeave = useCallback(() => {
    setIsDragging(false);
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setIsDragging(false);
      const files = Array.from(e.dataTransfer.files);
      files.forEach((file) => uploadFile(file));
    },
    [uploadFile],
  );

  /** 发送给 AI */
  const handleSendToAI = useCallback(
    async (filePath: string) => {
      try {
        await sendToAI(filePath);
        addToast("success", t("files.toastSentToAI"));
        setActivePage("chat");
      } catch (e) {
        addToast("error", t("files.toastSendFailed", { error: String(e) }));
      }
    },
    [sendToAI, addToast, setActivePage, t],
  );

  /** 存入知识库（成功/失败 toast 已在 fileStore 集中处理，此处仅触发） */
  const handleSaveToKnowledge = useCallback(
    async (filePath: string) => {
      try {
        await saveToKnowledge(filePath);
      } catch (e) {
        addToast("error", t("files.toastSaveFailed", { error: String(e) }));
      }
    },
    [saveToKnowledge, addToast, t],
  );

  /** 存入记忆 */
  const handleSaveToMemory = useCallback(
    async (filePath: string) => {
      try {
        await saveToMemory(filePath);
        addToast("success", t("files.toastSavedToMemory"));
      } catch (e) {
        addToast("error", t("files.toastSaveFailed", { error: String(e) }));
      }
    },
    [saveToMemory, addToast, t],
  );

  /** 目录树导航 */
  const handleTreeNavigate = useCallback(
    (path: string) => {
      navigateTo(path);
    },
    [navigateTo],
  );

  /** 根目录切换 */
  const handleRootChange = useCallback(
    (key: string) => {
      setCategory(key as FileCategory);
      setShowRegistry(false);
    },
    [setCategory],
  );

  const isFileSelected = (entry: { name: string; path: string }) => {
    return selectedFile?.path === entry.path;
  };

  const treeRoots = TREE_ROOTS.map((r) => ({ ...r, label: t(r.labelKey) }));

  return (
    <div className="flex-1 overflow-y-auto bg-gray-50 dark:bg-gray-900">
      <div className="max-w-6xl mx-auto p-6">
        {/* ====== 页面标题 ====== */}
        <div className="flex items-center justify-between mb-4">
          <div>
            <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">
              {t("files.hubTitle")}
            </h1>
            <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
              {currentWorkspace
                ? t("files.workspaceLine", { name: currentWorkspace.name })
                : t("files.noWorkspace")}
            </p>
          </div>
          <div className="flex gap-3 items-center">
            {/* 目录树切换 */}
            <button
              onClick={() => setShowTree(!showTree)}
              className={`px-3 py-2 text-sm rounded-lg transition-colors ${
                showTree
                  ? "bg-gray-200 dark:bg-gray-700 text-gray-700 dark:text-gray-300"
                  : "bg-gray-200 dark:bg-gray-700 text-gray-700 dark:text-gray-300 hover:bg-gray-300 dark:hover:bg-gray-600"
              }`}
              title={showTree ? t("files.hideTree") : t("files.showTree")}
            >
              {showTree ? "📂" : "📁"}
            </button>
            {/* 视图切换：网格/列表 */}
            <div className="flex rounded-lg border border-gray-300 dark:border-gray-600 overflow-hidden">
              <button
                onClick={() => setViewMode("grid")}
                className={`px-3 py-1.5 text-sm transition-colors ${
                  viewMode === "grid"
                    ? "bg-blue-600 text-white"
                    : "bg-white dark:bg-gray-800 text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700"
                }`}
                title={t("files.gridView")}
              >
                ▦
              </button>
              <button
                onClick={() => setViewMode("list")}
                className={`px-3 py-1.5 text-sm transition-colors ${
                  viewMode === "list"
                    ? "bg-blue-600 text-white"
                    : "bg-white dark:bg-gray-800 text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700"
                }`}
                title={t("files.listView")}
              >
                ☰
              </button>
            </div>
            {/* 文件管理(Registry) */}
            <button
              onClick={() => {
                setShowRegistry(!showRegistry);
                if (!showRegistry) {
                  fileService
                    .getFileStats()
                    .then(setFileStats)
                    .catch(() => {});
                }
              }}
              className={`px-4 py-2 text-sm rounded-lg transition-colors ${
                showRegistry
                  ? "bg-blue-600 text-white"
                  : "bg-gray-200 dark:bg-gray-700 text-gray-700 dark:text-gray-300 hover:bg-gray-300 dark:hover:bg-gray-600"
              }`}
            >
              {t("files.registryToggle")}
            </button>
            <button
              onClick={() => {
                setActivePage("knowledge");
                navigate("/knowledge");
              }}
              className="px-4 py-2 text-sm bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg transition-colors"
            >
              {t("files.goToKnowledge")}
            </button>
            <button
              onClick={() => setActivePage("chat")}
              className="px-4 py-2 text-sm bg-blue-600 hover:bg-blue-700 text-white rounded-lg transition-colors"
            >
              {t("files.backToChat")}
            </button>
          </div>
        </div>

        {/* ====== 分类标签栏 ====== */}
        <div className="flex border-b border-gray-200 dark:border-gray-700 overflow-x-auto mb-4">
          {Object.entries(CATEGORY_CONFIG).map(([key, config]) => (
            <button
              key={key}
              onClick={() => {
                setCategory(key as FileCategory);
                if (
                  ["inbound", "media", "artifact", "notebook"].includes(key)
                ) {
                  setShowRegistry(true);
                  fileService
                    .getFileStats()
                    .then(setFileStats)
                    .catch(() => {});
                } else {
                  setShowRegistry(false);
                }
              }}
              className={`flex items-center gap-2 px-4 py-3 text-sm font-medium transition-colors whitespace-nowrap ${
                currentCategory === key
                  ? "text-blue-600 dark:text-blue-400 border-b-2 border-blue-600 dark:border-blue-400 bg-blue-50 dark:bg-blue-900/20"
                  : "text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 hover:bg-gray-100 dark:hover:bg-gray-800"
              }`}
            >
              <span>{config.icon}</span>
              <span>{t(config.labelKey)}</span>
            </button>
          ))}
        </div>

        {/* ====== 主内容区 ====== */}
        <div className="min-h-[400px]">
          {showRegistry ? (
            <FileListView />
          ) : (
            <div className="flex gap-0">
              {showTree && (
                <DirectoryTree
                  currentPath={currentPath}
                  onNavigate={handleTreeNavigate}
                  roots={treeRoots}
                  currentRoot={currentCategory}
                  onRootChange={handleRootChange}
                />
              )}
              <div className="flex-1 min-w-0">
                {/* 统计概览 */}
                {fileStats && !showRegistry && (
                  <div className="flex items-center gap-6 px-4 py-2 mb-3 border rounded-lg bg-gradient-to-r from-blue-50 to-purple-50 dark:from-blue-900/10 dark:to-purple-900/10 border-gray-200 dark:border-gray-700">
                    <span className="text-sm text-gray-500 dark:text-gray-400">
                      {t("files.statsTotalFiles")}{" "}
                      <strong className="text-gray-700 dark:text-gray-300">
                        {fileStats.totalFiles}
                      </strong>
                    </span>
                    <span className="text-sm text-gray-500 dark:text-gray-400">
                      {t("files.statsTotalSize")}{" "}
                      <strong className="text-gray-700 dark:text-gray-300">
                        {formatSize(fileStats.totalSize)}
                      </strong>
                    </span>
                    <span className="text-sm text-gray-500 dark:text-gray-400">
                      {t("files.statsTodayInbound")}{" "}
                      <strong className="text-gray-700 dark:text-gray-300">
                        {fileStats.todayInbound}
                      </strong>
                    </span>
                    <span className="text-sm text-gray-500 dark:text-gray-400">
                      {t("files.statsDedupSaved")}{" "}
                      <strong className="text-gray-700 dark:text-gray-300">
                        {t("files.times", { count: fileStats.dedupSaved })}
                      </strong>
                      {fileStats.dedupSize > 0 && (
                        <span className="text-gray-400 ml-1">
                          ({formatSize(fileStats.dedupSize)})
                        </span>
                      )}
                    </span>
                  </div>
                )}

                {/* 工具栏 */}
                <div className="flex items-center justify-between py-2 mb-3">
                  <div className="flex items-center gap-3">
                    <SearchInput
                      value={searchQuery}
                      onChange={setSearchQuery}
                      placeholder={t("files.filterPlaceholder")}
                      className="w-64"
                    />
                    <div className="relative">
                      <button
                        onClick={() =>
                          setActiveMenu(
                            activeMenu === "workspace" ? null : "workspace",
                          )
                        }
                        className="flex items-center gap-2 px-3 py-1.5 text-sm bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700"
                      >
                        <span>📁</span>
                        <span>
                          {currentWorkspace?.name || t("files.selectWorkspace")}
                        </span>
                        <span className="text-gray-400">▼</span>
                      </button>
                      {activeMenu === "workspace" && (
                        <div className="absolute top-full left-0 mt-1 w-48 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg shadow-lg z-10">
                          {workspaces.map((ws) => (
                            <button
                              key={ws.id}
                              onClick={() => {
                                setWorkspace(ws);
                                setActiveMenu(null);
                              }}
                              className={`w-full px-3 py-2 text-left text-sm hover:bg-gray-100 dark:hover:bg-gray-700 ${
                                currentWorkspace?.id === ws.id
                                  ? "bg-blue-50 dark:bg-blue-900/20"
                                  : ""
                              }`}
                            >
                              {ws.name}
                            </button>
                          ))}
                          {workspaces.length === 0 && (
                            <div className="px-3 py-2 text-sm text-gray-500 dark:text-gray-400">
                              {t("files.noWorkspaceOption")}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="flex gap-2">
                    <button
                      onClick={goUp}
                      disabled={
                        currentPath.split("/").filter(Boolean).length <= 1
                      }
                      className="px-3 py-1.5 text-sm bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      {t("files.parentDir")}
                    </button>
                    <button
                      onClick={handleUploadClick}
                      disabled={uploading}
                      className="px-3 py-1.5 text-sm bg-green-600 hover:bg-green-700 text-white rounded-lg disabled:opacity-50 transition-colors"
                    >
                      {uploading ? t("files.uploading") : t("files.uploadFile")}
                    </button>
                    <input
                      ref={fileInputRef}
                      type="file"
                      onChange={handleFileChange}
                      className="hidden"
                      multiple
                    />
                  </div>
                </div>

                {/* 文件列表 */}
                <div
                  onDragOver={handleDragOver}
                  onDragLeave={handleDragLeave}
                  onDrop={handleDrop}
                >
                  {isDragging && (
                    <div className="p-8 border-2 border-dashed border-green-500 bg-green-50 dark:bg-green-900/20 rounded-lg text-center">
                      <p className="text-lg font-medium text-green-600 dark:text-green-400">
                        {t("files.dropToUpload")}
                      </p>
                    </div>
                  )}
                  {isLoading ? (
                    <div className="p-6">
                      <SkeletonTable />
                    </div>
                  ) : error ? (
                    <div className="text-center py-12">
                      <p className="text-red-500 dark:text-red-400 mb-2">
                        {error}
                      </p>
                      <p className="text-sm text-gray-500 dark:text-gray-400 mb-4">
                        {t("files.backendHint")}
                      </p>
                      <button
                        onClick={() => loadDir(currentPath)}
                        className="px-4 py-2 text-sm bg-blue-600 hover:bg-blue-700 text-white rounded-lg transition-colors"
                      >
                        {t("files.reload")}
                      </button>
                    </div>
                  ) : sortedEntries.length === 0 ? (
                    <div className="text-center py-12">
                      <p className="text-gray-500 dark:text-gray-400">
                        {t("files.noFiles")}
                      </p>
                      <p className="text-sm text-gray-400 dark:text-gray-500 mt-2">
                        {currentCategory === "all"
                          ? t("files.emptyAll")
                          : currentCategory === "output"
                            ? t("files.emptyOutput")
                            : currentCategory === "downloads"
                              ? t("files.emptyDownloads")
                              : currentCategory === "attachments"
                                ? t("files.emptyAttachments")
                                : t("files.dropHint")}
                      </p>
                    </div>
                  ) : viewMode === "list" ? (
                    <DetailedFileList
                      entries={sortedEntries}
                      selectedFile={selectedFile}
                      loading={isLoading}
                      onItemClick={handleItemClick}
                      onPreview={(entry) => handlePreview(entry)}
                      onSendToAI={handleSendToAI}
                      onSaveToKnowledge={handleSaveToKnowledge}
                      onSaveToMemory={handleSaveToMemory}
                    />
                  ) : (
                    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                      {sortedEntries.map((entry) => (
                        <div
                          key={entry.path}
                          onClick={() => handleItemClick(entry)}
                          className={`relative p-4 rounded-xl border-2 transition-all cursor-pointer ${
                            isFileSelected(entry)
                              ? "border-blue-500 bg-blue-50 dark:bg-blue-900/20"
                              : "border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 hover:border-gray-300 dark:hover:border-gray-600"
                          }`}
                        >
                          <div className="flex items-start justify-between mb-2">
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="text-2xl flex-shrink-0">
                                {entry.type === "directory" ? "📁" : "📄"}
                              </span>
                              <span className="font-medium text-gray-900 dark:text-gray-100 truncate text-sm">
                                {entry.name}
                              </span>
                            </div>
                          </div>
                          <div className="text-xs text-gray-500 dark:text-gray-400 mb-3 flex items-center gap-1.5">
                            {entry.type === "file" && entry.size === 0 ? (
                              // P2-3：0 字节文件显示空标记（对齐 DetailedFileList）
                              <span className="inline-flex items-center px-1.5 py-0.5 rounded text-xs font-medium bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400">
                                {t("files.emptyFileBadge")}
                              </span>
                            ) : (
                              <span>{formatSize(entry.size)}</span>
                            )}
                            <span className="mx-0.5">|</span>
                            <span>{formatDate(entry.modified_at)}</span>
                          </div>
                          {entry.type === "file" && (
                            <div className="flex flex-col gap-1.5">
                              <div className="flex gap-1.5">
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handlePreview(entry);
                                  }}
                                  disabled={previewLoading}
                                  className="flex-1 px-2 py-1 text-xs bg-gray-500 hover:bg-gray-600 text-white rounded-md transition-colors disabled:opacity-50"
                                >
                                  {t("files.previewBtn")}
                                </button>
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleSendToAI(entry.path);
                                  }}
                                  className="flex-1 px-2 py-1 text-xs bg-blue-500 hover:bg-blue-600 text-white rounded-md transition-colors"
                                >
                                  🤖 AI
                                </button>
                              </div>
                              <div className="flex gap-1.5">
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleSaveToKnowledge(entry.path);
                                  }}
                                  className="flex-1 px-2 py-1 text-xs bg-orange-500 hover:bg-orange-600 text-white rounded-md transition-colors"
                                >
                                  {t("files.knowledgeBtn")}
                                </button>
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleSaveToMemory(entry.path);
                                  }}
                                  className="flex-1 px-2 py-1 text-xs bg-pink-500 hover:bg-pink-600 text-white rounded-md transition-colors"
                                >
                                  {t("files.memoryBtn")}
                                </button>
                              </div>
                            </div>
                          )}
                          {entry.type === "directory" && (
                            <div className="text-xs text-gray-400 dark:text-gray-500 text-center py-2">
                              {t("files.clickEnter")}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* ====== 文件预览弹窗 ====== */}
        {previewFile && (
          <FilePreviewModal
            preview={previewFile}
            onClose={closePreview}
            onSendToAI={handleSendToAI}
            onSaveToKnowledge={handleSaveToKnowledge}
          />
        )}
      </div>
    </div>
  );
}

/**
 * 文件预览弹窗属性
 */
interface FilePreviewModalProps {
  preview: FilePreview;
  onClose: () => void;
  onSendToAI: (path: string) => void;
  onSaveToKnowledge: (path: string) => void;
}

/**
 * 文件预览弹窗组件
 * 根据文件类型选择不同的渲染方式：
 * - image: 复用 ImagePreview（鉴权读取 + 缩放拖拽）
 * - code: 代码预览（复用 CodePreview，按文件路径识别语法）
 * - markdown: frontmatter 字段展示 + MarkdownRenderer/CodePreview 预览源码切换
 * - json: 格式化 JSON（复用 CodePreview）
 * - yaml: 代码预览（复用 CodePreview）
 * - html: 复用 HtmlPreview（静态安全 / 交互沙箱 / 源码）
 * - pdf: 复用 PdfPreview（带鉴权读取二进制 + 逐页 canvas）
 * - docx/xlsx/pptx: 复用 OfficePreview（按路径读取二进制并直渲）
 * - text: 纯文本显示
 */
function FilePreviewModal({
  preview,
  onClose,
  onSendToAI,
  onSaveToKnowledge,
}: FilePreviewModalProps) {
  const { t } = useTranslation();
  const [copySuccess, setCopySuccess] = useState(false);
  const [markdownAsSource, setMarkdownAsSource] = useState(false);
  useEffect(() => {
    setMarkdownAsSource(false);
  }, [preview.path]);

  const handleCopyContent = async () => {
    try {
      await navigator.clipboard.writeText(preview.content);
      setCopySuccess(true);
      setTimeout(() => setCopySuccess(false), 2000);
    } catch {
      /* ignore */
    }
  };

  /** 是否为直接持有文本内容的类型（可复制） */
  const isTextContent = FILE_EXPLORER_TEXT_PREVIEW_TYPES.includes(preview.type);

  // 图片渲染
  if (preview.type === "image") {
    return (
      <ModalOverlay onClose={onClose}>
        <ModalHeader
          preview={preview}
          onClose={onClose}
          onSendToAI={onSendToAI}
          onSaveToKnowledge={onSaveToKnowledge}
          onCopy={handleCopyContent}
          copySuccess={copySuccess}
          showCopy={false}
        />
        <div className="relative flex min-h-0 flex-1 flex-col">
          <ImagePreview file={preview} />
        </div>
      </ModalOverlay>
    );
  }

  // JSON 渲染（格式化）
  if (preview.type === "json") {
    return (
      <ModalOverlay onClose={onClose}>
        <ModalHeader
          preview={preview}
          onClose={onClose}
          onSendToAI={onSendToAI}
          onSaveToKnowledge={onSaveToKnowledge}
          onCopy={handleCopyContent}
          copySuccess={copySuccess}
          showCopy={isTextContent}
        />
        <div className="min-h-0 flex-1">
          <CodePreview
            key={preview.path}
            code={formatJsonContent(preview.content)}
            filePath={preview.path}
            language="json"
          />
        </div>
      </ModalOverlay>
    );
  }

  // Markdown 渲染（frontmatter 字段展示 + 预览/源码切换）
  if (preview.type === "markdown") {
    const parsedMarkdown = parseMarkdownFrontmatter(preview.content);
    return (
      <ModalOverlay onClose={onClose}>
        <ModalHeader
          preview={preview}
          onClose={onClose}
          onSendToAI={onSendToAI}
          onSaveToKnowledge={onSaveToKnowledge}
          onCopy={handleCopyContent}
          copySuccess={copySuccess}
          showCopy={isTextContent}
        />
        <div className="flex shrink-0 items-center justify-end gap-1 border-b border-gray-200 bg-gray-50 px-4 py-1.5 text-xs dark:border-gray-700 dark:bg-gray-900">
          <button
            type="button"
            data-testid="file-page-markdown-preview"
            aria-pressed={!markdownAsSource}
            onClick={() => setMarkdownAsSource(false)}
            className={filePagePreviewButtonClass(!markdownAsSource)}
          >
            {t("office.markdownViewPreview", "预览")}
          </button>
          <button
            type="button"
            data-testid="file-page-markdown-source"
            aria-pressed={markdownAsSource}
            onClick={() => setMarkdownAsSource(true)}
            className={filePagePreviewButtonClass(markdownAsSource)}
          >
            {t("office.markdownViewSource", "源码")}
          </button>
        </div>
        {markdownAsSource ? (
          <div className="min-h-0 flex-1">
            <CodePreview
              key={preview.path}
              code={preview.content}
              filePath={preview.path}
              language="markdown"
            />
          </div>
        ) : (
          <div className="flex-1 overflow-auto p-4 max-w-none">
            <MarkdownFrontmatterView
              fields={parsedMarkdown.fields}
              raw={parsedMarkdown.raw}
            />
            <MarkdownRenderer
              content={parsedMarkdown.body}
              baseFilePath={preview.path}
            />
          </div>
        )}
      </ModalOverlay>
    );
  }

  // HTML 渲染（静态安全 / 交互沙箱 / 源码）
  if (preview.type === "html") {
    return (
      <ModalOverlay onClose={onClose}>
        <ModalHeader
          preview={preview}
          onClose={onClose}
          onSendToAI={onSendToAI}
          onSaveToKnowledge={onSaveToKnowledge}
          onCopy={handleCopyContent}
          copySuccess={copySuccess}
          showCopy={false}
        />
        <div className="flex-1 min-h-0">
          <HtmlPreview key={preview.path} file={preview} />
        </div>
      </ModalOverlay>
    );
  }

  // PDF 渲染（逐页 canvas）
  if (preview.type === "pdf") {
    return (
      <ModalOverlay onClose={onClose}>
        <ModalHeader
          preview={preview}
          onClose={onClose}
          onSendToAI={onSendToAI}
          onSaveToKnowledge={onSaveToKnowledge}
          onCopy={handleCopyContent}
          copySuccess={copySuccess}
          showCopy={false}
        />
        <div className="flex-1 min-h-0">
          <PdfPreview key={preview.path} file={preview} />
        </div>
      </ModalOverlay>
    );
  }

  // Word / Excel / PowerPoint 渲染
  if (
    preview.type === "docx" ||
    preview.type === "xlsx" ||
    preview.type === "pptx"
  ) {
    return (
      <ModalOverlay onClose={onClose}>
        <ModalHeader
          preview={preview}
          onClose={onClose}
          onSendToAI={onSendToAI}
          onSaveToKnowledge={onSaveToKnowledge}
          onCopy={handleCopyContent}
          copySuccess={copySuccess}
          showCopy={false}
        />
        <div className="flex min-h-0 flex-1 flex-col">
          <OfficePreview key={preview.path} file={preview} />
        </div>
      </ModalOverlay>
    );
  }

  // code / yaml / text — 使用语法高亮渲染
  const language =
    preview.language ||
    (preview.type === "yaml"
      ? "yaml"
      : preview.type === "code"
        ? undefined
        : "text");
  return (
    <ModalOverlay onClose={onClose}>
      <ModalHeader
        preview={preview}
        onClose={onClose}
        onSendToAI={onSendToAI}
        onSaveToKnowledge={onSaveToKnowledge}
        onCopy={handleCopyContent}
        copySuccess={copySuccess}
        showCopy={isTextContent}
      />
      <div className="min-h-0 flex-1">
        <CodePreview
          key={preview.path}
          code={preview.content}
          filePath={preview.path}
          language={language || "text"}
        />
      </div>
    </ModalOverlay>
  );
}

/**
 * 模态框遮罩层
 */
function ModalOverlay({
  children,
  onClose,
}: {
  children: React.ReactNode;
  onClose: () => void;
}) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="relative w-[90vw] h-[85vh] bg-white dark:bg-gray-800 rounded-xl shadow-2xl flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );
}

/**
 * 模态框头部
 */
interface ModalHeaderProps {
  preview: FilePreview;
  onClose: () => void;
  onSendToAI: (path: string) => void;
  onSaveToKnowledge: (path: string) => void;
  onCopy: () => void;
  copySuccess: boolean;
  showCopy: boolean;
}

function ModalHeader({
  preview,
  onClose,
  onSendToAI,
  onSaveToKnowledge,
  onCopy,
  copySuccess,
  showCopy,
}: ModalHeaderProps) {
  const { t } = useTranslation();
  const addToast = useToastStore((s) => s.addToast);

  const handleDownload = async () => {
    try {
      await downloadPreviewFile(preview.path, preview.name);
    } catch (err) {
      handleClientError(err, {
        module: "components:views:FileExplorerPage",
        action: "download",
      });
      addToast("error", t("office.downloadFailed", "下载失败"));
    }
  };

  const handleOpenWithSystem = async () => {
    try {
      await openPreviewFileInSystem(preview.path);
    } catch (err) {
      handleClientError(err, {
        module: "components:views:FileExplorerPage",
        action: "openWithSystem",
      });
      addToast("error", t("office.openWithSystemFailed", "用系统应用打开失败"));
    }
  };

  return (
    <div className="flex items-center justify-between px-5 py-3 border-b border-gray-200 dark:border-gray-700">
      <div className="flex items-center gap-3 min-w-0">
        <FileTypeBadge type={preview.type} />
        <h3 className="text-base font-semibold text-gray-900 dark:text-gray-100 truncate">
          {preview.name}
        </h3>
        {preview.size !== undefined && (
          <span className="text-xs text-gray-400 font-mono flex-shrink-0">
            {formatSize(preview.size)}
          </span>
        )}
      </div>
      <div className="flex items-center gap-2">
        {showCopy && (
          <button
            onClick={onCopy}
            className="px-3 py-1.5 text-sm bg-gray-500 hover:bg-gray-600 text-white rounded-lg transition-colors"
          >
            {copySuccess ? t("files.copiedBadge") : t("files.copyContent")}
          </button>
        )}
        <button
          type="button"
          data-testid="file-page-download"
          onClick={() => void handleDownload()}
          title={t("office.download", "下载")}
          className="px-2 py-1.5 text-sm text-gray-600 hover:bg-gray-200 dark:text-gray-300 dark:hover:bg-gray-700 rounded-lg transition-colors"
        >
          {t("office.download", "下载")}
        </button>
        <button
          type="button"
          data-testid="file-page-open-system"
          onClick={() => void handleOpenWithSystem()}
          title={t("office.openWithSystemHint", "用系统应用打开")}
          className="px-2 py-1.5 text-sm text-gray-600 hover:bg-gray-200 dark:text-gray-300 dark:hover:bg-gray-700 rounded-lg transition-colors"
        >
          {t("office.openWithSystem", "系统打开")}
        </button>
        <button
          onClick={() => onSendToAI(preview.path)}
          className="px-3 py-1.5 text-sm bg-blue-500 hover:bg-blue-600 text-white rounded-lg transition-colors"
        >
          {t("files.sendToAIBtn")}
        </button>
        <button
          onClick={() => onSaveToKnowledge(preview.path)}
          className="px-3 py-1.5 text-sm bg-orange-500 hover:bg-orange-600 text-white rounded-lg transition-colors"
        >
          {t("files.saveToKnowledgeBtn")}
        </button>
        <button
          onClick={onClose}
          className="p-1.5 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 rounded-lg hover:bg-gray-200 dark:hover:bg-gray-700 transition-colors"
        >
          <svg
            className="w-5 h-5"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M6 18L18 6M6 6l12 12"
            />
          </svg>
        </button>
      </div>
    </div>
  );
}

/**
 * 文件类型徽标
 */
function FileTypeBadge({ type }: { type: FilePreview["type"] }) {
  const { t } = useTranslation();
  const badges: Record<
    string,
    { label?: string; labelKey?: string; color: string }
  > = {
    image: {
      labelKey: "files.typeImage",
      color:
        "bg-green-100 text-green-700 dark:bg-green-900 dark:text-green-300",
    },
    code: {
      labelKey: "files.typeCode",
      color: "bg-blue-100 text-blue-700 dark:bg-blue-900 dark:text-blue-300",
    },
    markdown: {
      label: "Markdown",
      color:
        "bg-purple-100 text-purple-700 dark:bg-purple-900 dark:text-purple-300",
    },
    json: {
      label: "JSON",
      color:
        "bg-amber-100 text-amber-700 dark:bg-amber-900 dark:text-amber-300",
    },
    yaml: {
      label: "YAML",
      color: "bg-cyan-100 text-cyan-700 dark:bg-cyan-900 dark:text-cyan-300",
    },
    text: {
      labelKey: "files.typeText",
      color: "bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300",
    },
    pdf: {
      label: "PDF",
      color: "bg-red-100 text-red-700 dark:bg-red-900 dark:text-red-300",
    },
    docx: {
      labelKey: "files.typeDoc",
      color: "bg-blue-100 text-blue-700 dark:bg-blue-900 dark:text-blue-300",
    },
    pptx: {
      labelKey: "files.typePpt",
      color:
        "bg-orange-100 text-orange-700 dark:bg-orange-900 dark:text-orange-300",
    },
  };
  const badge = badges[type] || badges.text;
  const label = badge.labelKey ? t(badge.labelKey) : (badge.label ?? "");

  return (
    <span
      className={`px-2 py-0.5 text-xs font-medium rounded-full ${badge.color}`}
    >
      {label}
    </span>
  );
}

export default FileExplorerPage;
