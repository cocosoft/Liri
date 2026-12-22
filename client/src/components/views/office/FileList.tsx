/**
 * FileList — 文档列表组件
 * 虚拟滚动 + 搜索过滤 + 上传按钮 + hover 操作（重命名/删除）+ 拖拽
 */

import { useState, useMemo, useCallback, useEffect, useRef } from "react";
import { List, type ListImperativeAPI } from "react-window";
import { useTranslation } from "react-i18next";
import { useOfficeStore, type FileInfo } from "../../../stores/officeStore";
import { officeApi } from "../../../services/officeApi";
import { inferFileType, SUPPORTED_FILE_ACCEPT } from "../../../stores/chat";
import { handleClientError } from "../../../utils/handleError";
import {
  OFFICE_FILE_FILTERS,
  matchesOfficeFileFilter,
} from "../../../utils/officeFileFilter";

/** 虚拟滚动行高 */
const ROW_HEIGHT = 44;

/** 文件类型 → 图标映射 */
const TYPE_ICONS: Record<string, string> = {
  docx: "📄",
  xlsx: "📊",
  pptx: "📽️",
  pdf: "📕",
  image: "🖼️",
  markdown: "📝",
  json: "🧾",
  yaml: "⚙️",
  code: "📜",
  text: "📄",
  html: "🌐",
  audio: "🎵",
  video: "🎬",
  unsupported: "📁",
};

/** 根据文件类型获取图标 */
function getFileIcon(name: string): string {
  return TYPE_ICONS[inferFileType(name)] ?? "📁";
}

export function FileList() {
  const { t } = useTranslation();
  const {
    fileList,
    selectedFile,
    searchQuery,
    filterType,
    selectFile,
    setSearchQuery,
    setFilterType,
    setPreviewState,
    refreshFileList,
  } = useOfficeStore();

  const [hoveredFile, setHoveredFile] = useState<string | null>(null);
  const [renamingFile, setRenamingFile] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const listRef = useRef<ListImperativeAPI>(null);
  /** 键盘导航后待聚焦的文件 id（虚拟行渲染完成后聚焦） */
  const pendingFocusIdRef = useRef<string | null>(null);
  /** 左栏操作失败提示（自动消失） */
  const [actionError, setActionError] = useState<string | null>(null);
  const actionErrorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const showActionError = useCallback((message: string) => {
    if (actionErrorTimerRef.current) clearTimeout(actionErrorTimerRef.current);
    setActionError(message);
    actionErrorTimerRef.current = setTimeout(() => setActionError(null), 3000);
  }, []);
  useEffect(() => {
    return () => {
      if (actionErrorTimerRef.current) clearTimeout(actionErrorTimerRef.current);
    };
  }, []);

  /** 前端过滤：搜索 + 类型 */
  const filteredFiles = useMemo(() => {
    return fileList.filter((f) => {
      if (!matchesOfficeFileFilter(f.name, filterType)) {
        return false;
      }
      if (
        searchQuery &&
        !f.name.toLowerCase().includes(searchQuery.toLowerCase())
      ) {
        return false;
      }
      return true;
    });
  }, [fileList, searchQuery, filterType]);

  /** 选中文件变化（深链跳转 / 上传自动选中 / 键盘导航）时，滚动列表使其可见 */
  useEffect(() => {
    if (!selectedFile) return;
    const index = filteredFiles.findIndex((f) => f.id === selectedFile.id);
    if (index < 0) return;
    // 非键盘导航触发的选中：丢弃过期的聚焦请求
    if (
      pendingFocusIdRef.current &&
      pendingFocusIdRef.current !== selectedFile.id
    ) {
      pendingFocusIdRef.current = null;
    }

    // List 挂载后需等其内部容器元素就绪（ref 状态更新在下一帧），否则 scrollToRow 为空操作
    let raf = 0;
    let attempts = 0;
    const tryScroll = () => {
      const api = listRef.current;
      if (api?.element) {
        api.scrollToRow({ index, align: "smart" });
        // 窄高窗口下左栏整体可滚动，确保列表容器本身不被裁切
        api.element.scrollIntoView({ block: "nearest" });
        // 键盘导航：等虚拟行渲染后聚焦选中行，保证连续方向键可用
        const focusId = pendingFocusIdRef.current;
        if (focusId) {
          const row = api.element.querySelector<HTMLElement>(
            `[data-file-id="${CSS.escape(focusId)}"]`,
          );
          if (row) {
            pendingFocusIdRef.current = null;
            row.focus();
            return;
          }
          if (attempts++ < 5) raf = requestAnimationFrame(tryScroll);
        }
        return;
      }
      if (attempts++ < 5) raf = requestAnimationFrame(tryScroll);
    };
    tryScroll();
    return () => cancelAnimationFrame(raf);
  }, [selectedFile, filteredFiles]);

  /** 文件拖拽开始 */
  const handleDragStart = useCallback((e: React.DragEvent, file: FileInfo) => {
    e.dataTransfer.setData("text/plain", file.id);
    e.dataTransfer.effectAllowed = "move";
  }, []);

  /** 文件点击 → 预览 */
  const handleFileClick = useCallback(
    (file: FileInfo) => {
      selectFile(file);
      setPreviewState("loading");
    },
    [selectFile, setPreviewState],
  );

  /** 键盘导航：Enter 预览，方向键 / Home / End 切换选中项 */
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent, file: FileInfo) => {
      if (e.key === "Enter") {
        handleFileClick(file);
        return;
      }
      const currentIndex = filteredFiles.findIndex((f) => f.id === file.id);
      if (currentIndex < 0) return;
      let targetIndex = -1;
      if (e.key === "ArrowDown") {
        targetIndex = Math.min(filteredFiles.length - 1, currentIndex + 1);
      } else if (e.key === "ArrowUp") {
        targetIndex = Math.max(0, currentIndex - 1);
      } else if (e.key === "Home") {
        targetIndex = 0;
      } else if (e.key === "End") {
        targetIndex = filteredFiles.length - 1;
      } else {
        return;
      }
      e.preventDefault();
      if (targetIndex === currentIndex) return;
      const target = filteredFiles[targetIndex];
      pendingFocusIdRef.current = target.id;
      handleFileClick(target);
    },
    [filteredFiles, handleFileClick],
  );

  /** 上传文件 */
  const handleUpload = useCallback(async () => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = SUPPORTED_FILE_ACCEPT;
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        await useOfficeStore.getState().uploadAndSelectFile(file);
      } catch (err) {
        handleClientError(err, {
          module: "views:office:FileList",
          action: "upload",
        });
        showActionError(t("office.uploadFailed", "上传失败"));
      }
    };
    input.click();
  }, [showActionError, t]);

  /** 删除文件 */
  const handleDelete = useCallback(
    async (name: string) => {
      if (!window.confirm(t("office.confirmDelete", "确定要删除此文件吗？")))
        return;
      try {
        const res = await officeApi.deleteDoc(name);
        if ((res as { ok?: boolean })?.ok === false) {
          throw new Error(
            (res as { error?: { message?: string } })?.error?.message ??
              "delete failed",
          );
        }
        // 若当前预览此文件，清空预览
        if (selectedFile?.name === name) {
          selectFile(null);
        }
        await refreshFileList();
      } catch (err) {
        handleClientError(err, {
          module: "views:office:FileList",
          action: "delete",
        });
        showActionError(t("office.deleteFailed", "删除失败"));
      }
    },
    [selectedFile, selectFile, refreshFileList, t, showActionError],
  );

  /** 开始重命名 */
  const handleStartRename = useCallback((file: FileInfo) => {
    setRenamingFile(file.id);
    setRenameValue(file.name);
  }, []);

  /** 确认重命名 */
  const handleConfirmRename = useCallback(
    async (oldName: string) => {
      if (renameValue && renameValue !== oldName) {
        try {
          const res = await officeApi.renameDoc(oldName, renameValue);
          if ((res as { ok?: boolean })?.ok === false) {
            throw new Error(
              (res as { error?: { message?: string } })?.error?.message ??
                "rename failed",
            );
          }
          await refreshFileList();
        } catch (err) {
          handleClientError(err, {
            module: "views:office:FileList",
            action: "rename",
          });
          showActionError(t("office.renameFailed", "重命名失败"));
        }
      }
      setRenamingFile(null);
      setRenameValue("");
    },
    [renameValue, refreshFileList, t, showActionError],
  );

  /** 格式化文件大小 */
  const formatSize = (bytes: number): string => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  /** roving tabindex：仅选中行（或首行）可被 Tab 聚焦 */
  const selectedVisibleIndex = selectedFile
    ? filteredFiles.findIndex((f) => f.id === selectedFile.id)
    : -1;
  const tabbableIndex = selectedVisibleIndex >= 0 ? selectedVisibleIndex : 0;

  /** 单行渲染（react-window） */
  const Row = useCallback(
    ({ index, style }: { index: number; style: React.CSSProperties }) => {
      const file = filteredFiles[index];
      const isSelected = selectedFile?.id === file.id;
      const isHovered = hoveredFile === file.id;
      const isRenaming = renamingFile === file.id;

      return (
        <div
          style={style}
          draggable
          data-file-id={file.id}
          onDragStart={(e) => handleDragStart(e, file)}
          onClick={() => handleFileClick(file)}
          onKeyDown={(e) => handleKeyDown(e, file)}
          onMouseEnter={() => setHoveredFile(file.id)}
          onMouseLeave={() => setHoveredFile(null)}
          role="option"
          aria-selected={isSelected}
          tabIndex={index === tabbableIndex ? 0 : -1}
          className={`flex items-center gap-2 px-2 cursor-pointer outline-none
            ${isSelected ? "bg-blue-100 dark:bg-blue-900" : "hover:bg-gray-100 dark:hover:bg-gray-800"}
          `}
        >
          <span className="text-base flex-shrink-0" aria-hidden="true">
            {getFileIcon(file.name)}
          </span>

          {isRenaming ? (
            <input
              autoFocus
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              onBlur={() => handleConfirmRename(file.name)}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleConfirmRename(file.name);
                if (e.key === "Escape") {
                  setRenamingFile(null);
                  setRenameValue("");
                }
              }}
              className="flex-1 text-sm px-1 py-0.5 border border-blue-400 rounded bg-white dark:bg-gray-800"
              onClick={(e) => e.stopPropagation()}
            />
          ) : (
            <>
              <span className="flex-1 min-w-0 text-sm truncate text-gray-900 dark:text-white">
                {file.name}
              </span>
              <span className="text-xs text-gray-400 flex-shrink-0">
                {formatSize(file.size)}
              </span>
            </>
          )}

          {/* hover 操作按钮（始终占位仅切换可见性，避免 hover 时布局抖动导致点击选不中行） */}
          {!isRenaming && (
            <div
              className={`flex gap-1 flex-shrink-0 transition-opacity ${
                isHovered ? "opacity-100" : "opacity-0 pointer-events-none"
              }`}
            >
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  handleStartRename(file);
                }}
                className="px-1.5 py-0.5 text-xs rounded bg-gray-200 dark:bg-gray-700 
                  hover:bg-gray-300 dark:hover:bg-gray-600"
                title={t("office.rename", "重命名")}
                aria-label={t("office.rename", "重命名")}
              >
                ✏️
              </button>
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  handleDelete(file.name);
                }}
                className="px-1.5 py-0.5 text-xs rounded bg-gray-200 dark:bg-gray-700 
                  hover:bg-red-200 dark:hover:bg-red-900"
                title={t("office.delete", "删除")}
                aria-label={t("office.delete", "删除")}
              >
                🗑️
              </button>
            </div>
          )}
        </div>
      );
    },
    [
      filteredFiles,
      selectedFile,
      hoveredFile,
      renamingFile,
      renameValue,
      tabbableIndex,
      handleDragStart,
      handleFileClick,
      handleKeyDown,
      handleStartRename,
      handleConfirmRename,
      handleDelete,
    ],
  );

  return (
    <div className="flex flex-col h-full">
      {/* 搜索框 + 过滤标签 */}
      <div className="px-2 space-y-2">
        <div className="relative">
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={t("office.searchFiles", "搜索文件...")}
            aria-label={t("office.searchFiles", "搜索文件")}
            className="w-full px-2 py-1.5 pr-7 text-sm border border-gray-200 dark:border-gray-700 
              rounded-lg bg-white dark:bg-gray-800 text-gray-900 dark:text-white 
              placeholder-gray-400 focus:outline-none focus:ring-1 focus:ring-blue-400"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery("")}
              className="absolute right-1 top-1/2 -translate-y-1/2 px-1 text-xs text-gray-400 
                hover:text-gray-600 dark:hover:text-gray-300"
              aria-label={t("office.clearSearch", "清空搜索")}
              title={t("office.clearSearch", "清空搜索")}
            >
              ✕
            </button>
          )}
        </div>

        <div className="flex gap-1 flex-wrap">
          {OFFICE_FILE_FILTERS.map((ft) => (
            <button
              key={ft.key}
              onClick={() => setFilterType(ft.key)}
              className={`px-2 py-0.5 text-xs rounded-full transition-colors
                ${
                  filterType === ft.key
                    ? "bg-blue-600 text-white"
                    : "bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-700"
                }
              `}
              aria-pressed={filterType === ft.key}
            >
              {t(ft.labelKey, ft.defaultLabel)}
            </button>
          ))}
        </div>

        {/* 上传 / 刷新按钮 */}
        <div className="flex gap-1">
          <button
            onClick={handleUpload}
            className="flex-1 px-2 py-1.5 text-sm border border-dashed border-gray-300 
              dark:border-gray-600 rounded-lg text-gray-500 dark:text-gray-400 
              hover:border-blue-400 hover:text-blue-600 transition-colors"
            aria-label={t("office.uploadFile", "上传文件")}
          >
            + {t("office.uploadFile", "上传文件")}
          </button>
          <button
            onClick={() => void refreshFileList()}
            className="px-2 py-1.5 text-sm border border-gray-200 dark:border-gray-700 rounded-lg 
              text-gray-500 dark:text-gray-400 hover:border-blue-400 hover:text-blue-600 transition-colors"
            title={t("office.docRefresh", "刷新")}
            aria-label={t("office.docRefresh", "刷新")}
          >
            ↻
          </button>
        </div>
      </div>

      {/* 操作失败提示 */}
      {actionError && (
        <div
          role="alert"
          className="mx-2 mt-1.5 px-2 py-1 text-xs text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950 border border-red-200 dark:border-red-800 rounded"
        >
          {actionError}
        </div>
      )}

      {/* 文件列表（虚拟滚动，撑满左栏剩余高度） */}
      <div
        className="flex-1 min-h-0 mt-2"
        role="listbox"
        aria-label={t("office.fileList", "文件列表")}
      >
        {filteredFiles.length === 0 ? (
          <p className="text-xs text-center text-gray-400 dark:text-gray-500 py-4">
            {searchQuery || filterType !== "all"
              ? t("office.noSearchResults", "无匹配文件")
              : t("office.noFiles", "暂无文件")}
          </p>
        ) : (
          <div className="h-full w-full min-h-0">
            <List<Record<string, never>>
              listRef={listRef}
              rowCount={filteredFiles.length}
              rowHeight={ROW_HEIGHT}
              rowComponent={Row}
              rowProps={{}}
              style={{ height: "100%", width: "100%" }}
            />
          </div>
        )}
      </div>
    </div>
  );
}
