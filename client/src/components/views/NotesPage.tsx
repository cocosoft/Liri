/**
 * NotesPage — 笔记页面（连接 Notebook）
 *
 * 笔记直接读写 NotebookManager 管理的 .ipynb 文件（/v1/notebooks）。
 * 不含代码单元的 notebook 可在此编辑 Markdown 内容；含代码单元的 notebook
 * 以只读方式展示，避免笔记编辑器误删代码单元。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import MarkdownRenderer from "../ChatArea/MarkdownRenderer";
import {
  notebookService,
  NotebookRequestError,
  type NotebookDetail,
  type NotebookSearchHit,
  type NotebookSummary,
  type NoteCaptureSettings,
  type NoteScope,
  type NoteSnapshotMeta,
  type TrashNoteMeta,
} from "../../services/notebookService";
import { isTauri } from "../../services/tauriProxy";
import { handleClientError } from "@/utils/handleError";
import {
  clearNoteDraft,
  readNoteDraft,
  writeNoteDraft,
} from "@/utils/notesDraft";
import { extractNoteFolder } from "@/utils/noteFolder";
import { triggerBlobDownload } from "../../utils/exportMessage";
import { toastInfo } from "../../stores/toastStore";

const MD_RECENT_KEY = "liri-notes-open-md-paths";
const NOTES_PAGE_SIZE = 50;

interface NotesPageParams {
  scope?: NoteScope;
  tag?: string;
  limit: number;
  offset: number;
}

interface NotesPageResult {
  notebooks: NotebookSummary[];
  total: number | null;
  facets?: { tags: string[]; folders: string[] };
}

async function fetchNotesPage(
  params: NotesPageParams,
): Promise<NotesPageResult> {
  if (typeof notebookService.listNotesPage === "function") {
    const page = await notebookService.listNotesPage(params);
    const notebooks = Array.isArray(page?.notebooks) ? page.notebooks : [];
    const facets =
      page?.facets && typeof page.facets === "object" ? page.facets : undefined;
    return {
      notebooks,
      total: typeof page?.total === "number" ? page.total : notebooks.length,
      ...(facets ? { facets } : {}),
    };
  }
  const filterParams: { scope?: NoteScope; tag?: string } = {};
  if (params.scope) filterParams.scope = params.scope;
  if (params.tag) filterParams.tag = params.tag;
  const list = await notebookService.listNotes(
    Object.keys(filterParams).length > 0 ? filterParams : undefined,
  );
  return { notebooks: Array.isArray(list) ? list : [], total: null };
}

function detailToSummary(detail: NotebookDetail): NotebookSummary {
  return {
    id: detail.id,
    title: detail.title,
    preview: detail.preview,
    updatedAt: detail.updatedAt,
    path: detail.path,
    cellCount: detail.cellCount,
    editable: detail.editable,
    isNote: detail.isNote,
    format: detail.format,
    revision: detail.revision,
    source: detail.source,
    scope: detail.scope,
    tags: detail.tags,
  };
}

type EditorMode = "edit" | "preview" | "split";

type FormatAction =
  | "bold"
  | "italic"
  | "heading"
  | "quote"
  | "code"
  | "codeBlock"
  | "bullet"
  | "numbered"
  | "task"
  | "link"
  | "divider";

export default function NotesPage() {
  const { t } = useTranslation();
  const [notes, setNotes] = useState<NotebookSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editingNew, setEditingNew] = useState(false);
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [baselineTitle, setBaselineTitle] = useState("");
  const [baselineContent, setBaselineContent] = useState("");
  const [editable, setEditable] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<EditorMode>("split");
  const [search, setSearch] = useState("");
  const [mdDialogOpen, setMdDialogOpen] = useState(false);
  const [mdPath, setMdPath] = useState("");
  const [mdError, setMdError] = useState<string | null>(null);
  const [openingMd, setOpeningMd] = useState(false);
  const [revision, setRevision] = useState<string | null>(null);
  const [conflictServerNote, setConflictServerNote] =
    useState<NotebookDetail | null>(null);
  const [draftRecovered, setDraftRecovered] = useState(false);
  const [searchHits, setSearchHits] = useState<NotebookSearchHit[] | null>(
    null,
  );
  const [historySnapshots, setHistorySnapshots] = useState<
    NoteSnapshotMeta[] | null
  >(null);
  const [trashItems, setTrashItems] = useState<TrashNoteMeta[] | null>(null);
  const [panelBusy, setPanelBusy] = useState(false);
  const [scopeFilter, setScopeFilter] = useState<NoteScope | "">("");
  const [tagFilter, setTagFilter] = useState("");
  const [folderFilter, setFolderFilter] = useState("");
  const [tagsText, setTagsText] = useState("");
  const [baselineTagsText, setBaselineTagsText] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [activeNote, setActiveNote] = useState<NotebookDetail | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [captureSettings, setCaptureSettings] =
    useState<NoteCaptureSettings | null>(null);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const requestSeq = useRef(0);
  const listRequestSeq = useRef(0);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const openingMdRef = useRef(false);
  const loadingMoreRef = useRef(false);
  const loadedCountRef = useRef(0);
  const openPanelSeq = useRef(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [nextOffset, setNextOffset] = useState(0);
  const [totalNotes, setTotalNotes] = useState<number | null>(null);
  const [facets, setFacets] = useState<{
    tags: string[];
    folders: string[];
  } | null>(null);

  const applyDetail = useCallback((detail: NotebookDetail) => {
    setSelectedId(detail.id);
    setActiveNote(detail);
    setEditingNew(false);
    setTitle(detail.title);
    setContent(detail.content);
    setBaselineTitle(detail.title);
    setBaselineContent(detail.content);
    setEditable(detail.editable);
    setRevision(detail.revision ?? null);
    const tagsValue = (detail.tags ?? []).join(", ");
    setTagsText(tagsValue);
    setBaselineTagsText(tagsValue);
    setConflictServerNote(null);
  }, []);

  const applyDraftIfAny = useCallback((detail: NotebookDetail): boolean => {
    const draft = readNoteDraft(detail.id);
    const tagsValue = (detail.tags ?? []).join(", ");
    const differs =
      draft !== null &&
      (draft.title !== detail.title ||
        draft.content !== detail.content ||
        (draft.tags !== undefined && draft.tags !== tagsValue));
    if (!differs) {
      clearNoteDraft(detail.id);
      setDraftRecovered(false);
      return false;
    }
    const recovered = draft!;
    setTitle(recovered.title);
    setContent(recovered.content);
    setTagsText(recovered.tags ?? tagsValue);
    setDraftRecovered(true);
    return true;
  }, []);

  const startNewNote = useCallback(() => {
    requestSeq.current += 1;
    setSelectedId(null);
    setActiveNote(null);
    setEditingNew(true);
    setBaselineTitle("");
    setBaselineContent("");
    setTagsText("");
    setBaselineTagsText("");
    setEditable(true);
    setError(null);
    setRevision(null);
    setConflictServerNote(null);
    const draft = readNoteDraft(null);
    if (draft) {
      setTitle(draft.title);
      setContent(draft.content);
      setTagsText(draft.tags ?? "");
      setDraftRecovered(true);
    } else {
      setTitle("");
      setContent("");
      setDraftRecovered(false);
    }
  }, []);

  const loadDetail = useCallback(
    async (id: string) => {
      const seq = ++requestSeq.current;
      setError(null);
      try {
        const detail: NotebookDetail = await notebookService.getNote(id);
        if (seq !== requestSeq.current) return;
        applyDetail(detail);
        applyDraftIfAny(detail);
      } catch (e) {
        if (seq !== requestSeq.current) return;
        setError(e instanceof Error ? e.message : String(e));
        handleClientError(e, {
          module: "views:NotesPage",
          action: "loadDetail",
        });
      }
    },
    [applyDetail, applyDraftIfAny],
  );

  const refreshList = useCallback(
    async (options?: {
      preserveLoaded?: boolean;
    }): Promise<NotebookSummary[] | null> => {
      const seq = ++listRequestSeq.current;
      loadingMoreRef.current = false;
      setLoadingMore(false);
      if (!options?.preserveLoaded) {
        loadedCountRef.current = 0;
      }
      const fetchLimit = Math.min(
        500,
        Math.max(
          NOTES_PAGE_SIZE,
          options?.preserveLoaded ? loadedCountRef.current : 0,
        ),
      );
      setLoading(true);
      setError(null);
      try {
        const params: { scope?: NoteScope; tag?: string } = {};
        if (scopeFilter) params.scope = scopeFilter;
        if (tagFilter) params.tag = tagFilter;
        const page = await fetchNotesPage({
          ...params,
          limit: fetchLimit,
          offset: 0,
        });
        if (seq !== listRequestSeq.current) return null;
        let merged = page.notebooks;
        try {
          const stored = JSON.parse(
            localStorage.getItem(MD_RECENT_KEY) ?? "[]",
          ) as unknown;
          if (Array.isArray(stored)) {
            const keptPaths: string[] = [];
            let cleaned = false;
            for (const p of stored) {
              if (seq !== listRequestSeq.current) return null;
              if (typeof p !== "string" || !p.trim()) {
                cleaned = true;
                continue;
              }
              if (merged.some((n) => n.path === p)) {
                keptPaths.push(p);
                continue;
              }
              try {
                const detail = await notebookService.openMarkdown(p);
                if (seq !== listRequestSeq.current) return null;
                merged = [...merged, detailToSummary(detail)];
                keptPaths.push(p);
              } catch (e) {
                if (seq !== listRequestSeq.current) return null;
                const isDefinitiveFailure =
                  !(e instanceof NotebookRequestError) ||
                  e.status === 400 ||
                  e.status === 404;
                if (isDefinitiveFailure) {
                  // @ignore-catch — 文件已不存在或路径非法，清理过期最近记录
                  cleaned = true;
                } else {
                  keptPaths.push(p);
                }
              }
            }
            if (cleaned) {
              try {
                localStorage.setItem(MD_RECENT_KEY, JSON.stringify(keptPaths));
              } catch {
                // @ignore-catch — localStorage 不可用时忽略清理
              }
            }
          }
        } catch {
          // @ignore-catch — localStorage 不可用时不阻断笔记列表
        }
        if (seq !== listRequestSeq.current) return null;
        const normalizedTag = tagFilter.trim().toLowerCase();
        merged = merged
          .filter((note) => {
            if (scopeFilter && (note.scope ?? "user") !== scopeFilter) {
              return false;
            }
            if (
              normalizedTag &&
              !(note.tags ?? []).some(
                (tag) => tag.toLowerCase() === normalizedTag,
              )
            ) {
              return false;
            }
            return true;
          })
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        setNotes(merged);
        loadedCountRef.current = page.notebooks.length;
        setNextOffset(page.notebooks.length);
        setTotalNotes(page.total);
        setFacets(page.facets ?? null);
        return merged;
      } catch (e) {
        if (seq !== listRequestSeq.current) return null;
        setError(e instanceof Error ? e.message : String(e));
        handleClientError(e, {
          module: "views:NotesPage",
          action: "list",
        });
        return [];
      } finally {
        if (seq === listRequestSeq.current) setLoading(false);
      }
    },
    [scopeFilter, tagFilter],
  );

  const loadMoreNotes = useCallback(async () => {
    if (loadingMoreRef.current || loading || totalNotes === null) return;
    if (nextOffset >= totalNotes) return;
    const seq = listRequestSeq.current;
    const offset = nextOffset;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    setError(null);
    const params: { scope?: NoteScope; tag?: string } = {};
    if (scopeFilter) params.scope = scopeFilter;
    if (tagFilter) params.tag = tagFilter;
    try {
      const page = await fetchNotesPage({
        ...params,
        limit: NOTES_PAGE_SIZE,
        offset,
      });
      if (seq !== listRequestSeq.current) return;
      setNotes((prev) => {
        const byId = new Map(prev.map((note) => [note.id, note]));
        for (const note of page.notebooks) byId.set(note.id, note);
        return Array.from(byId.values()).sort((a, b) =>
          b.updatedAt.localeCompare(a.updatedAt),
        );
      });
      const pageTotal = page.total ?? totalNotes;
      const nextOffsetValue =
        page.notebooks.length > 0
          ? offset + page.notebooks.length
          : (pageTotal ?? offset);
      const resolvedNextOffset = Math.min(
        nextOffsetValue,
        pageTotal ?? nextOffsetValue,
      );
      setNextOffset(resolvedNextOffset);
      loadedCountRef.current = resolvedNextOffset;
      setTotalNotes(pageTotal);
    } catch (e) {
      if (seq !== listRequestSeq.current) return;
      setError(e instanceof Error ? e.message : String(e));
      handleClientError(e, {
        module: "views:NotesPage",
        action: "listMore",
      });
    } finally {
      if (seq === listRequestSeq.current) {
        loadingMoreRef.current = false;
        setLoadingMore(false);
      }
    }
  }, [loading, nextOffset, scopeFilter, tagFilter, totalNotes]);

  const openMarkdownPath = useCallback(
    async (rawPath: string) => {
      if (openingMdRef.current) return;
      const trimmed = rawPath.trim();
      if (!trimmed) return;
      openingMdRef.current = true;
      setOpeningMd(true);
      setMdError(null);
      setError(null);
      try {
        const detail = await notebookService.openMarkdown(trimmed);
        const summary = detailToSummary(detail);
        listRequestSeq.current += 1;
        setLoading(false);
        loadingMoreRef.current = false;
        setLoadingMore(false);
        setNotes((prev) => [
          summary,
          ...prev.filter((n) => n.id !== detail.id),
        ]);
        requestSeq.current += 1;
        applyDetail(detail);
        applyDraftIfAny(detail);
        setMdDialogOpen(false);
        setMdPath("");
        try {
          const stored = JSON.parse(
            localStorage.getItem(MD_RECENT_KEY) ?? "[]",
          ) as unknown;
          const prev = Array.isArray(stored)
            ? stored.filter((p): p is string => typeof p === "string")
            : [];
          const next = [
            ...(summary.path ? [summary.path] : []),
            ...prev.filter((p) => p !== summary.path),
          ].slice(0, 20);
          localStorage.setItem(MD_RECENT_KEY, JSON.stringify(next));
        } catch {
          // @ignore-catch — localStorage 不可用时仅在当前会话保留
        }
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        setMdError(message);
        setError(message);
        handleClientError(e, {
          module: "views:NotesPage",
          action: "openMarkdown",
        });
      } finally {
        openingMdRef.current = false;
        setOpeningMd(false);
      }
    },
    [applyDetail, applyDraftIfAny],
  );

  const handleOpenMdClick = async () => {
    if (isTauri) {
      try {
        const selected = await openFileDialog({
          multiple: false,
          filters: [{ name: "Markdown", extensions: ["md", "markdown"] }],
          title: t("notebookNotes.openMdTitle"),
        });
        if (typeof selected === "string") {
          await openMarkdownPath(selected);
          return;
        }
        if (selected === null) return;
      } catch {
        // @ignore-catch — 非 Tauri 或对话框不可用时回退到手输路径
      }
    }
    setMdError(null);
    setMdPath("");
    setMdDialogOpen(true);
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const list = await refreshList();
      if (cancelled || list === null) return;
      if (list.length > 0) {
        void loadDetail(list[0].id);
      } else {
        startNewNote();
      }
    })();
    return () => {
      cancelled = true;
      requestSeq.current += 1;
    };
  }, [refreshList, loadDetail, startNewNote]);

  const activeIsMarkdown = activeNote?.format === "markdown";
  const hasMoreNotes = totalNotes !== null && nextOffset < totalNotes;
  const displayedTotal =
    totalNotes === null ? notes.length : Math.max(totalNotes, notes.length);

  useEffect(() => {
    const q = search.trim();
    if (!q) {
      setSearchHits(null);
      return;
    }
    setSearchHits(null);
    let cancelled = false;
    const timer = setTimeout(() => {
      void notebookService
        .searchNotes(q, scopeFilter || undefined, tagFilter || undefined)
        .then((hits) => {
          if (!cancelled) setSearchHits(hits);
        })
        .catch((e) => {
          if (cancelled) return;
          // 服务端搜索失败时退回本地标题/预览过滤
          handleClientError(e, {
            module: "views:NotesPage",
            action: "search",
          });
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [search, scopeFilter, tagFilter, notes]);

  const availableTags = useMemo(() => {
    const tags = new Set<string>();
    for (const note of notes) {
      for (const tag of note.tags ?? []) tags.add(tag);
    }
    for (const tag of facets?.tags ?? []) tags.add(tag);
    return Array.from(tags).sort((a, b) => a.localeCompare(b));
  }, [notes, facets]);

  const availableFolders = useMemo(() => {
    const folders = new Set<string>();
    for (const note of notes) {
      const folder = extractNoteFolder(note.path);
      if (folder) folders.add(folder);
    }
    for (const folder of facets?.folders ?? []) folders.add(folder);
    return Array.from(folders).sort((a, b) => a.localeCompare(b));
  }, [notes, facets]);

  useEffect(() => {
    if (tagFilter && !availableTags.includes(tagFilter)) {
      setTagFilter("");
    }
  }, [availableTags, tagFilter]);

  useEffect(() => {
    if (folderFilter && !availableFolders.includes(folderFilter)) {
      setFolderFilter("");
    }
  }, [availableFolders, folderFilter]);

  const filteredNotes = useMemo<NotebookSearchHit[]>(() => {
    const rawQuery = search.trim();
    let result: NotebookSearchHit[];
    if (!rawQuery) {
      result = notes;
    } else if (searchHits) {
      result = searchHits;
    } else {
      const q = rawQuery.toLowerCase();
      result = notes.filter(
        (n) =>
          n.title.toLowerCase().includes(q) ||
          n.preview.toLowerCase().includes(q),
      );
    }
    let filtered = result;
    if (scopeFilter) {
      filtered = filtered.filter(
        (note) => (note.scope ?? "user") === scopeFilter,
      );
    }
    const normalizedTag = tagFilter.trim().toLowerCase();
    if (normalizedTag) {
      filtered = filtered.filter((note) =>
        (note.tags ?? []).some((tag) => tag.toLowerCase() === normalizedTag),
      );
    }
    if (folderFilter) {
      filtered = filtered.filter(
        (note) => extractNoteFolder(note.path) === folderFilter,
      );
    }
    return filtered;
  }, [notes, search, searchHits, scopeFilter, tagFilter, folderFilter]);

  const isDirty = editingNew
    ? title.trim().length > 0 ||
      content.trim().length > 0 ||
      tagsText.trim().length > 0
    : title !== baselineTitle ||
      content !== baselineContent ||
      tagsText !== baselineTagsText;
  const canSave =
    !saving &&
    editable &&
    (isDirty || editingNew) &&
    (title.trim().length > 0 || content.trim().length > 0);

  // 未保存草稿按笔记 id 持久化：切页/断线后重新打开可恢复
  useEffect(() => {
    if (selectedId === null && !editingNew) return;
    if (isDirty) {
      writeNoteDraft(selectedId, { title, content, tags: tagsText });
    } else {
      clearNoteDraft(selectedId);
    }
  }, [selectedId, editingNew, isDirty, title, content, tagsText]);

  const handleSave = useCallback(
    async (forceRevision?: string) => {
      if (saving || !editable) return;
      const opSeq = requestSeq.current;
      const trimmedContent = content;
      const firstLine =
        trimmedContent
          .split("\n")
          .map((line) => line.trim())
          .find((line) => line.length > 0) ?? "";
      const derivedTitle = Array.from(
        firstLine
          .replace(/^#+\s*/, "")
          .replace(/^>\s*/, "")
          .replace(/^[-*+]\s+/, "")
          .replace(/^\d+\.\s+/, "")
          .replace(/[*`~]/g, "")
          .trim(),
      )
        .slice(0, 30)
        .join("");
      const trimmedTitle = title.trim() || derivedTitle;
      if (!trimmedTitle && trimmedContent.trim().length === 0) return;
      setSaving(true);
      setError(null);
      try {
        const previousKey = editingNew || !selectedId ? null : selectedId;
        const expectedRevision = forceRevision ?? revision ?? undefined;
        const tags = tagsText
          .split(/[,，;；]/)
          .map((tag) => tag.trim())
          .filter((tag) => tag.length > 0);
        const saved =
          editingNew || !selectedId
            ? await notebookService.createNote({
                title: trimmedTitle,
                content: trimmedContent,
                tags,
              })
            : await notebookService.updateNote(selectedId, {
                title: trimmedTitle,
                content: trimmedContent,
                expectedRevision,
                tags,
              });
        clearNoteDraft(previousKey);
        clearNoteDraft(saved.id);
        if (opSeq === requestSeq.current) {
          setDraftRecovered(false);
          applyDetail(saved);
        }
        toastInfo(t("notebookNotes.saved"));
        await refreshList({ preserveLoaded: true });
      } catch (e) {
        if (e instanceof NotebookRequestError && e.status === 409) {
          const payload = e.payload as
            { notebook?: NotebookDetail } | undefined;
          if (payload?.notebook) {
            if (opSeq === requestSeq.current) {
              setConflictServerNote(payload.notebook);
            }
            return;
          }
        }
        if (opSeq === requestSeq.current) {
          setError(e instanceof Error ? e.message : String(e));
        }
        handleClientError(e, {
          module: "views:NotesPage",
          action: "save",
        });
      } finally {
        setSaving(false);
      }
    },
    [
      saving,
      editable,
      title,
      content,
      editingNew,
      selectedId,
      revision,
      tagsText,
      applyDetail,
      refreshList,
      t,
    ],
  );

  useEffect(() => {
    if (
      mdDialogOpen ||
      historySnapshots !== null ||
      trashItems !== null ||
      settingsOpen
    ) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleSave, mdDialogOpen, historySnapshots, trashItems, settingsOpen]);

  const openSettings = async () => {
    const seq = ++openPanelSeq.current;
    setError(null);
    try {
      const settings = await notebookService.getSettings();
      if (seq !== openPanelSeq.current) return;
      setCaptureSettings(settings.autoCapture);
      setSettingsOpen(true);
    } catch (e) {
      if (seq !== openPanelSeq.current) return;
      setError(e instanceof Error ? e.message : String(e));
      handleClientError(e, {
        module: "views:NotesPage",
        action: "getSettings",
      });
    }
  };

  const saveSettings = async () => {
    if (!captureSettings || settingsBusy) return;
    setSettingsBusy(true);
    setError(null);
    try {
      const settings = await notebookService.updateSettings(captureSettings);
      setCaptureSettings(settings.autoCapture);
      setSettingsOpen(false);
      toastInfo(t("notebookNotes.settingsSaved"));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      handleClientError(e, {
        module: "views:NotesPage",
        action: "updateSettings",
      });
    } finally {
      setSettingsBusy(false);
    }
  };

  const handleMove = async () => {
    if (!selectedId || editingNew || saving) return;
    if (activeNote?.format !== "markdown") return;
    const folder = window.prompt(
      t("notebookNotes.movePrompt"),
      extractNoteFolder(activeNote.path),
    );
    if (folder === null) return;
    const opSeq = requestSeq.current;
    setSaving(true);
    setError(null);
    try {
      const moved = await notebookService.moveNote(selectedId, folder);
      clearNoteDraft(selectedId);
      if (opSeq === requestSeq.current) {
        setDraftRecovered(false);
        applyDetail(moved);
        toastInfo(t("notebookNotes.moved"));
      }
      await refreshList({ preserveLoaded: true });
    } catch (e) {
      if (opSeq === requestSeq.current) {
        setError(e instanceof Error ? e.message : String(e));
      }
      handleClientError(e, {
        module: "views:NotesPage",
        action: "moveNote",
      });
    } finally {
      setSaving(false);
    }
  };

  const handleRename = async () => {
    if (!selectedId || editingNew || saving) return;
    if (activeNote?.format !== "markdown") return;
    const nextTitle = window.prompt(t("notebookNotes.renamePrompt"), title);
    if (nextTitle === null) return;
    const trimmed = nextTitle.trim();
    if (!trimmed || trimmed === title) return;
    const opSeq = requestSeq.current;
    setSaving(true);
    setError(null);
    try {
      const renamed = await notebookService.renameNote(selectedId, trimmed);
      clearNoteDraft(selectedId);
      if (opSeq === requestSeq.current) {
        setDraftRecovered(false);
        applyDetail(renamed);
        toastInfo(t("notebookNotes.renamed"));
      }
      await refreshList({ preserveLoaded: true });
    } catch (e) {
      if (opSeq === requestSeq.current) {
        setError(e instanceof Error ? e.message : String(e));
      }
      handleClientError(e, {
        module: "views:NotesPage",
        action: "renameNote",
      });
    } finally {
      setSaving(false);
    }
  };

  const toggleSelected = (id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const handleBatchDelete = async () => {
    if (selectedIds.length === 0 || panelBusy) return;
    if (
      !window.confirm(
        t("notebookNotes.confirmBatchDelete", { count: selectedIds.length }),
      )
    ) {
      return;
    }
    const opSeq = requestSeq.current;
    setPanelBusy(true);
    setError(null);
    try {
      const result = await notebookService.batchDeleteNotes(selectedIds);
      for (const id of result.deleted) clearNoteDraft(id);
      setSelectedIds((prev) =>
        prev.filter((id) => !result.deleted.includes(id)),
      );
      toastInfo(
        t("notebookNotes.batchDeleted", { count: result.deleted.length }),
      );
      const failedMessage =
        result.failed.length > 0
          ? `${t("notebookNotes.batchPartialFailed")}: ${result.failed
              .map((item) => item.message)
              .join("; ")}`
          : null;
      const list = await refreshList({ preserveLoaded: true });
      if (list === null || opSeq !== requestSeq.current) return;
      const currentDeleted =
        selectedId !== null && result.deleted.includes(selectedId);
      if (currentDeleted) {
        if (list.length > 0) void loadDetail(list[0].id);
        else startNewNote();
      } else if (list.length === 0) {
        startNewNote();
      }
      if (failedMessage) {
        setError(failedMessage);
      }
    } catch (e) {
      if (opSeq === requestSeq.current) {
        setError(e instanceof Error ? e.message : String(e));
      }
      handleClientError(e, {
        module: "views:NotesPage",
        action: "batchDelete",
      });
    } finally {
      setPanelBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!selectedId || editingNew || saving) return;
    if (!window.confirm(t("notebookNotes.confirmDelete"))) return;
    const opSeq = requestSeq.current;
    setSaving(true);
    setError(null);
    try {
      await notebookService.deleteNote(selectedId);
      clearNoteDraft(selectedId);
      setSelectedIds((prev) => prev.filter((id) => id !== selectedId));
      toastInfo(t("notebookNotes.deleted"));
      const list = await refreshList({ preserveLoaded: true });
      if (list === null || opSeq !== requestSeq.current) return;
      if (list.length > 0) {
        void loadDetail(list[0].id);
      } else {
        startNewNote();
      }
    } catch (e) {
      if (opSeq === requestSeq.current) {
        setError(e instanceof Error ? e.message : String(e));
      }
      handleClientError(e, {
        module: "views:NotesPage",
        action: "delete",
      });
    } finally {
      setSaving(false);
    }
  };

  const openHistory = async () => {
    if (!selectedId || editingNew) return;
    const opSeq = requestSeq.current;
    const seq = ++openPanelSeq.current;
    setError(null);
    try {
      const snapshots = await notebookService.listSnapshots(selectedId);
      if (opSeq !== requestSeq.current || seq !== openPanelSeq.current) return;
      setHistorySnapshots(snapshots);
    } catch (e) {
      if (opSeq !== requestSeq.current || seq !== openPanelSeq.current) return;
      setError(e instanceof Error ? e.message : String(e));
      handleClientError(e, {
        module: "views:NotesPage",
        action: "listSnapshots",
      });
    }
  };

  const handleRestoreSnapshot = async (snapshotId: string) => {
    if (!selectedId || panelBusy) return;
    const opSeq = requestSeq.current;
    setPanelBusy(true);
    setError(null);
    try {
      const restored = await notebookService.restoreSnapshot(
        selectedId,
        snapshotId,
      );
      clearNoteDraft(restored.id);
      if (opSeq === requestSeq.current) {
        applyDetail(restored);
        setDraftRecovered(false);
        toastInfo(t("notebookNotes.historyRestored"));
        const snapshots = await notebookService.listSnapshots(restored.id);
        if (opSeq === requestSeq.current) {
          setHistorySnapshots((prev) => (prev === null ? null : snapshots));
        }
      }
      await refreshList({ preserveLoaded: true });
    } catch (e) {
      if (opSeq === requestSeq.current) {
        setError(e instanceof Error ? e.message : String(e));
      }
      handleClientError(e, {
        module: "views:NotesPage",
        action: "restoreSnapshot",
      });
    } finally {
      setPanelBusy(false);
    }
  };

  const openTrash = async () => {
    const seq = ++openPanelSeq.current;
    setError(null);
    try {
      const items = await notebookService.listTrash();
      if (seq !== openPanelSeq.current) return;
      setTrashItems(items);
    } catch (e) {
      if (seq !== openPanelSeq.current) return;
      setError(e instanceof Error ? e.message : String(e));
      handleClientError(e, {
        module: "views:NotesPage",
        action: "listTrash",
      });
    }
  };

  const handleClearTrash = async () => {
    if (panelBusy) return;
    if (!window.confirm(t("notebookNotes.confirmClearTrash"))) return;
    setPanelBusy(true);
    setError(null);
    try {
      await notebookService.purgeTrash();
      setTrashItems((prev) => (prev === null ? null : []));
      toastInfo(t("notebookNotes.trashCleared"));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      handleClientError(e, {
        module: "views:NotesPage",
        action: "clearTrash",
      });
    } finally {
      setPanelBusy(false);
    }
  };

  const handlePurgeTrashItem = async (trashId: string) => {
    if (panelBusy) return;
    if (!window.confirm(t("notebookNotes.confirmPurgeTrash"))) return;
    setPanelBusy(true);
    setError(null);
    try {
      await notebookService.purgeTrash(trashId);
      setTrashItems((prev) =>
        prev === null ? null : prev.filter((item) => item.trashId !== trashId),
      );
      toastInfo(t("notebookNotes.trashDeleted"));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      handleClientError(e, {
        module: "views:NotesPage",
        action: "purgeTrashItem",
      });
    } finally {
      setPanelBusy(false);
    }
  };

  const handleRestoreTrash = async (trashId: string) => {
    if (panelBusy) return;
    const opSeq = requestSeq.current;
    setPanelBusy(true);
    setError(null);
    try {
      const restored = await notebookService.restoreTrash(trashId);
      toastInfo(t("notebookNotes.trashRestored"));
      try {
        const trashList = await notebookService.listTrash();
        setTrashItems((prev) => (prev === null ? null : trashList));
      } catch (trashErr) {
        setTrashItems((prev) =>
          prev ? prev.filter((item) => item.trashId !== trashId) : prev,
        );
        handleClientError(trashErr, {
          module: "views:NotesPage",
          action: "listTrash",
        });
      }
      const list = await refreshList({ preserveLoaded: true });
      if (opSeq !== requestSeq.current) return;
      const restoredNote = restored.notebook;
      if (restoredNote) {
        requestSeq.current += 1;
        setNotes((prev) =>
          prev.some((n) => n.id === restoredNote.id)
            ? prev
            : [detailToSummary(restoredNote), ...prev],
        );
        applyDetail(restoredNote);
        applyDraftIfAny(restoredNote);
      } else if (list !== null && list.length > 0) {
        void loadDetail(list[0].id);
      }
    } catch (e) {
      if (opSeq === requestSeq.current) {
        setError(e instanceof Error ? e.message : String(e));
      }
      handleClientError(e, {
        module: "views:NotesPage",
        action: "restoreTrash",
      });
    } finally {
      setPanelBusy(false);
    }
  };

  const handleExportMarkdown = () => {
    const safeTitle = Array.from(
      (title.trim() || activeNote?.title || "note").replace(
        /[\\/:*?"<>|]+/g,
        "_",
      ),
    )
      .slice(0, 60)
      .join("");
    const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
    triggerBlobDownload(blob, `${safeTitle || "note"}.md`);
  };

  const applyFormat = (action: FormatAction) => {
    if (!editable || saving) return;
    if (mode === "preview") setMode("edit");
    const textarea = textareaRef.current;
    const start = textarea?.selectionStart ?? content.length;
    const end = textarea?.selectionEnd ?? content.length;
    const selected = content.slice(start, end);
    let inserted = "";
    let cursorOffset = 0;
    const wrap = (before: string, after: string, fallback: string) => {
      const body = selected || fallback;
      inserted = `${before}${body}${after}`;
      cursorOffset = before.length + body.length;
    };
    switch (action) {
      case "bold":
        wrap("**", "**", t("notebookNotes.toolbarBold"));
        break;
      case "italic":
        wrap("*", "*", t("notebookNotes.toolbarItalic"));
        break;
      case "heading":
        wrap("## ", "", t("notebookNotes.toolbarHeading"));
        break;
      case "quote":
        wrap("> ", "", t("notebookNotes.toolbarQuote"));
        break;
      case "code":
        wrap("`", "`", "code");
        break;
      case "codeBlock":
        wrap("```\n", "\n```", "");
        break;
      case "bullet":
        wrap("- ", "", t("notebookNotes.toolbarBullet"));
        break;
      case "numbered":
        wrap("1. ", "", t("notebookNotes.toolbarNumbered"));
        break;
      case "task":
        wrap("- [ ] ", "", t("notebookNotes.toolbarTask"));
        break;
      case "link":
        wrap("[", "](https://)", selected || t("notebookNotes.toolbarLink"));
        break;
      case "divider":
        inserted = "\n---\n";
        cursorOffset = inserted.length;
        break;
    }
    const next = content.slice(0, start) + inserted + content.slice(end);
    setContent(next);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      const pos = start + cursorOffset;
      el.focus();
      el.setSelectionRange(pos, pos);
    });
  };

  const toolbarItems: Array<{
    action: FormatAction;
    label: string;
    text: string;
  }> = [
    { action: "bold", label: t("notebookNotes.toolbarBold"), text: "B" },
    { action: "italic", label: t("notebookNotes.toolbarItalic"), text: "I" },
    { action: "heading", label: t("notebookNotes.toolbarHeading"), text: "H" },
    { action: "quote", label: t("notebookNotes.toolbarQuote"), text: "❝" },
    { action: "code", label: t("notebookNotes.toolbarCode"), text: "</>" },
    {
      action: "codeBlock",
      label: t("notebookNotes.toolbarCodeBlock"),
      text: "{ }",
    },
    { action: "bullet", label: t("notebookNotes.toolbarBullet"), text: "•" },
    {
      action: "numbered",
      label: t("notebookNotes.toolbarNumbered"),
      text: "1.",
    },
    { action: "task", label: t("notebookNotes.toolbarTask"), text: "☐" },
    { action: "link", label: t("notebookNotes.toolbarLink"), text: "🔗" },
    {
      action: "divider",
      label: t("notebookNotes.toolbarDivider"),
      text: "—",
    },
  ];

  const showEditor = mode === "edit" || mode === "split";
  const showPreview = mode === "preview" || mode === "split";

  const editorPanel = (
    <textarea
      ref={textareaRef}
      value={content}
      onChange={(e) => setContent(e.target.value)}
      disabled={!editable || saving}
      placeholder={t("notebookNotes.contentPlaceholder")}
      data-testid="notebook-notes-content"
      className="min-h-[260px] flex-1 resize-none rounded-md border border-gray-200 bg-white px-3 py-2 font-mono text-sm leading-6 text-gray-800 outline-none focus:border-blue-400 disabled:cursor-not-allowed disabled:opacity-70 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200"
    />
  );

  const previewPanel = (
    <div
      className="min-h-[260px] flex-1 overflow-y-auto rounded-md border border-gray-200 bg-white px-4 py-3 dark:border-gray-600 dark:bg-gray-900"
      data-testid="notebook-notes-preview"
    >
      {content.trim() ? (
        <MarkdownRenderer content={content} />
      ) : (
        <div className="py-10 text-center text-xs text-gray-400 dark:text-gray-500">
          {t("notebookNotes.previewEmpty")}
        </div>
      )}
    </div>
  );

  const errorBanner = error ? (
    <div className="rounded bg-red-50 px-2 py-1.5 text-xs text-red-600 dark:bg-red-900/30 dark:text-red-300">
      {error}
    </div>
  ) : null;

  return (
    <div
      className="flex h-full w-full min-w-0 flex-1 flex-col overflow-hidden bg-gray-50 dark:bg-gray-900"
      data-testid="notes-page"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-200 bg-white px-6 py-4 dark:border-gray-700 dark:bg-gray-800">
        <div>
          <h1 className="text-lg font-semibold text-gray-900 dark:text-gray-100">
            {t("notebookNotes.title")}
          </h1>
          <p className="mt-0.5 text-xs text-gray-400 dark:text-gray-500">
            {t("notebookNotes.subtitle")}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="hidden text-[11px] text-gray-400 dark:text-gray-500 sm:inline">
            {t("notebookNotes.connected")}
          </span>
          <button
            onClick={() => void handleOpenMdClick()}
            data-testid="notes-open-md"
            className="rounded-md border border-gray-200 px-2.5 py-1.5 text-xs text-gray-600 transition-colors hover:bg-gray-100 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700"
          >
            {t("notebookNotes.openMd")}
          </button>
          <button
            onClick={() => void openSettings()}
            data-testid="notes-settings-open"
            className="rounded-md border border-gray-200 px-2.5 py-1.5 text-xs text-gray-600 transition-colors hover:bg-gray-100 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700"
          >
            {t("notebookNotes.autoCapture")}
          </button>
          <button
            onClick={() => void openHistory()}
            disabled={!selectedId || editingNew || panelBusy}
            data-testid="notes-history-open"
            className="rounded-md border border-gray-200 px-2.5 py-1.5 text-xs text-gray-600 transition-colors hover:bg-gray-100 disabled:opacity-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700"
          >
            {t("notebookNotes.history")}
          </button>
          <button
            onClick={() => void openTrash()}
            disabled={panelBusy}
            data-testid="notes-trash-open"
            className="rounded-md border border-gray-200 px-2.5 py-1.5 text-xs text-gray-600 transition-colors hover:bg-gray-100 disabled:opacity-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700"
          >
            {t("notebookNotes.trash")}
          </button>
          <button
            onClick={() => void refreshList({ preserveLoaded: true })}
            disabled={loading}
            className="rounded-md px-2.5 py-1.5 text-xs text-gray-500 transition-colors hover:bg-gray-100 disabled:opacity-50 dark:text-gray-400 dark:hover:bg-gray-700"
          >
            {t("notebookNotes.refresh")}
          </button>
          <button
            onClick={startNewNote}
            className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-blue-700"
            data-testid="notebook-notes-new"
          >
            + {t("notebookNotes.newNote")}
          </button>
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-hidden p-4 md:flex-row">
        <aside className="flex max-h-[38vh] w-full shrink-0 flex-col overflow-hidden rounded-xl border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800 md:max-h-none md:w-72">
          <div className="border-b border-gray-200 px-3 py-2 text-xs font-medium text-gray-500 dark:border-gray-700 dark:text-gray-400">
            {t("notebookNotes.listTitle")}
          </div>
          <div className="space-y-2 border-b border-gray-200 p-2 dark:border-gray-700">
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t("notebookNotes.searchPlaceholder")}
              className="w-full rounded-md border border-gray-200 bg-gray-50 px-2.5 py-1.5 text-xs text-gray-700 outline-none focus:border-blue-400 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-200"
            />
            <select
              value={scopeFilter}
              onChange={(e) => setScopeFilter(e.target.value as NoteScope | "")}
              data-testid="notes-scope-filter"
              aria-label={t("notebookNotes.scopeAll")}
              className="w-full rounded-md border border-gray-200 bg-gray-50 px-2.5 py-1.5 text-xs text-gray-700 outline-none focus:border-blue-400 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-200"
            >
              <option value="">{t("notebookNotes.scopeAll")}</option>
              <option value="user">{t("notebookNotes.scopeUser")}</option>
              <option value="workspace">
                {t("notebookNotes.scopeWorkspace")}
              </option>
              <option value="session">{t("notebookNotes.scopeSession")}</option>
            </select>
            <select
              value={tagFilter}
              onChange={(e) => setTagFilter(e.target.value)}
              data-testid="notes-tag-filter"
              aria-label={t("notebookNotes.tagAll")}
              className="w-full rounded-md border border-gray-200 bg-gray-50 px-2.5 py-1.5 text-xs text-gray-700 outline-none focus:border-blue-400 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-200"
            >
              <option value="">{t("notebookNotes.tagAll")}</option>
              {availableTags.map((tag) => (
                <option key={tag} value={tag}>
                  #{tag}
                </option>
              ))}
            </select>
            <select
              value={folderFilter}
              onChange={(e) => setFolderFilter(e.target.value)}
              data-testid="notes-folder-filter"
              aria-label={t("notebookNotes.folderAll")}
              className="w-full rounded-md border border-gray-200 bg-gray-50 px-2.5 py-1.5 text-xs text-gray-700 outline-none focus:border-blue-400 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-200"
            >
              <option value="">{t("notebookNotes.folderAll")}</option>
              {availableFolders.map((folder) => (
                <option key={folder} value={folder}>
                  {folder}
                </option>
              ))}
            </select>
          </div>
          {selectedIds.length > 0 && (
            <div className="flex items-center justify-between gap-2 border-b border-gray-200 px-2 py-1.5 text-[11px] dark:border-gray-700">
              <span className="text-gray-500 dark:text-gray-400">
                {t("notebookNotes.selectedCount", {
                  count: selectedIds.length,
                })}
              </span>
              <button
                type="button"
                onClick={() => void handleBatchDelete()}
                disabled={panelBusy}
                data-testid="notes-batch-delete"
                className="rounded bg-red-600 px-2 py-1 text-[11px] text-white hover:bg-red-700 disabled:opacity-50"
              >
                {t("notebookNotes.batchDelete")}
              </button>
            </div>
          )}
          <div className="flex-1 space-y-1 overflow-y-auto p-2">
            {loading && notes.length === 0 ? (
              <div className="px-2 py-3 text-xs text-gray-400">
                {t("notebookNotes.loading")}
              </div>
            ) : notes.length === 0 ? (
              <div className="px-2 py-3 text-xs text-gray-400">
                {t("notebookNotes.empty")}
              </div>
            ) : filteredNotes.length === 0 ? (
              <div className="px-2 py-3 text-xs text-gray-400">
                {t("notebookNotes.filterEmpty")}
              </div>
            ) : (
              filteredNotes.map((note) => (
                <div key={note.id} className="flex items-start gap-1">
                  <input
                    type="checkbox"
                    checked={selectedIds.includes(note.id)}
                    onChange={() => toggleSelected(note.id)}
                    aria-label={t("notebookNotes.selectNote")}
                    data-testid={`notebook-select-${note.id}`}
                    className="mt-2 h-3.5 w-3.5 shrink-0"
                  />
                  <button
                    onClick={() => void loadDetail(note.id)}
                    className={`min-w-0 flex-1 rounded-md px-2.5 py-2 text-left transition-colors ${
                      selectedId === note.id
                        ? "bg-blue-50 text-blue-900 dark:bg-blue-900/30 dark:text-blue-100"
                        : "hover:bg-gray-100 dark:hover:bg-gray-700"
                    }`}
                    data-testid={`notebook-note-${note.id}`}
                  >
                    <div className="flex items-center gap-2">
                      <span className="truncate text-xs font-medium text-gray-800 dark:text-gray-100">
                        {note.title}
                      </span>
                      {note.format === "markdown" ? (
                        <span className="shrink-0 rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] text-emerald-600 dark:bg-emerald-900/40 dark:text-emerald-300">
                          MD
                        </span>
                      ) : (
                        <span className="shrink-0 rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] text-indigo-600 dark:bg-indigo-900/40 dark:text-indigo-300">
                          {note.isNote
                            ? t("notebookNotes.noteBadge")
                            : t("notebookNotes.notebookBadge")}
                        </span>
                      )}
                      {!note.editable && (
                        <span className="shrink-0 text-[10px] text-amber-600 dark:text-amber-400">
                          {t("notebookNotes.readOnlyShort")}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 truncate text-[11px] text-gray-400 dark:text-gray-500">
                      {note.snippet ||
                        note.preview ||
                        t("notebookNotes.previewEmpty")}
                    </div>
                    {note.tags && note.tags.length > 0 && (
                      <div className="mt-1 flex flex-wrap gap-1">
                        {note.tags.slice(0, 4).map((tag) => (
                          <span
                            key={tag}
                            className="rounded bg-gray-100 px-1.5 py-0.5 text-[10px] text-gray-500 dark:bg-gray-700 dark:text-gray-300"
                          >
                            #{tag}
                          </span>
                        ))}
                      </div>
                    )}
                  </button>
                </div>
              ))
            )}
            {totalNotes !== null && (totalNotes > 0 || notes.length > 0) && (
              <div
                data-testid="notes-pagination-status"
                className="px-2 pt-2 text-center text-[11px] text-gray-400 dark:text-gray-500"
              >
                {t("notebookNotes.loadedCount", {
                  loaded: notes.length,
                  total: displayedTotal,
                })}
              </div>
            )}
            {hasMoreNotes && (
              <button
                type="button"
                data-testid="notes-load-more"
                onClick={() => void loadMoreNotes()}
                disabled={loadingMore}
                className="mt-1 w-full rounded-md border border-gray-200 px-2 py-1.5 text-xs text-gray-600 transition-colors hover:bg-gray-100 disabled:opacity-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700"
              >
                {loadingMore
                  ? t("notebookNotes.loadingMore")
                  : t("notebookNotes.loadMore")}
              </button>
            )}
          </div>
        </aside>

        <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800">
          <div className="flex flex-wrap items-center gap-2 border-b border-gray-200 px-4 py-2 dark:border-gray-700">
            <span className="text-xs font-medium text-gray-500 dark:text-gray-400">
              {t("notebookNotes.editorTitle")}
            </span>
            <span className="flex items-center gap-1 rounded-md bg-gray-100 p-0.5 dark:bg-gray-700">
              {(["edit", "preview", "split"] as EditorMode[]).map((m) => (
                <button
                  key={m}
                  onClick={() => setMode(m)}
                  className={`rounded px-2 py-1 text-[11px] transition-colors ${
                    mode === m
                      ? "bg-white text-blue-600 shadow-sm dark:bg-gray-800 dark:text-blue-300"
                      : "text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200"
                  }`}
                  data-testid={`notes-mode-${m}`}
                >
                  {m === "edit"
                    ? t("notebookNotes.modeEdit")
                    : m === "preview"
                      ? t("notebookNotes.modePreview")
                      : t("notebookNotes.modeSplit")}
                </button>
              ))}
            </span>
            {isDirty && (
              <span className="rounded bg-amber-50 px-1.5 py-0.5 text-[10px] text-amber-600 dark:bg-amber-900/30 dark:text-amber-300">
                {t("notebookNotes.dirty")}
              </span>
            )}
            <span className="ml-auto truncate text-[11px] text-gray-400 dark:text-gray-500">
              {activeNote?.path ?? t("notebookNotes.localNotebook")}
            </span>
          </div>

          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden p-4">
            {errorBanner}
            {conflictServerNote && (
              <div
                data-testid="notes-conflict-banner"
                className="flex flex-wrap items-center gap-2 rounded bg-amber-50 px-2 py-1.5 text-xs text-amber-700 dark:bg-amber-900/30 dark:text-amber-300"
              >
                <span className="flex-1">
                  {t("notebookNotes.conflictTitle")}
                </span>
                <button
                  type="button"
                  data-testid="notes-conflict-reload"
                  onClick={() => {
                    applyDetail(conflictServerNote);
                    clearNoteDraft(conflictServerNote.id);
                    setDraftRecovered(false);
                  }}
                  className="rounded border border-amber-300 px-2 py-1 hover:bg-amber-100 dark:border-amber-700 dark:hover:bg-amber-900/50"
                >
                  {t("notebookNotes.conflictReload")}
                </button>
                <button
                  type="button"
                  data-testid="notes-conflict-overwrite"
                  onClick={() => {
                    const serverRevision = conflictServerNote.revision;
                    setConflictServerNote(null);
                    void handleSave(serverRevision);
                  }}
                  className="rounded bg-amber-600 px-2 py-1 text-white hover:bg-amber-700"
                >
                  {t("notebookNotes.conflictOverwrite")}
                </button>
              </div>
            )}
            {draftRecovered && (
              <div
                data-testid="notes-draft-banner"
                className="flex flex-wrap items-center gap-2 rounded bg-blue-50 px-2 py-1.5 text-xs text-blue-700 dark:bg-blue-900/30 dark:text-blue-300"
              >
                <span className="flex-1">
                  {t("notebookNotes.draftRecovered")}
                </span>
                <button
                  type="button"
                  data-testid="notes-draft-discard"
                  onClick={() => {
                    setTitle(baselineTitle);
                    setContent(baselineContent);
                    setTagsText(baselineTagsText);
                    setDraftRecovered(false);
                    clearNoteDraft(selectedId);
                  }}
                  className="rounded border border-blue-300 px-2 py-1 hover:bg-blue-100 dark:border-blue-700 dark:hover:bg-blue-900/50"
                >
                  {t("notebookNotes.draftDiscard")}
                </button>
              </div>
            )}
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              disabled={!editable || saving || activeIsMarkdown}
              title={
                activeIsMarkdown
                  ? t("notebookNotes.markdownTitleFixed")
                  : undefined
              }
              placeholder={t("notebookNotes.titlePlaceholder")}
              className="rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-900 outline-none focus:border-blue-400 disabled:cursor-not-allowed disabled:opacity-60 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100"
            />
            <input
              value={tagsText}
              onChange={(e) => setTagsText(e.target.value)}
              disabled={!editable || saving}
              placeholder={t("notebookNotes.tagsPlaceholder")}
              data-testid="notes-tags-input"
              className="rounded-md border border-gray-200 bg-white px-3 py-1.5 text-xs text-gray-700 outline-none focus:border-blue-400 disabled:cursor-not-allowed disabled:opacity-60 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200"
            />
            {showEditor && (
              <div className="flex flex-wrap items-center gap-1 rounded-md border border-gray-200 bg-gray-50 p-1 dark:border-gray-600 dark:bg-gray-900">
                {toolbarItems.map((item) => (
                  <button
                    key={item.action}
                    type="button"
                    title={item.label}
                    aria-label={item.label}
                    disabled={!editable || saving}
                    onClick={() => applyFormat(item.action)}
                    className="rounded px-2 py-1 text-[11px] text-gray-600 transition-colors hover:bg-white hover:text-gray-900 disabled:opacity-40 dark:text-gray-300 dark:hover:bg-gray-700 dark:hover:text-gray-100"
                  >
                    {item.text}
                  </button>
                ))}
              </div>
            )}
            <div
              className={`flex min-h-0 flex-1 gap-3 overflow-hidden ${
                mode === "split" ? "flex-col lg:flex-row" : "flex-col"
              }`}
            >
              {showEditor && editorPanel}
              {showPreview && previewPanel}
            </div>
            {!editable && (
              <p className="text-[11px] text-amber-600 dark:text-amber-400">
                {t("notebookNotes.readOnly")}
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-gray-200 px-4 py-3 dark:border-gray-700">
            <div className="flex items-center gap-2 text-[11px] text-gray-400 dark:text-gray-500">
              <span>{t("notebookNotes.chars", { count: content.length })}</span>
              <span>·</span>
              <span>
                {t("notebookNotes.lines", {
                  count: content ? content.split("\n").length : 0,
                })}
              </span>
              <span>·</span>
              <span>{t("notebookNotes.saveShortcut")}</span>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <button
                onClick={handleExportMarkdown}
                disabled={!content.trim()}
                data-testid="notes-export-md"
                className="rounded-lg px-3 py-1.5 text-sm text-gray-600 transition-colors hover:bg-gray-100 disabled:opacity-50 dark:text-gray-300 dark:hover:bg-gray-700"
              >
                {t("notebookNotes.exportMd")}
              </button>
              {selectedId &&
                !editingNew &&
                activeNote?.format === "markdown" && (
                  <>
                    <button
                      onClick={() => void handleMove()}
                      disabled={saving}
                      data-testid="notes-move"
                      className="rounded-lg px-3 py-1.5 text-sm text-gray-600 transition-colors hover:bg-gray-100 disabled:opacity-50 dark:text-gray-300 dark:hover:bg-gray-700"
                    >
                      {t("notebookNotes.move")}
                    </button>
                    <button
                      onClick={() => void handleRename()}
                      disabled={saving}
                      data-testid="notes-rename"
                      className="rounded-lg px-3 py-1.5 text-sm text-gray-600 transition-colors hover:bg-gray-100 disabled:opacity-50 dark:text-gray-300 dark:hover:bg-gray-700"
                    >
                      {t("notebookNotes.rename")}
                    </button>
                  </>
                )}
              {selectedId &&
                !editingNew &&
                activeNote &&
                (activeNote.isNote || activeNote.format === "markdown") && (
                  <button
                    onClick={() => void handleDelete()}
                    disabled={saving}
                    className="rounded-lg px-3 py-1.5 text-sm text-red-500 transition-colors hover:bg-red-50 disabled:opacity-50 dark:hover:bg-red-900/20"
                  >
                    {t("notebookNotes.delete")}
                  </button>
                )}
              <button
                onClick={() => void handleSave()}
                disabled={!canSave}
                data-testid="notebook-notes-save"
                className="rounded-lg bg-blue-600 px-4 py-1.5 text-sm text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
              >
                {saving ? t("notebookNotes.saving") : t("notebookNotes.save")}
              </button>
            </div>
          </div>
        </section>
      </div>

      {mdDialogOpen && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-4"
          onClick={() => setMdDialogOpen(false)}
          data-testid="notes-open-md-dialog"
        >
          <div
            className="w-full max-w-lg rounded-xl border border-gray-200 bg-white p-5 shadow-2xl dark:border-gray-700 dark:bg-gray-800"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
              {t("notebookNotes.openMdTitle")}
            </h2>
            <p className="mt-1 text-xs text-gray-400 dark:text-gray-500">
              {t("notebookNotes.openMdHint")}
            </p>
            {mdError && (
              <div className="mt-3 rounded bg-red-50 px-2 py-1.5 text-xs text-red-600 dark:bg-red-900/30 dark:text-red-300">
                {mdError}
              </div>
            )}
            <input
              autoFocus
              value={mdPath}
              onChange={(e) => setMdPath(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void openMarkdownPath(mdPath);
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setMdDialogOpen(false);
                }
              }}
              placeholder={t("notebookNotes.mdPathPlaceholder")}
              data-testid="notes-open-md-path"
              className="mt-3 w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-900 outline-none focus:border-blue-400 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-100"
            />
            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                onClick={() => setMdDialogOpen(false)}
                className="rounded-lg px-3 py-1.5 text-sm text-gray-600 transition-colors hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700"
              >
                {t("notebookNotes.close")}
              </button>
              <button
                onClick={() => void openMarkdownPath(mdPath)}
                disabled={openingMd || mdPath.trim().length === 0}
                data-testid="notes-open-md-confirm"
                className="rounded-lg bg-blue-600 px-3 py-1.5 text-sm text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
              >
                {openingMd
                  ? t("notebookNotes.mdOpening")
                  : t("notebookNotes.openMd")}
              </button>
            </div>
          </div>
        </div>
      )}

      {historySnapshots !== null && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-4"
          onClick={() => setHistorySnapshots(null)}
          data-testid="notes-history-dialog"
        >
          <div
            className="flex max-h-[70vh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-gray-200 bg-white shadow-2xl dark:border-gray-700 dark:bg-gray-800"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="border-b border-gray-200 px-4 py-3 dark:border-gray-700">
              <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                {t("notebookNotes.historyTitle")}
              </h2>
            </div>
            {errorBanner && <div className="px-4 pt-3">{errorBanner}</div>}
            <div className="flex-1 overflow-y-auto p-2">
              {historySnapshots.length === 0 ? (
                <div className="px-2 py-3 text-xs text-gray-400">
                  {t("notebookNotes.historyEmpty")}
                </div>
              ) : (
                historySnapshots.map((snap) => (
                  <div
                    key={snap.snapshotId}
                    className="flex items-center justify-between gap-2 rounded-md border-b border-gray-100 px-2 py-2 last:border-b-0 dark:border-gray-700"
                  >
                    <div className="min-w-0">
                      <div className="truncate text-xs font-medium text-gray-800 dark:text-gray-100">
                        {snap.title}
                      </div>
                      <div className="text-[11px] text-gray-400 dark:text-gray-500">
                        {new Date(snap.savedAt).toLocaleString()} ·{" "}
                        {t("notebookNotes.historySize", { size: snap.size })}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={panelBusy}
                      data-testid={`notes-history-restore-${snap.snapshotId}`}
                      onClick={() =>
                        void handleRestoreSnapshot(snap.snapshotId)
                      }
                      className="shrink-0 rounded-md bg-blue-600 px-2.5 py-1 text-xs text-white hover:bg-blue-700 disabled:opacity-50"
                    >
                      {t("notebookNotes.historyRestore")}
                    </button>
                  </div>
                ))
              )}
            </div>
            <div className="flex justify-end border-t border-gray-200 px-4 py-3 dark:border-gray-700">
              <button
                onClick={() => setHistorySnapshots(null)}
                className="rounded-lg px-3 py-1.5 text-sm text-gray-600 transition-colors hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700"
              >
                {t("notebookNotes.close")}
              </button>
            </div>
          </div>
        </div>
      )}

      {trashItems !== null && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-4"
          onClick={() => setTrashItems(null)}
          data-testid="notes-trash-dialog"
        >
          <div
            className="flex max-h-[70vh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-gray-200 bg-white shadow-2xl dark:border-gray-700 dark:bg-gray-800"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="border-b border-gray-200 px-4 py-3 dark:border-gray-700">
              <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                {t("notebookNotes.trashTitle")}
              </h2>
            </div>
            {errorBanner && <div className="px-4 pt-3">{errorBanner}</div>}
            <div className="flex-1 overflow-y-auto p-2">
              {trashItems.length === 0 ? (
                <div className="px-2 py-3 text-xs text-gray-400">
                  {t("notebookNotes.trashEmpty")}
                </div>
              ) : (
                trashItems.map((item) => (
                  <div
                    key={item.trashId}
                    className="flex items-center justify-between gap-2 rounded-md border-b border-gray-100 px-2 py-2 last:border-b-0 dark:border-gray-700"
                  >
                    <div className="min-w-0">
                      <div className="truncate text-xs font-medium text-gray-800 dark:text-gray-100">
                        {item.title}
                      </div>
                      <div className="text-[11px] text-gray-400 dark:text-gray-500">
                        {new Date(item.deletedAt).toLocaleString()} ·{" "}
                        {item.format === "markdown"
                          ? "MD"
                          : t("notebookNotes.notebookBadge")}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        disabled={panelBusy}
                        data-testid={`notes-trash-restore-${item.trashId}`}
                        onClick={() => void handleRestoreTrash(item.trashId)}
                        className="rounded-md bg-blue-600 px-2.5 py-1 text-xs text-white hover:bg-blue-700 disabled:opacity-50"
                      >
                        {t("notebookNotes.trashRestore")}
                      </button>
                      <button
                        type="button"
                        disabled={panelBusy}
                        data-testid={`notes-trash-purge-${item.trashId}`}
                        onClick={() => void handlePurgeTrashItem(item.trashId)}
                        className="rounded-md px-2.5 py-1 text-xs text-red-600 hover:bg-red-50 disabled:opacity-50 dark:text-red-400 dark:hover:bg-red-900/20"
                      >
                        {t("notebookNotes.trashDelete")}
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
            <div className="flex items-center justify-end gap-2 border-t border-gray-200 px-4 py-3 dark:border-gray-700">
              {trashItems.length > 0 && (
                <button
                  onClick={() => void handleClearTrash()}
                  disabled={panelBusy}
                  data-testid="notes-trash-clear"
                  className="rounded-lg px-3 py-1.5 text-sm text-red-600 transition-colors hover:bg-red-50 disabled:opacity-50 dark:text-red-400 dark:hover:bg-red-900/20"
                >
                  {t("notebookNotes.clearTrash")}
                </button>
              )}
              <button
                onClick={() => setTrashItems(null)}
                className="rounded-lg px-3 py-1.5 text-sm text-gray-600 transition-colors hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700"
              >
                {t("notebookNotes.close")}
              </button>
            </div>
          </div>
        </div>
      )}

      {settingsOpen && captureSettings && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-4"
          onClick={() => {
            if (!settingsBusy) setSettingsOpen(false);
          }}
          data-testid="notes-settings-dialog"
        >
          <div
            className="w-full max-w-md overflow-hidden rounded-xl border border-gray-200 bg-white shadow-2xl dark:border-gray-700 dark:bg-gray-800"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="border-b border-gray-200 px-4 py-3 dark:border-gray-700">
              <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                {t("notebookNotes.autoCaptureTitle")}
              </h2>
            </div>
            {errorBanner && <div className="px-4 pt-3">{errorBanner}</div>}
            <div className="space-y-3 p-4 text-sm text-gray-700 dark:text-gray-200">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={captureSettings.enabled}
                  onChange={(e) =>
                    setCaptureSettings({
                      ...captureSettings,
                      enabled: e.target.checked,
                    })
                  }
                  data-testid="notes-settings-enabled"
                />
                {t("notebookNotes.autoCaptureEnabled")}
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={captureSettings.useLlm}
                  onChange={(e) =>
                    setCaptureSettings({
                      ...captureSettings,
                      useLlm: e.target.checked,
                    })
                  }
                  data-testid="notes-settings-usellm"
                />
                {t("notebookNotes.autoCaptureUseLlm")}
              </label>
              <label className="flex items-center gap-2">
                <span>{t("notebookNotes.autoCaptureMaxNotes")}</span>
                <input
                  type="number"
                  min={1}
                  max={1000}
                  value={captureSettings.maxNotes}
                  onChange={(e) =>
                    setCaptureSettings({
                      ...captureSettings,
                      maxNotes: Math.max(
                        1,
                        Math.min(1000, Math.floor(Number(e.target.value) || 1)),
                      ),
                    })
                  }
                  data-testid="notes-settings-maxnotes"
                  className="w-24 rounded-md border border-gray-200 bg-white px-2 py-1 text-xs text-gray-700 outline-none focus:border-blue-400 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-200"
                />
              </label>
            </div>
            <div className="flex justify-end gap-2 border-t border-gray-200 px-4 py-3 dark:border-gray-700">
              <button
                onClick={() => {
                  if (!settingsBusy) setSettingsOpen(false);
                }}
                disabled={settingsBusy}
                className="rounded-lg px-3 py-1.5 text-sm text-gray-600 transition-colors hover:bg-gray-100 disabled:opacity-50 dark:text-gray-300 dark:hover:bg-gray-700"
              >
                {t("notebookNotes.close")}
              </button>
              <button
                onClick={() => void saveSettings()}
                disabled={settingsBusy}
                data-testid="notes-settings-save"
                className="rounded-lg bg-blue-600 px-3 py-1.5 text-sm text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
              >
                {t("notebookNotes.save")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
