/**
 * CenterPanel — 中栏文档预览区（50%）
 * 4 态覆盖 + 渲染降级链路 + 缩放 + 拖放接收 + 超时兜底
 */

import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOfficeStore, type FileInfo } from "../../../stores/officeStore";
import {
  SUPPORTED_FILE_ACCEPT,
  inferFileType,
} from "../../../stores/chat";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { GenericFileRenderer } from "./renderers/GenericFileRenderer";
import FileTypeIcon from "../../ChatArea/FileTypeIcon";
import { formatFileSize } from "../../../utils/format";
import { focusTargetFromReference } from "./officeEditFocus";
import {
  downloadDraftHistoryJson,
  downloadDraftHistoryText,
  filterDraftHistoryOperations,
  formatDraftHistoryJson,
  formatDraftHistoryText,
  formatDraftOperationTime,
  type DraftHistoryOriginFilter,
  type DraftHistoryTimeFilter,
} from "./officeDraftHistoryExport";
import { handleClientError } from "../../../utils/handleError";
import { fillOfficeChatInput } from "./officeChatInput";
import { downloadOfficeDoc } from "./officeDownload";
import { OfficeExportMenu } from "./OfficeExportMenu";
import { OfficeEditToolbar } from "./OfficeEditToolbar";
import { OfficePrintView } from "./OfficePrintView";
import { OfficeUndoHistoryMenu } from "./OfficeUndoHistoryMenu";
import { officeApi } from "../../../services/officeApi";
import { resolveDocBlob } from "./renderers/officeBlob";
import type { OfficeRendererSource } from "./renderers/officeRendererSource";
import { openLocalFile } from "../../../services/fileOpenService";
import { LEGACY_OFFICE_EXTENSIONS } from "./officeLegacy";
import { computeWheelZoom } from "../../ChatArea/previewZoomWheel";

/** 懒加载渲染器 */
const DocxRenderer = lazy(() =>
  import("./renderers/DocxRenderer").then((m) => ({ default: m.DocxRenderer })),
);
const XlsxRenderer = lazy(() =>
  import("./renderers/XlsxRenderer").then((m) => ({ default: m.XlsxRenderer })),
);
const PptxRenderer = lazy(() =>
  import("./renderers/PptxRenderer").then((m) => ({ default: m.PptxRenderer })),
);

/**
 * 根据文件类型选择渲染器：
 * - docx / xlsx / pptx：办公专用 renderer
 * - 其余类型（pdf / markdown / 代码 / 文本 / json / 图片 / 音视频 / html 等）：
 *   复用 chat 文件面板的 FilePreviewContent（GenericFileRenderer）
 */
function PreviewContent({
  file,
  draftRelativePath,
  draftRevision,
  onActionError,
  contentZoom,
  onZoomChange,
}: {
  file: FileInfo;
  /** 草稿会话存在时：从草稿相对路径加载字节（仍以原文件名/类型渲染） */
  draftRelativePath?: string;
  /** 草稿 revision：变化时触发渲染器原地重载草稿，但不重挂载以保留视图位置 */
  draftRevision?: number;
  onActionError: (message: string) => void;
  contentZoom: number;
  onZoomChange: (zoom: number) => void;
}) {
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  const type = inferFileType(file.name);
  const draftSource = useMemo<OfficeRendererSource | undefined>(() => {
    if (!draftRelativePath) return undefined;
    return {
      loadBytes: async () => {
        const blob = await resolveDocBlob(
          await officeApi.downloadDoc(draftRelativePath),
          "草稿加载失败",
        );
        return blob.arrayBuffer();
      },
    };
    // draftRevision 仅用于触发草稿字节重载；源路径本身不变
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftRelativePath, draftRevision]);

  if (LEGACY_OFFICE_EXTENSIONS.has(ext)) {
    return <UnsupportedFormat file={file} onActionError={onActionError} />;
  }

  if (type === "docx" || type === "xlsx" || type === "pptx") {
    return (
      <ErrorBoundary
        fallback={<RenderFallback file={file} onActionError={onActionError} />}
      >
        <Suspense fallback={<PreviewSkeleton />}>
          {type === "docx" ? (
            <DocxRenderer
              file={file}
              source={draftSource}
              zoom={contentZoom}
            />
          ) : type === "xlsx" ? (
            <XlsxRenderer
              file={file}
              source={draftSource}
              zoom={contentZoom}
            />
          ) : (
            <PptxRenderer
              file={file}
              source={draftSource}
              zoom={contentZoom}
            />
          )}
        </Suspense>
      </ErrorBoundary>
    );
  }

  return (
    <ErrorBoundary
      fallback={<RenderFallback file={file} onActionError={onActionError} />}
    >
      <GenericFileRenderer
        file={file}
        contentZoom={contentZoom}
        onContentZoomChange={onZoomChange}
        draftRelativePath={draftRelativePath}
        draftRevision={draftRevision}
      />
    </ErrorBoundary>
  );
}

/** 外部文件变更轮询间隔（窗口聚焦时也会立即检查） */
const EXTERNAL_CHANGE_POLL_MS = 15000;

export function CenterPanel() {
  const { t } = useTranslation();

  const {
    selectedFile,
    previewState,
    previewError,
    previewZoom,
    editSessions,
    generationStatus,
    selectFile,
    setPreviewState,
    setPreviewZoom,
    refreshFileList,
    invalidatePreviewCache,
  } = useOfficeStore();
  const activeSession = selectedFile
    ? editSessions[selectedFile.id] ?? null
    : null;
  const activeDraft =
    activeSession &&
    (activeSession.status === "active" ||
      activeSession.status === "conflict")
      ? activeSession
      : null;
  /** 打开文件时校验从 sessionStorage 恢复的草稿会话（失效自动清理/冲突同步） */
  useEffect(() => {
    if (!selectedFile) return;
    const session = useOfficeStore.getState().editSessions[selectedFile.id];
    if (!session) return;
    const key = `${selectedFile.id}:${session.id}`;
    if (validatedDraftRef.current === key) return;
    validatedDraftRef.current = key;
    void useOfficeStore.getState().refreshEditSession(selectedFile.id);
  }, [selectedFile]);
  const [draftBusy, setDraftBusy] = useState(false);
  const [draftHistoryOpen, setDraftHistoryOpen] = useState(false);
  const [historyDiffRevision, setHistoryDiffRevision] = useState<
    number | null
  >(null);
  const [historyOriginFilter, setHistoryOriginFilter] =
    useState<DraftHistoryOriginFilter>("all");
  const [historyTimeFilter, setHistoryTimeFilter] =
    useState<DraftHistoryTimeFilter>("all");
  const [historyKeyword, setHistoryKeyword] = useState("");
  const [locatedHistoryRevision, setLocatedHistoryRevision] = useState<
    number | null
  >(null);
  useEffect(() => {
    setLocatedHistoryRevision(null);
    setHistoryOriginFilter("all");
    setHistoryTimeFilter("all");
    setHistoryKeyword("");
  }, [selectedFile?.id]);
  useEffect(() => {
    setLocatedHistoryRevision(null);
  }, [activeSession?.revision]);
  const validatedDraftRef = useRef<string | null>(null);
  /** 发布/另存副本/冲突重建确认弹窗 */
  const [draftDialog, setDraftDialog] = useState<{
    mode: "overwrite" | "copy" | "rebuild";
    filename: string;
  } | null>(null);

  /** 操作失败提示（底部浮层，自动消失） */
  const [actionError, setActionError] = useState<string | null>(null);
  /** 操作成功提示（底部浮层，自动消失） */
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  /** 撤销上次编辑进行中 */
  const [undoing, setUndoing] = useState(false);
  /** 预览模式：三件套交互预览 / 高保真打印视图（服务端 PDF 内联） */
  const [viewMode, setViewMode] = useState<"preview" | "print">("preview");
  const actionErrorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const actionNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const showActionError = useCallback((message: string) => {
    if (actionErrorTimerRef.current) clearTimeout(actionErrorTimerRef.current);
    setActionError(message);
    actionErrorTimerRef.current = setTimeout(() => setActionError(null), 3000);
  }, []);
  const showActionNotice = useCallback((message: string) => {
    if (actionNoticeTimerRef.current) {
      clearTimeout(actionNoticeTimerRef.current);
    }
    setActionNotice(message);
    actionNoticeTimerRef.current = setTimeout(
      () => setActionNotice(null),
      4000,
    );
  }, []);
  useEffect(() => {
    return () => {
      if (actionErrorTimerRef.current) clearTimeout(actionErrorTimerRef.current);
      if (actionNoticeTimerRef.current) {
        clearTimeout(actionNoticeTimerRef.current);
      }
    };
  }, []);

  /** 下载文件 */
  const handleDownload = useCallback(async () => {
    if (!selectedFile) return;
    const result = await downloadOfficeDoc(selectedFile.name);
    if (!result.ok) {
      showActionError(t("office.downloadFailed", "下载失败"));
    }
  }, [selectedFile, showActionError, t]);

  /** 用系统默认应用打开当前文件（后端 /api/file/open 带鉴权） */
  const handleOpenWithSystem = useCallback(async () => {
    const filePath = selectedFile?.path;
    if (!selectedFile) return;
    if (!filePath) {
      showActionError(t("office.openWithSystemFailed", "用系统应用打开失败"));
      return;
    }
    try {
      await openLocalFile(filePath);
    } catch (err) {
      handleClientError(err, {
        module: "views:office:CenterPanel",
        action: "openWithSystem",
      });
      showActionError(t("office.openWithSystemFailed", "用系统应用打开失败"));
    }
  }, [selectedFile, showActionError, t]);

  /** 强制刷新预览：清缓存 + 刷新列表（更新 mtime）+ 重新挂载渲染器 */
  const [previewVersion, setPreviewVersion] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [zoomMenuOpen, setZoomMenuOpen] = useState(false);
  /** 当前预览已渲染时对应的文件 mtime（外部变更检测基准） */
  const renderedMtimeRef = useRef<number | null>(null);
  const [staleChange, setStaleChange] = useState(false);
  useEffect(() => {
    renderedMtimeRef.current = selectedFile?.mtime ?? null;
    setStaleChange(false);
  }, [selectedFile?.id]);
  /** 同名覆盖刷新（选中文件 id 不变但进入 loading）时同步新 mtime 基准，避免误报外部变更 */
  useEffect(() => {
    if (previewState !== "loading") return;
    renderedMtimeRef.current = selectedFile?.mtime ?? null;
    setStaleChange(false);
  }, [previewState, selectedFile?.mtime]);
  const handleRefreshPreview = useCallback(async () => {
    if (!selectedFile || refreshing) return;
    setRefreshing(true);
    invalidatePreviewCache(selectedFile.id);
    try {
      const state = useOfficeStore.getState();
      if (state.editSessions[selectedFile.id]) {
        await state.refreshEditSession(selectedFile.id);
      }
      await refreshFileList();
      renderedMtimeRef.current =
        useOfficeStore.getState().selectedFile?.mtime ?? null;
      setStaleChange(false);
      setPreviewVersion((value) => value + 1);
      setPreviewState("loading");
    } catch (err) {
      handleClientError(err, {
        module: "views:office:CenterPanel",
        action: "refreshPreview",
      });
      showActionError(t("office.previewRefreshFailed", "刷新预览失败"));
    } finally {
      setRefreshing(false);
    }
  }, [
    selectedFile,
    refreshing,
    invalidatePreviewCache,
    refreshFileList,
    setPreviewState,
    showActionError,
    t,
  ]);

  /** 草稿操作（撤销/发布/放弃） */
  const handleDraftUndo = useCallback(async () => {
    if (!selectedFile || draftBusy) return;
    setDraftBusy(true);
    try {
      const result = await useOfficeStore
        .getState()
        .undoEditSession(selectedFile.id);
      if (!result.ok) {
        showActionError(
          result.error ?? t("office.draftUndoFailed", "撤销草稿操作失败"),
        );
        return;
      }
      setPreviewVersion((value) => value + 1);
      setPreviewState("loading");
    } finally {
      setDraftBusy(false);
    }
  }, [selectedFile, draftBusy, showActionError, setPreviewState, t]);

  const handleDraftUndoToRevision = useCallback(
    async (targetRevision: number) => {
      if (!selectedFile || draftBusy) return;
      const fresh =
        useOfficeStore.getState().editSessions[selectedFile.id];
      if (
        !fresh ||
        fresh.status !== "active" ||
        fresh.revision <= targetRevision
      ) {
        return;
      }
      setDraftBusy(true);
      try {
        let current = fresh.revision;
        let failed = false;
        while (current > targetRevision) {
          const result = await useOfficeStore
            .getState()
            .undoEditSession(selectedFile.id);
          if (!result.ok) {
            showActionError(
              result.error ?? t("office.draftUndoFailed", "撤销草稿操作失败"),
            );
            failed = true;
            break;
          }
          const next =
            useOfficeStore.getState().editSessions[selectedFile.id];
          if (!next || next.revision >= current) break;
          current = next.revision;
        }
        if (current < fresh.revision) {
          setPreviewVersion((value) => value + 1);
          setPreviewState("loading");
        }
        if (!failed && current === targetRevision) {
          showActionNotice(
            t("office.draftUndoneTo", "已回退到第 {{revision}} 步", {
              revision: targetRevision,
            }),
          );
        }
      } finally {
        setDraftBusy(false);
      }
    },
    [
      selectedFile,
      draftBusy,
      showActionError,
      showActionNotice,
      setPreviewState,
      t,
    ],
  );

  const handleDraftRedo = useCallback(async () => {
    if (!selectedFile || draftBusy) return;
    setDraftBusy(true);
    try {
      const result = await useOfficeStore
        .getState()
        .redoEditSession(selectedFile.id);
      if (!result.ok) {
        showActionError(
          result.error ?? t("office.draftRedoFailed", "重做草稿操作失败"),
        );
        return;
      }
      setPreviewVersion((value) => value + 1);
      setPreviewState("loading");
    } finally {
      setDraftBusy(false);
    }
  }, [selectedFile, draftBusy, showActionError, setPreviewState, t]);

  /** 草稿撤销/重做快捷键（焦点不在输入控件时生效） */
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (!selectedFile) return;
      const session =
        useOfficeStore.getState().editSessions[selectedFile.id];
      if (!session || session.status !== "active") return;
      const key = event.key.toLowerCase();
      const isRedo = key === "y" || (key === "z" && event.shiftKey);
      const isUndo = key === "z" && !event.shiftKey;
      if (!isUndo && !isRedo) return;
      if (isUndo && (draftBusy || session.revision <= 0)) return;
      if (
        isRedo &&
        (draftBusy || !(session.redoStack?.length ?? 0))
      ) {
        return;
      }
      event.preventDefault();
      if (isUndo) void handleDraftUndo();
      else void handleDraftRedo();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    selectedFile,
    draftBusy,
    handleDraftUndo,
    handleDraftRedo,
  ]);

  const openDraftPublishDialog = useCallback(() => {
    if (!selectedFile || draftBusy) return;
    setDraftDialog({ mode: "overwrite", filename: "" });
  }, [selectedFile, draftBusy]);

  const openDraftCopyDialog = useCallback(() => {
    if (!selectedFile || draftBusy) return;
    const name = selectedFile.name;
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 ? name.slice(dot) : "";
    const stem = dot > 0 ? name.slice(0, dot) : name;
    setDraftDialog({ mode: "copy", filename: `${stem}-副本${ext}` });
  }, [selectedFile, draftBusy]);

  const openDraftRebuildDialog = useCallback(() => {
    if (!selectedFile || draftBusy) return;
    setDraftDialog({ mode: "rebuild", filename: "" });
  }, [selectedFile, draftBusy]);

  const handleDraftConfirm = useCallback(async () => {
    if (!selectedFile || draftBusy || !draftDialog) return;
    const filename = draftDialog.filename.trim();
    if (draftDialog.mode === "copy" && !filename) {
      showActionError(
        t("office.draftCopyNameRequired", "请填写副本文件名"),
      );
      return;
    }
    setDraftBusy(true);
    try {
      if (draftDialog.mode === "rebuild") {
        const discarded = await useOfficeStore
          .getState()
          .discardEditSession(selectedFile.id);
        if (!discarded.ok) {
          showActionError(
            discarded.error ??
              t("office.draftDiscardFailed", "放弃草稿失败"),
          );
          return;
        }
        setDraftDialog(null);
        showActionNotice(
          t(
            "office.draftRebuilt",
            "已放弃冲突草稿并基于最新文件重建",
          ),
        );
        await handleRefreshPreview();
        const current = useOfficeStore.getState().selectedFile;
        if (current) {
          await useOfficeStore.getState().ensureEditSession({
            id: current.id,
            name: current.name,
            ...(current.path ? { path: current.path } : {}),
          });
        }
        return;
      }
      const result =
        draftDialog.mode === "copy"
          ? await useOfficeStore
              .getState()
              .commitEditSession(selectedFile.id, {
                mode: "copy",
                filename,
              })
          : await useOfficeStore
              .getState()
              .commitEditSession(selectedFile.id);
      if (!result.ok) {
        showActionError(
          draftDialog.mode === "copy"
            ? (result.error ?? t("office.draftCopyFailed", "另存副本失败"))
            : (result.error ?? t("office.draftPublishFailed", "发布草稿失败")),
        );
        return;
      }
      setDraftDialog(null);
      showActionNotice(
        draftDialog.mode === "copy"
          ? t("office.draftCopySaved", "已另存副本：{{path}}", {
              path: result.filePath ?? "",
            })
          : t("office.draftPublished", "已发布到原文件"),
      );
      await handleRefreshPreview();
    } finally {
      setDraftBusy(false);
    }
  }, [
    selectedFile,
    draftBusy,
    draftDialog,
    handleRefreshPreview,
    showActionError,
    showActionNotice,
    t,
  ]);

  const handleDraftDiscard = useCallback(async () => {
    if (!selectedFile || draftBusy) return;
    setDraftBusy(true);
    try {
      const result = await useOfficeStore
        .getState()
        .discardEditSession(selectedFile.id);
      if (!result.ok) {
        showActionError(
          result.error ?? t("office.draftDiscardFailed", "放弃草稿失败"),
        );
        return;
      }
      await handleRefreshPreview();
    } finally {
      setDraftBusy(false);
    }
  }, [selectedFile, draftBusy, handleRefreshPreview, showActionError, t]);

  /** 按历史版本撤销 AI 编辑（version=0 最近一次），成功后刷新预览 */
  const handleUndoVersion = useCallback(
    async (version = 0) => {
      if (!selectedFile || undoing) return;
      setUndoing(true);
      try {
        const target = selectedFile.path ?? selectedFile.name;
        const res = (await officeApi.undoDoc(target, version)) as
          | {
              ok?: boolean;
              success?: boolean;
              error?: { message?: string };
              message?: string;
            }
          | undefined;
        if (res?.ok === false || res?.success === false) {
          throw new Error(res.error?.message ?? res.message ?? "undo failed");
        }
        await handleRefreshPreview();
      } catch (err) {
        handleClientError(err, {
          module: "views:office:CenterPanel",
          action: "undoLastEdit",
        });
        showActionError(t("office.undoFailed", "撤销失败（无可用历史备份）"));
      } finally {
        setUndoing(false);
      }
    },
    [selectedFile, undoing, handleRefreshPreview, showActionError, t],
  );

  const handleUndoLastEdit = useCallback(
    () => handleUndoVersion(0),
    [handleUndoVersion],
  );

  /** 外部文件变更检测：窗口聚焦 + 定时轮询刷新列表，mtime 变化时展示变更条 */
  const checkExternalChange = useCallback(async () => {
    const current = useOfficeStore.getState().selectedFile;
    const known = renderedMtimeRef.current;
    if (!current || known === null || refreshing) return;
    if (
      typeof document !== "undefined" &&
      document.visibilityState === "hidden"
    ) {
      return;
    }
    await refreshFileList();
    const latest = useOfficeStore
      .getState()
      .fileList.find((item) => item.id === current.id);
    if (latest && latest.mtime !== known) {
      const state = useOfficeStore.getState();
      if (state.editSessions[current.id]) {
        const refreshed = await state.refreshEditSession(current.id);
        if (refreshed?.status === "conflict") {
          setStaleChange(false);
          return;
        }
      }
      setStaleChange(true);
    }
  }, [refreshFileList, refreshing]);

  useEffect(() => {
    const onFocus = () => {
      void checkExternalChange();
    };
    window.addEventListener("focus", onFocus);
    const timer = setInterval(() => {
      void checkExternalChange();
    }, EXTERNAL_CHANGE_POLL_MS);
    return () => {
      window.removeEventListener("focus", onFocus);
      clearInterval(timer);
    };
  }, [checkExternalChange]);

  /** 缩放控制 */
  const zoomIn = () => setPreviewZoom(previewZoom + 10);
  const zoomOut = () => setPreviewZoom(previewZoom - 10);
  const zoomFit = () => setPreviewZoom(100);

  /** 预览内容区：Ctrl/Cmd + 滚轮缩放（PDF/图片渲染器已自行处理并 preventDefault，此处跳过避免双重缩放） */
  const previewAreaRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = previewAreaRef.current;
    if (!el) return;
    const handleWheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      if (event.defaultPrevented) return;
      event.preventDefault();
      const store = useOfficeStore.getState();
      const next = computeWheelZoom(store.previewZoom, event.deltaY);
      if (next !== store.previewZoom) store.setPreviewZoom(next);
    };
    el.addEventListener("wheel", handleWheel, { passive: false });
    return () => el.removeEventListener("wheel", handleWheel);
  }, [selectedFile?.id, generationStatus.active]);

  /** PDF/图片/办公文档自行消费缩放（避免外层 CSS scale 导致画布/文字模糊），其余类型仍走外层缩放包裹 */
  const selectedType = selectedFile ? inferFileType(selectedFile.name) : null;
  const selectedOwnsZoom =
    selectedType === "pdf" ||
    selectedType === "image" ||
    selectedType === "docx" ||
    selectedType === "xlsx" ||
    selectedType === "pptx";

  /** 仅 Office 三件套提供高保真打印视图页签 */
  const selectedExt =
    selectedFile?.name.split(".").pop()?.toLowerCase() ?? "";
  const canPrintView = ["docx", "xlsx", "pptx"].includes(selectedExt);
  const showPrintView = viewMode === "print" && canPrintView;
  useEffect(() => {
    setViewMode("preview");
  }, [selectedFile?.id]);

  /** 拖放接收 → 快速打开预览 */
  const handleDrop = useCallback(
    async (e: React.DragEvent) => {
      e.preventDefault();
      const droppedFiles = e.dataTransfer.files;
      if (droppedFiles && droppedFiles.length > 0) {
        try {
          const store = useOfficeStore.getState();
          for (const file of Array.from(droppedFiles)) {
            await store.uploadAndSelectFile(file);
          }
        } catch (err) {
          handleClientError(err, {
            module: "views:office:CenterPanel",
            action: "dropUpload",
          });
          showActionError(t("office.uploadFailed", "上传失败"));
        }
        return;
      }
      const fileId = e.dataTransfer.getData("text/plain");
      if (fileId) {
        const file = useOfficeStore
          .getState()
          .fileList.find((f) => f.id === fileId);
        if (file) {
          selectFile(file);
          setPreviewState("loading");
        }
      }
    },
    [selectFile, setPreviewState, showActionError, t],
  );

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
  };

  // --- 4 态渲染 ---

  // idle / 首次引导
  if (!selectedFile && !generationStatus.active) {
    return (
      <div
        className="h-full flex flex-col"
        role="region"
        aria-label={t("office.preview", "文档预览")}
        onDrop={handleDrop}
        onDragOver={handleDragOver}
      >
        <EmptyState onActionError={showActionError} />
        <ActionErrorToast message={actionError} />
      </div>
    );
  }

  // AI 生成中
  if (generationStatus.active) {
    return (
      <div
        className="h-full flex flex-col"
        role="region"
        aria-label={t("office.preview", "文档预览")}
        aria-live="polite"
      >
        <div className="flex flex-1 items-center justify-center text-center px-6">
          <div>
            <div className="text-2xl mb-3" aria-hidden="true">
              🪄
            </div>
            <p className="text-gray-700 dark:text-gray-300 font-medium">
              {t("office.generating", "正在生成")}{" "}
              {generationStatus.fileName ?? "..."}
            </p>
            {generationStatus.progress && (
              <p className="text-sm text-gray-500 mt-1">
                {generationStatus.progress}
              </p>
            )}
            <div className="mt-4 w-48 h-1.5 bg-gray-200 dark:bg-gray-700 rounded-full mx-auto overflow-hidden">
              <div className="h-full bg-blue-500 rounded-full animate-pulse w-2/3" />
            </div>
          </div>
        </div>
      </div>
    );
  }

  const hasHistoryFilters =
    historyOriginFilter !== "all" ||
    historyTimeFilter !== "all" ||
    historyKeyword.trim() !== "";
  const filteredHistoryOperations = activeSession
    ? filterDraftHistoryOperations(activeSession.operations, {
        origin: historyOriginFilter,
        time: historyTimeFilter,
        keyword: historyKeyword,
        now: Date.now(),
      })
    : [];

  return (
    <div
      className="h-full flex flex-col"
      role="region"
      aria-label={t("office.preview", "文档预览")}
      onDrop={handleDrop}
      onDragOver={handleDragOver}
    >
      {/* PreviewToolbar */}
      {selectedFile && (
        <div className="flex items-center justify-between px-3 py-2 border-b border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900">
          <div className="flex items-center gap-2 min-w-0">
            <FileTypeIcon type={inferFileType(selectedFile.name)} />
            <span
              className="text-sm font-medium text-gray-900 dark:text-white truncate"
              title={selectedFile.name}
            >
              {selectedFile.name}
            </span>
            {selectedFile.size > 0 && (
              <span className="text-xs text-gray-400 dark:text-gray-500 shrink-0">
                {formatFileSize(selectedFile.size)}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1">
            {canPrintView && (
              <div
                role="tablist"
                aria-label={t("office.viewMode", "预览模式")}
                className="mr-1 flex items-center overflow-hidden rounded border border-gray-200 text-xs dark:border-gray-700"
              >
                <button
                  type="button"
                  role="tab"
                  data-testid="view-tab-preview"
                  aria-selected={viewMode === "preview"}
                  onClick={() => setViewMode("preview")}
                  className={`px-2 py-0.5 ${
                    viewMode === "preview"
                      ? "bg-blue-600 text-white"
                      : "text-gray-600 hover:bg-gray-200 dark:text-gray-300 dark:hover:bg-gray-700"
                  }`}
                >
                  {t("office.viewPreview", "预览")}
                </button>
                <button
                  type="button"
                  role="tab"
                  data-testid="view-tab-print"
                  aria-selected={viewMode === "print"}
                  onClick={() => setViewMode("print")}
                  className={`px-2 py-0.5 ${
                    viewMode === "print"
                      ? "bg-blue-600 text-white"
                      : "text-gray-600 hover:bg-gray-200 dark:text-gray-300 dark:hover:bg-gray-700"
                  }`}
                >
                  {t("office.printView", "打印视图")}
                </button>
              </div>
            )}
            {/* 缩放控制（打印视图由 PDF 内联自行缩放） */}
            {!showPrintView && (
              <>
                <button
                  onClick={zoomOut}
                  className="px-1.5 py-0.5 text-xs rounded hover:bg-gray-200 dark:hover:bg-gray-700"
                  title={t("office.zoomOut", "缩小")}
                  aria-label={t("office.zoomOut", "缩小")}
                >
                  −
                </button>
                <button
                  onClick={zoomFit}
                  className="px-1.5 py-0.5 text-xs rounded hover:bg-gray-200 dark:hover:bg-gray-700 min-w-[3rem]"
                  title={t("office.zoomFit", "适应宽度")}
                >
                  {previewZoom}%
                </button>
                <button
                  onClick={zoomIn}
                  className="px-1.5 py-0.5 text-xs rounded hover:bg-gray-200 dark:hover:bg-gray-700"
                  title={t("office.zoomIn", "放大")}
                  aria-label={t("office.zoomIn", "放大")}
                >
                  +
                </button>
                <div className="relative flex items-center">
                  <button
                    type="button"
                    data-testid="zoom-presets-toggle"
                    aria-label={t("office.zoomPresets", "缩放预设")}
                    aria-expanded={zoomMenuOpen}
                    aria-haspopup="menu"
                    title={t("office.zoomPresets", "缩放预设")}
                    onClick={() => setZoomMenuOpen((open) => !open)}
                    className="px-1 py-0.5 text-xs rounded hover:bg-gray-200 dark:hover:bg-gray-700 text-gray-500 dark:text-gray-400"
                  >
                    ▾
                  </button>
                  {zoomMenuOpen && (
                    <div
                      role="menu"
                      aria-label={t("office.zoomPresets", "缩放预设")}
                      className="absolute right-0 top-full z-50 mt-1 flex flex-col gap-0.5 rounded border border-gray-200 bg-white p-1 shadow-lg dark:border-gray-700 dark:bg-gray-800"
                    >
                      {[50, 100, 150, 200, 300, 400].map((value) => (
                        <button
                          key={value}
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setPreviewZoom(value);
                            setZoomMenuOpen(false);
                          }}
                          className={`rounded px-3 py-1 text-left text-xs hover:bg-gray-100 dark:hover:bg-gray-700 ${
                            previewZoom === value
                              ? "text-blue-600 dark:text-blue-300"
                              : "text-gray-700 dark:text-gray-200"
                          }`}
                        >
                          {value}%
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
            <span className="text-gray-300 dark:text-gray-600 mx-1">|</span>
            <button
              type="button"
              onClick={() => void handleRefreshPreview()}
              disabled={refreshing}
              title={t("office.refreshPreview", "刷新预览")}
              aria-label={t("office.refreshPreview", "刷新预览")}
              className="px-2 py-0.5 text-xs rounded hover:bg-gray-200 dark:hover:bg-gray-700 text-gray-600 dark:text-gray-400 disabled:opacity-40"
            >
              ↻
            </button>
            {selectedFile &&
              ["docx", "xlsx", "pptx"].includes(
                (selectedFile.name.split(".").pop() ?? "").toLowerCase(),
              ) && (
                <>
                  <button
                    type="button"
                    data-testid="undo-last-edit"
                    onClick={() => void handleUndoLastEdit()}
                    disabled={undoing}
                    title={t("office.undoLastEdit", "撤销上次编辑")}
                    aria-label={t("office.undoLastEdit", "撤销上次编辑")}
                    className="px-2 py-0.5 text-xs rounded hover:bg-gray-200 dark:hover:bg-gray-700 text-gray-600 dark:text-gray-400 disabled:opacity-40"
                  >
                    ↶
                  </button>
                  <OfficeUndoHistoryMenu
                    target={selectedFile.path ?? selectedFile.name}
                    disabled={undoing}
                    onUndo={handleUndoVersion}
                  />
                </>
              )}
            {selectedFile && (
              <OfficeExportMenu
                fileName={selectedFile.name}
                onError={showActionError}
              />
            )}
            <button
              onClick={handleDownload}
              className="px-2 py-0.5 text-xs rounded hover:bg-gray-200 dark:hover:bg-gray-700 text-gray-600 dark:text-gray-400"
            >
              {t("office.download", "下载")}
            </button>
            <button
              type="button"
              onClick={() => void handleOpenWithSystem()}
              title={t("office.openWithSystemHint", "用系统应用打开")}
              aria-label={t("office.openWithSystemHint", "用系统应用打开")}
              className="px-2 py-0.5 text-xs rounded hover:bg-gray-200 dark:hover:bg-gray-700 text-gray-600 dark:text-gray-400"
            >
              {t("office.openWithSystem", "系统打开")}
            </button>
          </div>
        </div>
      )}

      {selectedFile && (
        <OfficeEditToolbar
          fileName={selectedFile.name}
          filePath={selectedFile.path ?? selectedFile.name}
          onError={showActionError}
          onEdited={handleRefreshPreview}
        />
      )}

      {selectedFile &&
        activeSession &&
        (activeSession.revision > 0 || activeSession.status === "conflict") && (
        <div
          data-testid="office-draft-bar"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-blue-200 bg-blue-50 px-3 py-1.5 text-xs text-blue-800 dark:border-blue-900/40 dark:bg-blue-950/30 dark:text-blue-200"
        >
          <span data-testid="office-draft-status" role="status">
            {activeSession.status === "conflict"
              ? t(
                  "office.draftConflict",
                  "草稿冲突：原文件已被外部修改，可另存副本或放弃草稿后重新编辑",
                )
              : t(
                  "office.draftEditingStatus",
                  "草稿编辑中 · 第 {{revision}} 步 · 原文件未修改",
                  { revision: activeSession.revision },
                )}
          </span>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              data-testid="office-draft-history-toggle"
              aria-expanded={draftHistoryOpen}
              onClick={() => setDraftHistoryOpen((value) => !value)}
              className="rounded border border-blue-300 px-1.5 py-0.5 hover:bg-blue-100 disabled:opacity-40 dark:border-blue-800 dark:hover:bg-blue-900/40"
            >
              {t("office.draftHistory", "操作记录")}
            </button>
            <button
              type="button"
              data-testid="office-draft-undo"
              title={t(
                "office.draftUndoShortcut",
                "撤销一步（Ctrl/Cmd+Z）",
              )}
              disabled={
                draftBusy ||
                activeSession.status !== "active" ||
                activeSession.revision <= 0
              }
              onClick={() => void handleDraftUndo()}
              className="rounded border border-blue-300 px-1.5 py-0.5 hover:bg-blue-100 disabled:opacity-40 dark:border-blue-800 dark:hover:bg-blue-900/40"
            >
              {t("office.draftUndo", "撤销一步")}
            </button>
            <button
              type="button"
              data-testid="office-draft-redo"
              title={t(
                "office.draftRedoShortcut",
                "重做一步（Ctrl/Cmd+Shift+Z）",
              )}
              disabled={
                draftBusy ||
                activeSession.status !== "active" ||
                !(activeSession.redoStack?.length ?? 0)
              }
              onClick={() => void handleDraftRedo()}
              className="rounded border border-blue-300 px-1.5 py-0.5 hover:bg-blue-100 disabled:opacity-40 dark:border-blue-800 dark:hover:bg-blue-900/40"
            >
              {t("office.draftRedo", "重做一步")}
            </button>
            {activeSession.status === "conflict" && (
              <button
                type="button"
                data-testid="office-draft-rebuild"
                disabled={draftBusy}
                onClick={openDraftRebuildDialog}
                className="rounded border border-amber-300 px-1.5 py-0.5 hover:bg-amber-100 disabled:opacity-40 dark:border-amber-800 dark:hover:bg-amber-900/40"
              >
                {t("office.draftRebuild", "基于最新文件重建")}
              </button>
            )}
            <button
              type="button"
              data-testid="office-draft-save-copy"
              disabled={
                draftBusy ||
                (activeSession.status !== "active" &&
                  activeSession.status !== "conflict")
              }
              onClick={openDraftCopyDialog}
              className="rounded border border-blue-300 px-1.5 py-0.5 hover:bg-blue-100 disabled:opacity-40 dark:border-blue-800 dark:hover:bg-blue-900/40"
            >
              {t("office.draftSaveCopy", "另存副本")}
            </button>
            <button
              type="button"
              data-testid="office-draft-commit"
              disabled={draftBusy || activeSession.status !== "active"}
              onClick={openDraftPublishDialog}
              className="rounded border border-blue-300 px-1.5 py-0.5 font-medium hover:bg-blue-100 disabled:opacity-40 dark:border-blue-800 dark:hover:bg-blue-900/40"
            >
              {t("office.draftPublish", "发布到原文件")}
            </button>
            <button
              type="button"
              data-testid="office-draft-discard"
              disabled={draftBusy}
              onClick={() => void handleDraftDiscard()}
              className="rounded border border-blue-300 px-1.5 py-0.5 hover:bg-blue-100 disabled:opacity-40 dark:border-blue-800 dark:hover:bg-blue-900/40"
            >
              {t("office.draftDiscard", "放弃草稿")}
            </button>
          </div>
        </div>
      )}

      {draftHistoryOpen &&
        activeSession &&
        selectedFile &&
        (activeSession.revision > 0 ||
          activeSession.status === "conflict") && (
          <div
            data-testid="office-draft-history"
            className="max-h-44 shrink-0 overflow-y-auto border-b border-blue-200 bg-blue-50/70 px-3 py-1.5 text-[11px] text-gray-700 dark:border-blue-900/40 dark:bg-blue-950/20 dark:text-gray-300"
          >
            {activeSession.operations.length === 0 ? (
              <div className="text-gray-500 dark:text-gray-400">
                {t("office.draftHistoryEmpty", "暂无草稿操作")}
              </div>
            ) : (
              <div className="flex flex-col gap-1">
                <div className="flex items-center gap-1">
                  <div className="flex items-center gap-0.5">
                    {(
                      [
                        ["all", t("office.draftHistoryFilterAll", "全部")],
                        [
                          "ai",
                          t("office.draftOriginAi", "AI"),
                        ],
                        [
                          "user",
                          t("office.draftOriginUser", "人工"),
                        ],
                      ] as const
                    ).map(([filter, label]) => (
                      <button
                        key={filter}
                        type="button"
                        data-testid={`office-draft-history-filter-${filter}`}
                        aria-pressed={historyOriginFilter === filter}
                        onClick={() => {
                          setHistoryOriginFilter(filter);
                          setLocatedHistoryRevision(null);
                        }}
                        className={`rounded border px-1 text-[10px] ${
                          historyOriginFilter === filter
                            ? "border-blue-500 bg-blue-100 text-blue-800 dark:border-blue-400 dark:bg-blue-900/50 dark:text-blue-200"
                            : "border-blue-200 hover:bg-blue-100 dark:border-blue-800 dark:hover:bg-blue-900/40"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                    {hasHistoryFilters && (
                      <button
                        type="button"
                        data-testid="office-draft-history-clear-filters"
                        onClick={() => {
                          setHistoryOriginFilter("all");
                          setHistoryTimeFilter("all");
                          setHistoryKeyword("");
                          setLocatedHistoryRevision(null);
                        }}
                        className="ml-1 shrink-0 rounded border border-blue-200 px-1 text-[10px] hover:bg-blue-100 dark:border-blue-800 dark:hover:bg-blue-900/40"
                      >
                        {t("office.draftHistoryClearFilters", "清除筛选")}
                      </button>
                    )}
                    <span
                      data-testid="office-draft-history-count"
                      className="ml-1 shrink-0 text-[10px] text-gray-500 dark:text-gray-400"
                    >
                      {t("office.draftHistoryCount", "显示 {{shown}} / {{total}} 步", {
                        shown: filteredHistoryOperations.length,
                        total: activeSession.operations.length,
                      })}
                    </span>
                  </div>
                  <input
                    type="search"
                    data-testid="office-draft-history-search"
                    value={historyKeyword}
                    placeholder={t(
                      "office.draftHistorySearchPlaceholder",
                      "搜索操作...",
                    )}
                    aria-label={t(
                      "office.draftHistorySearchPlaceholder",
                      "搜索操作...",
                    )}
                    onChange={(event) => {
                      setHistoryKeyword(event.target.value);
                      setLocatedHistoryRevision(null);
                    }}
                    className="w-24 rounded border border-blue-200 bg-transparent px-1 text-[10px] dark:border-blue-800"
                  />
                  <select
                    data-testid="office-draft-history-time-filter"
                    aria-label={t("office.draftHistoryTimeFilter", "时间范围")}
                    value={historyTimeFilter}
                    onChange={(event) => {
                      setHistoryTimeFilter(
                        event.target.value as DraftHistoryTimeFilter,
                      );
                      setLocatedHistoryRevision(null);
                    }}
                    className="rounded border border-blue-200 bg-transparent px-1 text-[10px] dark:border-blue-800"
                  >
                    <option value="all">
                      {t("office.draftHistoryTimeAll", "全部时间")}
                    </option>
                    <option value="1h">
                      {t("office.draftHistoryTime1h", "最近 1 小时")}
                    </option>
                    <option value="today">
                      {t("office.draftHistoryTimeToday", "今天")}
                    </option>
                    <option value="7d">
                      {t("office.draftHistoryTime7d", "最近 7 天")}
                    </option>
                  </select>
                  <div className="ml-auto flex items-center gap-1">
                  <button
                    type="button"
                    data-testid="office-draft-history-copy"
                    onClick={() => {
                      const text = formatDraftHistoryText(activeSession);
                      if (!navigator.clipboard?.writeText) {
                        setActionError(
                          t(
                            "office.draftHistoryCopyFailed",
                            "复制操作记录失败",
                          ),
                        );
                        return;
                      }
                      void navigator.clipboard
                        .writeText(text)
                        .then(() =>
                          setActionNotice(
                            t(
                              "office.draftHistoryCopied",
                              "操作记录已复制",
                            ),
                          ),
                        )
                        .catch(() =>
                          setActionError(
                            t(
                              "office.draftHistoryCopyFailed",
                              "复制操作记录失败",
                            ),
                          ),
                        );
                    }}
                    className="rounded border border-blue-200 px-1 text-[10px] hover:bg-blue-100 dark:border-blue-800 dark:hover:bg-blue-900/40"
                  >
                    {t("office.draftHistoryCopy", "复制记录")}
                  </button>
                  <button
                    type="button"
                    data-testid="office-draft-history-export"
                    onClick={() =>
                      downloadDraftHistoryText(
                        formatDraftHistoryText(activeSession),
                        selectedFile.name,
                      )
                    }
                    className="rounded border border-blue-200 px-1 text-[10px] hover:bg-blue-100 dark:border-blue-800 dark:hover:bg-blue-900/40"
                  >
                    {t("office.draftHistoryExport", "导出记录")}
                  </button>
                  <button
                    type="button"
                    data-testid="office-draft-history-export-json"
                    onClick={() =>
                      downloadDraftHistoryJson(
                        formatDraftHistoryJson(activeSession),
                        selectedFile.name,
                      )
                    }
                    className="rounded border border-blue-200 px-1 text-[10px] hover:bg-blue-100 dark:border-blue-800 dark:hover:bg-blue-900/40"
                  >
                    {t("office.draftHistoryExportJson", "导出 JSON")}
                  </button>
                  </div>
                </div>
                {activeSession.operations.length > 0 &&
                  filteredHistoryOperations.length === 0 && (
                    <div className="text-gray-500 dark:text-gray-400">
                      {t("office.draftHistoryNoMatch", "没有匹配的操作")}
                    </div>
                  )}
                {[...filteredHistoryOperations]
                  .reverse()
                  .map((operation) => {
                    const target = focusTargetFromReference(
                      operation.reference,
                    );
                    const summary = operation.changeSummary;
                    const additions = summary?.additions ?? [];
                    const removals = summary?.removals ?? [];
                    const hasDiff =
                      additions.length > 0 ||
                      removals.length > 0 ||
                      Boolean(summary?.note);
                    const diffOpen =
                      historyDiffRevision === operation.revision;
                    return (
                      <div
                        key={`${operation.revision}:${operation.timestamp}`}
                        className="flex flex-col gap-0.5"
                      >
                        <div
                          data-testid={`office-draft-history-step-${operation.revision}`}
                          data-located={
                            locatedHistoryRevision === operation.revision
                              ? true
                              : undefined
                          }
                          className={`flex items-center gap-1.5 rounded px-1 -mx-1 ${
                            locatedHistoryRevision === operation.revision
                              ? "bg-blue-100/80 dark:bg-blue-900/40"
                              : ""
                          }`}
                        >
                          <span className="shrink-0 font-mono text-[10px] text-blue-700 dark:text-blue-300">
                            #{operation.revision}
                          </span>
                          <span
                            data-testid={`office-draft-history-time-${operation.revision}`}
                            title={formatDraftOperationTime(
                              operation.timestamp,
                              { full: true },
                            )}
                            className="shrink-0 font-mono text-[9px] text-gray-400 dark:text-gray-500"
                          >
                            {formatDraftOperationTime(operation.timestamp)}
                          </span>
                          <span className="shrink-0 rounded bg-blue-100 px-1 text-[10px] dark:bg-blue-900/50">
                            {operation.origin === "ai"
                              ? t("office.draftOriginAi", "AI")
                              : t("office.draftOriginUser", "人工")}
                          </span>
                          <span
                            className="min-w-0 flex-1 truncate"
                            title={operation.summary}
                          >
                            {operation.summary || operation.op}
                          </span>
                          {hasDiff && (
                            <button
                              type="button"
                              data-testid={`office-draft-history-diff-toggle-${operation.revision}`}
                              aria-expanded={diffOpen}
                              onClick={() =>
                                setHistoryDiffRevision((prev) =>
                                  prev === operation.revision
                                    ? null
                                    : operation.revision,
                                )
                              }
                              className="shrink-0 rounded border border-blue-200 px-1 text-[10px] hover:bg-blue-100 dark:border-blue-800 dark:hover:bg-blue-900/40"
                            >
                              {t("office.draftHistoryDiff", "差异")}
                            </button>
                          )}
                          <button
                            type="button"
                            data-testid={`office-draft-history-locate-${operation.revision}`}
                            disabled={!target}
                            onClick={(event) => {
                              if (!target) return;
                              useOfficeStore
                                .getState()
                                .requestPreviewFocus(selectedFile.id, target);
                              setLocatedHistoryRevision(operation.revision);
                              event.currentTarget
                                .closest<HTMLElement>(
                                  `[data-testid="office-draft-history-step-${operation.revision}"]`,
                                )
                                ?.scrollIntoView?.({ block: "nearest" });
                            }}
                            className="shrink-0 rounded border border-blue-200 px-1 text-[10px] hover:bg-blue-100 disabled:opacity-40 dark:border-blue-800 dark:hover:bg-blue-900/40"
                          >
                            {t("office.draftHistoryLocate", "定位")}
                          </button>
                          {activeSession.status === "active" &&
                            activeSession.revision > operation.revision && (
                              <button
                                type="button"
                                data-testid={`office-draft-history-undo-${operation.revision}`}
                                disabled={draftBusy}
                                onClick={() =>
                                  void handleDraftUndoToRevision(
                                    operation.revision,
                                  )
                                }
                                className="shrink-0 rounded border border-blue-200 px-1 text-[10px] hover:bg-blue-100 disabled:opacity-40 dark:border-blue-800 dark:hover:bg-blue-900/40"
                              >
                                {t("office.draftHistoryUndoTo", "回退到此步")}
                              </button>
                            )}
                        </div>
                        {diffOpen && hasDiff && (
                          <div
                            data-testid={`office-draft-history-diff-${operation.revision}`}
                            className="ml-4 space-y-0.5 border-l-2 border-blue-200 pl-2 text-[10px] dark:border-blue-800"
                          >
                            {removals.map((line, index) => (
                              <div
                                key={`-${index}`}
                                className="whitespace-pre-wrap break-all text-red-700 dark:text-red-300"
                              >
                                - {line}
                              </div>
                            ))}
                            {additions.map((line, index) => (
                              <div
                                key={`+${index}`}
                                className="whitespace-pre-wrap break-all text-green-700 dark:text-green-300"
                              >
                                + {line}
                              </div>
                            ))}
                            {summary?.note && (
                              <div className="text-gray-500 dark:text-gray-400">
                                {summary.note}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
              </div>
            )}
          </div>
        )}

      {draftDialog && selectedFile && (
        <div
          data-testid="office-draft-dialog"
          role="dialog"
          aria-modal="true"
          aria-label={
            draftDialog.mode === "copy"
              ? t("office.draftCopyDialogTitle", "另存草稿副本")
              : draftDialog.mode === "rebuild"
                ? t("office.draftRebuildConfirmTitle", "基于最新文件重建草稿")
                : t("office.draftPublishConfirmTitle", "确认覆盖发布草稿")
          }
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4"
        >
          <div className="w-[440px] max-w-full rounded-lg bg-white p-4 shadow-xl dark:bg-neutral-900">
            <h3 className="text-sm font-medium text-gray-900 dark:text-gray-100">
              {draftDialog.mode === "copy"
                ? t("office.draftCopyDialogTitle", "另存草稿副本")
                : draftDialog.mode === "rebuild"
                  ? t("office.draftRebuildConfirmTitle", "基于最新文件重建草稿")
                  : t("office.draftPublishConfirmTitle", "确认覆盖发布草稿")}
            </h3>
            <p className="mt-2 whitespace-pre-line text-xs text-gray-600 dark:text-gray-300">
              {draftDialog.mode === "copy"
                ? t(
                    "office.draftCopyDialogMessage",
                    "副本将保存到输出目录，原文件保持不变；文件名冲突会自动追加序号。",
                  )
                : draftDialog.mode === "rebuild"
                  ? t(
                      "office.draftRebuildConfirmMessage",
                      "将放弃当前冲突草稿并基于最新原文件重新创建编辑草稿；未另存的草稿修改将丢失（可先另存副本）。",
                    )
                  : t(
                      "office.draftPublishConfirmMessage",
                      "将用当前草稿覆盖原文件：{{path}}\n发布时原子写入并保留历史备份，可在历史中撤销。",
                      { path: selectedFile.path ?? selectedFile.name },
                    )}
            </p>
            {draftDialog.mode === "copy" && (
              <label className="mt-3 block text-xs text-gray-700 dark:text-gray-300">
                {t("office.draftCopyFilenameLabel", "副本文件名")}
                <input
                  data-testid="office-draft-copy-filename"
                  value={draftDialog.filename}
                  autoFocus
                  onChange={(event) =>
                    setDraftDialog((prev) =>
                      prev ? { ...prev, filename: event.target.value } : prev,
                    )
                  }
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void handleDraftConfirm();
                    } else if (event.key === "Escape") {
                      setDraftDialog(null);
                    }
                  }}
                  className="mt-1 w-full rounded border border-gray-300 bg-white px-2 py-1 text-xs text-gray-800 outline-none focus:border-blue-500 dark:border-neutral-600 dark:bg-neutral-800 dark:text-gray-100"
                />
              </label>
            )}
            <div className="mt-4 flex justify-end gap-2 text-xs">
              <button
                type="button"
                data-testid="office-draft-dialog-cancel"
                disabled={draftBusy}
                onClick={() => setDraftDialog(null)}
                className="rounded border border-gray-300 px-2.5 py-1 hover:bg-gray-100 disabled:opacity-40 dark:border-neutral-600 dark:hover:bg-neutral-800"
              >
                {t("common.cancel", "取消")}
              </button>
              <button
                type="button"
                data-testid="office-draft-dialog-confirm"
                disabled={
                  draftBusy ||
                  (draftDialog.mode === "copy" &&
                    !draftDialog.filename.trim())
                }
                onClick={() => void handleDraftConfirm()}
                className="rounded bg-blue-600 px-2.5 py-1 font-medium text-white hover:bg-blue-700 disabled:opacity-40"
              >
                {draftDialog.mode === "copy"
                  ? t("office.draftCopyConfirmButton", "保存副本")
                  : draftDialog.mode === "rebuild"
                    ? t("office.draftRebuildConfirmButton", "放弃并重建")
                    : t("office.draftPublishConfirmButton", "确认覆盖发布")}
              </button>
            </div>
          </div>
        </div>
      )}

      {staleChange && selectedFile && (
        <div
          data-testid="preview-stale-banner"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-amber-200 bg-amber-50 px-3 py-1.5 text-xs text-amber-800 dark:border-amber-900/40 dark:bg-amber-950/30 dark:text-amber-200"
        >
          <span>{t("office.previewFileChanged", "文件已在外部更新")}</span>
          <button
            type="button"
            data-testid="preview-reload-changed"
            onClick={() => void handleRefreshPreview()}
            className="shrink-0 rounded border border-amber-300 px-1.5 py-0.5 hover:bg-amber-100 dark:border-amber-800 dark:hover:bg-amber-900/40"
          >
            {t("office.previewReloadNow", "重新加载")}
          </button>
        </div>
      )}

      {/* 内容区：PDF/图片/Docx/Xlsx/Pptx 由渲染器消费缩放（保持清晰）；其余内容按缩放比例反向设置布局尺寸再 scale */}
      <div
        ref={previewAreaRef}
        className="flex-1 min-h-0 overflow-hidden"
        aria-live="polite"
      >
        {selectedFile && showPrintView ? (
          <OfficePrintView
            key={`print:${selectedFile.id}:${previewVersion}`}
            fileName={selectedFile.name}
          />
        ) : (
          <div
            className={selectedOwnsZoom ? "h-full" : "origin-top-left"}
            style={
              selectedOwnsZoom
                ? undefined
                : {
                    width: `${10000 / previewZoom}%`,
                    height: `${10000 / previewZoom}%`,
                    transform: `scale(${previewZoom / 100})`,
                  }
            }
          >
            {/* 加载/成功/失败三态由渲染器自身维护；此处只在选中文件后挂载渲染器，
                仅 error 态由外层接管展示（避免 loading 态把渲染器挡在门外形成死锁） */}
            {previewState === "error" ? (
              <ErrorState
                message={
                  previewError ?? t("office.previewError", "文档加载失败")
                }
                onRetry={() => {
                  if (selectedFile) {
                    setPreviewState("loading");
                  }
                }}
                onDownload={handleDownload}
              />
            ) : (
              selectedFile && (
                <PreviewContent
                  key={`${selectedFile.id}:${previewVersion}:${activeDraft?.id ?? ""}`}
                  file={selectedFile}
                  draftRelativePath={activeDraft?.draftRelativePath}
                  draftRevision={activeDraft?.revision}
                  onActionError={showActionError}
                  contentZoom={previewZoom}
                  onZoomChange={setPreviewZoom}
                />
              )
            )}
          </div>
        )}
      </div>
      <ActionErrorToast message={actionError} />
      <ActionNoticeToast message={actionNotice} />
    </div>
  );
}

/** 操作成功提示浮层（底部居中，自动消失由父组件控制） */
function ActionNoticeToast({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <div
      role="status"
      className="fixed bottom-6 left-1/2 z-50 -translate-x-1/2 rounded-lg bg-emerald-600 px-4 py-2 text-sm text-white shadow-lg"
    >
      {message}
    </div>
  );
}

/** 操作失败提示浮层（底部居中，自动消失由父组件控制） */
function ActionErrorToast({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <div
      role="alert"
      className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 px-4 py-2 bg-red-600 text-white text-sm rounded-lg shadow-lg"
    >
      {message}
    </div>
  );
}

// ========== 子组件 ==========

/** EmptyState — 首次引导（3 个操作入口） */
function EmptyState({
  onActionError,
}: {
  onActionError: (message: string) => void;
}) {
  const { t } = useTranslation();

  const focusChat = (prompt: string) => {
    fillOfficeChatInput(prompt);
  };

  const handleUpload = () => {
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
          module: "views:office:CenterPanel",
          action: "emptyUpload",
        });
        onActionError(t("office.uploadFailed", "上传失败"));
      }
    };
    input.click();
  };

  return (
    <div className="flex-1 flex items-center justify-center">
      <div className="text-center max-w-sm px-6">
        <div className="text-3xl mb-4" aria-hidden="true">
          📂
        </div>
        <p className="text-gray-500 dark:text-gray-400 mb-6 text-sm">
          {t("office.emptyState", "点击左侧文档预览，或让 AI 帮你创建一份")}
        </p>
        <div className="flex flex-col gap-2">
          <button
            onClick={() => focusChat(t("office.promptCreateDoc"))}
            className="w-full px-4 py-2 text-sm bg-blue-600 text-white rounded-lg 
              hover:bg-blue-700 transition-colors font-medium"
          >
            🪄 {t("office.askAiToCreate", "让 AI 写一份文档")}
          </button>
          <button
            onClick={handleUpload}
            className="w-full px-4 py-2 text-sm border border-gray-300 
              dark:border-gray-600 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-800 
              transition-colors text-gray-700 dark:text-gray-300"
          >
            + {t("office.uploadFile", "上传文件")}
          </button>
          <button
            onClick={() => focusChat(t("office.promptViewSample"))}
            className="w-full px-4 py-2 text-sm border border-gray-300 
              dark:border-gray-600 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-800 
              transition-colors text-gray-700 dark:text-gray-300"
          >
            📖 {t("office.viewSample", "查看示例文档")}
          </button>
        </div>
      </div>
    </div>
  );
}

/** PreviewSkeleton — 加载骨架屏 */
function PreviewSkeleton() {
  const { t } = useTranslation();
  return (
    <div className="h-full flex items-center justify-center">
      <div className="text-center animate-pulse">
        <div className="w-48 h-4 bg-gray-200 dark:bg-gray-700 rounded mx-auto mb-2" />
        <div className="w-32 h-3 bg-gray-100 dark:bg-gray-800 rounded mx-auto" />
        <p className="text-sm text-gray-400 mt-3">{t("common.loading")}</p>
      </div>
    </div>
  );
}

/** ErrorState — 错误状态 + 重试 + 下载本地打开 */
function ErrorState({
  message,
  onRetry,
  onDownload,
}: {
  message: string;
  onRetry: () => void;
  onDownload: () => void;
}) {
  const { t } = useTranslation();

  return (
    <div className="h-full flex items-center justify-center">
      <div className="text-center max-w-sm px-6">
        <div className="text-2xl mb-3" aria-hidden="true">
          ⚠️
        </div>
        <p className="text-gray-700 dark:text-gray-300 mb-1 text-sm">
          {message}
        </p>
        <div className="flex flex-col gap-2 mt-4">
          <button
            onClick={onRetry}
            className="px-4 py-1.5 text-sm bg-blue-600 text-white rounded-lg 
              hover:bg-blue-700 transition-colors"
          >
            {t("office.retry", "重试")}
          </button>
          <button
            onClick={onDownload}
            className="px-4 py-1.5 text-sm border border-gray-300 
              dark:border-gray-600 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-800 
              transition-colors text-gray-700 dark:text-gray-300"
          >
            {t("office.downloadToOpen", "下载后用本地应用打开")}
          </button>
        </div>
      </div>
    </div>
  );
}

/** RenderFallback — 渲染失败降级为下载 */
function RenderFallback({
  file,
  onActionError,
}: {
  file: FileInfo;
  onActionError: (message: string) => void;
}) {
  const { t } = useTranslation();

  const handleDownload = async () => {
    const result = await downloadOfficeDoc(file.name);
    if (!result.ok) onActionError(t("office.downloadFailed", "下载失败"));
  };

  return (
    <div className="h-full flex items-center justify-center">
      <div className="text-center p-6">
        <p className="text-gray-500 dark:text-gray-400 mb-3 text-sm">
          {t("office.renderFailed", "渲染失败")}
        </p>
        <button
          onClick={handleDownload}
          className="px-4 py-1.5 text-sm border border-gray-300 
            dark:border-gray-600 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-800 
            transition-colors text-gray-700 dark:text-gray-300"
        >
          {t("office.downloadToOpen", "下载后用本地应用打开")}
        </button>
      </div>
    </div>
  );
}

/** UnsupportedFormat — 不支持格式降级 */
function UnsupportedFormat({
  file,
  onActionError,
}: {
  file: FileInfo;
  onActionError: (message: string) => void;
}) {
  const { t } = useTranslation();
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  const message = LEGACY_OFFICE_EXTENSIONS.has(ext)
    ? t("office.legacyOfficeUnsupported", "旧版 Office 格式（{{ext}}）无法内联预览，请另存为 .docx/.pptx 后再试", { ext })
    : t("office.unsupportedFormat", "该格式暂不支持预览");

  const handleDownload = async () => {
    const result = await downloadOfficeDoc(file.name);
    if (!result.ok) onActionError(t("office.downloadFailed", "下载失败"));
  };

  return (
    <div className="h-full flex items-center justify-center">
      <div className="text-center p-6">
        <div className="text-2xl mb-3" aria-hidden="true">
          📄
        </div>
        <p className="text-gray-500 dark:text-gray-400 mb-3 text-sm">
          {message}
        </p>
        <button
          onClick={handleDownload}
          className="px-4 py-1.5 text-sm border border-gray-300 
            dark:border-gray-600 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-800 
            transition-colors text-gray-700 dark:text-gray-300"
        >
          {t("office.downloadToOpen", "下载后用本地应用打开")}
        </button>
      </div>
    </div>
  );
}
