/**
 * 办公模块 Zustand Store（v6）
 * 管理跨三栏共享的办公数据、预览状态、AI对话、面板状态
 */

import { create } from "zustand";
import {
  loadPersistedEditSessions,
  savePersistedEditSessions,
} from "../services/officeEditSessionPersistence";
import {
  broadcastOfficeEditSessionSync,
  subscribeOfficeEditSessionSync,
} from "../services/officeEditSessionSync";
import type {
  DocItem,
  MergedCalendarResponse,
  EventSource,
  EventStatus,
  OfficeEditSession,
} from "../types/office";
import { officeApi } from "../services/officeApi";
import { officeEditSessionApi } from "../services/officeEditSession";
import {
  OFFICE_CONTEXT_MAX_REFS,
  type OfficeContextRef,
  type OfficeEditCard,
  type OfficeFocusTarget,
  type OfficePendingFocus,
  type OfficeViewAnchor,
} from "../types/office";

/** 预览缩放范围（百分比；上限 400% 对齐 dsh） */
export const PREVIEW_ZOOM_MIN = 25;
export const PREVIEW_ZOOM_MAX = 400;

/** 预览缓存条目 */
interface CacheEntry {
  html: string;
  timestamp: number;
  /** 生成缓存时文件的 mtime（文件被覆盖/替换后 mtime 变化 ⇒ 判定缓存过期） */
  mtime?: number;
  /** 非 HTML 渲染器的结构化缓存载荷（JSON 字符串，如 xlsx 工作表模型） */
  data?: string;
}

/** 文件信息（扩展自 DocItem，增加 id 等） */
export interface FileInfo extends DocItem {
  /** 唯一标识 = 文件名 */
  id: string;
}

/** 聊天消息 */
export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  timestamp: number;
  /** 用户消息附带的文件上下文引用（仅前端展示与持久化，旧消息可缺省） */
  contextRefs?: OfficeContextRef[];
  /** 本轮生成覆盖/更新的引用文件名（助手消息下展示「已更新」入口） */
  updatedFiles?: string[];
  /** 本轮 office:edit 结构化改动卡片（阶段 2：可展开差异、点击定位） */
  editCards?: OfficeEditCard[];
}

export interface OfficeState {
  // --- 文件列表 ---
  fileList: FileInfo[];
  selectedFile: FileInfo | null;
  searchQuery: string;
  filterType:
    | "all"
    | "docx"
    | "xlsx"
    | "pptx"
    | "text"
    | "code"
    | "image"
    | "pdf"
    | "other";

  // --- 预览状态 ---
  previewState: "idle" | "loading" | "success" | "error";
  previewError: string | null;
  /** 当前预览文件的位置锚点（由渲染器只读上报，用于 AI 文件上下文） */
  previewAnchor: OfficeViewAnchor | null;
  /** 点击回答定位 chip 后写入，由匹配文件渲染器消费一次 */
  pendingFocusAnchor: OfficePendingFocus | null;
  previewCache: Record<string, CacheEntry>;
  /** 共享编辑草稿会话（按原文件 id/name 索引；有 active 会话时预览草稿） */
  editSessions: Record<string, OfficeEditSession>;
  previewZoom: number;
  generationStatus: {
    active: boolean;
    fileName?: string;
    progress?: string;
  };

  // --- AI 请求队列 ---
  pendingMessage: string | null;

  // --- 未保存更改 ---
  chatDirty: boolean;

  // --- 面板状态 ---
  userCollapsed: boolean;
  responsiveMode: "normal" | "drawer" | "hidden";
  theme: "light" | "dark" | "auto";

  // --- 聊天消息 ---
  chatMessages: ChatMessage[];
  /** 输入区待发送的显式文件引用（选区/本页/多文件） */
  composerRefs: OfficeContextRef[];

  // --- 邮件/日历 ---
  docStatus: string | null;
  docTemplates: string[];
  mailConfigured: boolean;
  mailList: import("../types/office").MailItem[];
  mailSentList: import("../types/office").MailItem[];
  calendarEvents: import("../types/office").CalendarEventItem[];

  // --- 日历三源聚合 ---
  mergedCalendar: MergedCalendarResponse | null;
  mergedErrors: Array<{ source: EventSource; code: string; message: string }>;
  /** 筛选状态：哪些事件来源可见 */
  visibleSources: Record<EventSource, boolean>;
  calendarLoading: boolean;

  /** 状态筛选 */
  statusFilter: EventStatus | "all";

  // --- Actions ---
  selectFile: (file: FileInfo | null) => void;
  setSearchQuery: (q: string) => void;
  setFilterType: (type: string) => void;
  setPreviewState: (state: OfficeState["previewState"], error?: string) => void;
  setPreviewAnchor: (anchor: OfficeViewAnchor | null) => void;
  /** 选中目标文件（必要时）并写入一次性定位目标；文件不在列表返回 false */
  requestPreviewFocus: (
    fileId: string,
    target?: OfficeFocusTarget,
  ) => boolean;
  clearPendingFocusAnchor: () => void;
  setPreviewZoom: (zoom: number) => void;
  setGenerationStatus: (status: OfficeState["generationStatus"]) => void;
  setPendingMessage: (msg: string | null) => void;
  setChatDirty: (dirty: boolean) => void;
  toggleRightPanel: () => void;
  setResponsiveMode: (mode: "normal" | "drawer" | "hidden") => void;
  setTheme: (t: "light" | "dark" | "auto") => void;
  refreshFileList: () => Promise<void>;
  /** 上传文件并刷新列表、自动选中该文件进入预览 */
  uploadAndSelectFile: (file: File) => Promise<void>;

  /** 将渲染结果加入预览缓存（含 LRU 淘汰，上限 20 条）；data 为可选结构化载荷 */
  addToCache: (fileId: string, html: string, mtime?: number, data?: string) => void;
  /** 清除指定文件的预览缓存（手动刷新预览时强制重新解析） */
  invalidatePreviewCache: (fileId: string) => void;
  /** 保存/更新草稿会话状态（按原文件名索引） */
  setEditSession: (session: OfficeEditSession) => void;
  clearEditSession: (fileId: string) => void;
  /** 懒创建/复用活动草稿会话；失败返回 null（不伪造） */
  ensureEditSession: (file: {
    id?: string;
    name: string;
    path?: string;
  }) => Promise<OfficeEditSession | null>;
  /** 从服务端重新读取现有草稿会话（AI 工具/人工工具栏编辑后刷新预览） */
  refreshEditSession: (fileId: string) => Promise<OfficeEditSession | null>;
  applyDraftOperation: (
    fileId: string,
    operation: Record<string, unknown>,
  ) => Promise<{
    ok: boolean;
    error?: string;
    code?: string;
    reference?: string;
  }>;
  undoEditSession: (fileId: string) => Promise<{ ok: boolean; error?: string }>;
  redoEditSession: (fileId: string) => Promise<{ ok: boolean; error?: string }>;
  commitEditSession: (
    fileId: string,
    options?: import("../types/office").OfficeEditCommitOptions,
  ) => Promise<{ ok: boolean; error?: string; filePath?: string }>;
  rebaseEditSession: (
    fileId: string,
  ) => Promise<{ ok: boolean; error?: string }>;
  discardEditSession: (
    fileId: string,
  ) => Promise<{ ok: boolean; error?: string }>;

  // --- 聊天操作 ---
  addChatMessage: (msg: ChatMessage) => void;
  clearChatMessages: () => void;
  restoreChatMessages: (msgs: ChatMessage[]) => void;
  /** 添加显式上下文引用（同文件替换；达到上限返回 false） */
  addComposerContextRef: (ref: OfficeContextRef) => boolean;
  removeComposerContextRef: (id: string) => void;
  clearComposerRefs: () => void;
  /** 标记助手消息本轮已更新/覆盖的文件（去重） */
  markChatMessageUpdated: (id: string, fileName: string) => void;

  // --- 邮件/日历（保留兼容） ---
  /** 不传 templates/docs（如仅更新连接状态）时保留现有模板与文件列表 */
  setDocStatus: (
    s: string | null,
    templates?: string[],
    docs?: DocItem[],
  ) => void;
  setMailConfigured: (v: boolean) => void;
  setMailList: (m: import("../types/office").MailItem[]) => void;
  setMailSentList: (m: import("../types/office").MailItem[]) => void;
  setCalendarEvents: (e: import("../types/office").CalendarEventItem[]) => void;

  // --- 日历三源 Actions ---
  setMergedCalendar: (data: MergedCalendarResponse | null) => void;
  setCalendarLoading: (loading: boolean) => void;
  toggleVisibleSource: (source: EventSource) => void;
  setStatusFilter: (filter: EventStatus | "all") => void;
}

/** LRU 缓存条目上限 */
const OFFICE_STORE_CACHE_MAX = 20;

/**
 * 文件列表替换后同步当前选中文件：
 * - 仍在列表中：更新为最新对象（刷新 path/mtime）
 * - 已被删除/重命名（id 即文件名）：清空选中并复位预览态，避免预览指向不存在的旧路径
 */
function reconcileSelectedFile(
  fileList: FileInfo[],
  selectedFile: FileInfo | null,
): Partial<
  Pick<
    OfficeState,
    | "selectedFile"
    | "previewState"
    | "previewError"
    | "previewAnchor"
    | "pendingFocusAnchor"
  >
> {
  if (!selectedFile) return {};
  const fresh = fileList.find((f) => f.id === selectedFile.id);
  if (fresh) return { selectedFile: fresh };
  return {
    selectedFile: null,
    previewState: "idle",
    previewError: null,
    previewAnchor: null,
    pendingFocusAnchor: null,
  };
}

/** 清理已不存在于文件列表中的预览缓存（删除/重命名后的旧 key） */
function prunePreviewCache(
  cache: Record<string, CacheEntry>,
  fileList: FileInfo[],
): Record<string, CacheEntry> {
  const aliveIds = new Set(fileList.map((f) => f.id));
  const next: Record<string, CacheEntry> = {};
  for (const [id, entry] of Object.entries(cache)) {
    if (aliveIds.has(id)) next[id] = entry;
  }
  return next;
}

export const useOfficeStore = create<OfficeState>((set, get) => ({
  fileList: [],
  selectedFile: null,
  searchQuery: "",
  filterType: "all",

  previewState: "idle",
  previewError: null,
  previewAnchor: null,
  pendingFocusAnchor: null,
  previewCache: {},
  editSessions: loadPersistedEditSessions(),
  previewZoom: 100,
  generationStatus: { active: false },

  pendingMessage: null,
  chatDirty: false,

  userCollapsed: false,
  responsiveMode: "normal",
  theme: "auto",

  chatMessages: [],
  composerRefs: [],

  docStatus: null,
  docTemplates: [],
  mailConfigured: false,
  mailList: [],
  mailSentList: [],
  calendarEvents: [],

  // --- 日历三源聚合 ---
  mergedCalendar: null,
  mergedErrors: [],
  visibleSources: { manual: true, cron: true, ai: true },
  calendarLoading: false,
  statusFilter: "all",

  selectFile: (file) =>
    set({
      selectedFile: file,
      previewAnchor: null,
      pendingFocusAnchor: null,
    }),

  setSearchQuery: (q) => set({ searchQuery: q }),

  setFilterType: (type) =>
    set({ filterType: type as OfficeState["filterType"] }),

  setPreviewState: (state, error) =>
    set({ previewState: state, previewError: error ?? null }),

  setPreviewAnchor: (anchor) => set({ previewAnchor: anchor }),

  requestPreviewFocus: (fileId, target) => {
    const state = get();
    const file = state.fileList.find((item) => item.id === fileId);
    if (!file) return false;
    if (state.selectedFile?.id !== file.id) {
      set({
        selectedFile: file,
        previewAnchor: null,
        previewState: "loading",
        previewError: null,
      });
    }
    if (target) {
      set({ pendingFocusAnchor: { fileId, target } });
    }
    return true;
  },

  clearPendingFocusAnchor: () => set({ pendingFocusAnchor: null }),

  setPreviewZoom: (zoom) =>
    set({
      previewZoom: Math.max(
        PREVIEW_ZOOM_MIN,
        Math.min(PREVIEW_ZOOM_MAX, zoom),
      ),
    }),

  setGenerationStatus: (status) => set({ generationStatus: status }),

  setPendingMessage: (msg) => set({ pendingMessage: msg }),

  setChatDirty: (dirty) => set({ chatDirty: dirty }),

  toggleRightPanel: () => set((s) => ({ userCollapsed: !s.userCollapsed })),

  setResponsiveMode: (mode) => set({ responsiveMode: mode }),

  setTheme: (t) => set({ theme: t }),

  /**
   * 刷新文件列表（从后端 /v1/doc/status 获取）
   */
  refreshFileList: async () => {
    try {
      const files = await officeApi.listFiles();
      const fileInfos: FileInfo[] = files.map((f: DocItem) => ({
        ...f,
        id: f.name,
      }));
      set((state) => ({
        fileList: fileInfos,
        previewCache: prunePreviewCache(state.previewCache, fileInfos),
        ...reconcileSelectedFile(fileInfos, state.selectedFile),
      }));
    } catch {
      // 静默失败，保持旧列表
    }
  },

  /**
   * 上传文件并自动选中新文件预览
   */
  uploadAndSelectFile: async (file) => {
    const uploadRes = (await officeApi.uploadDoc(file)) as unknown as {
      ok?: boolean;
      error?: { message?: string };
    };
    // httpClient 失败以 { ok:false } 返回不抛异常，需显式转为异常供调用方提示
    if (uploadRes?.ok === false) {
      throw new Error(uploadRes.error?.message ?? "upload failed");
    }
    // 同名覆盖上传：先清掉该文件的旧渲染缓存（即使 mtime 未变也不复用旧内容）
    set((state) => {
      if (!(file.name in state.previewCache)) return {};
      const previewCache = { ...state.previewCache };
      delete previewCache[file.name];
      return { previewCache };
    });
    await get().refreshFileList();
    const uploaded = get().fileList.find((f) => f.name === file.name);
    if (uploaded) {
      set({
        selectedFile: uploaded,
        previewState: "loading",
        previewError: null,
        previewAnchor: null,
        pendingFocusAnchor: null,
      });
    }
  },

  /**
   * 将渲染结果加入缓存，含 LRU 淘汰策略。
   * 上限 20 条，超出时淘汰最旧的条目。
   */
  addToCache: (fileId, html, mtime, data) => {
    const cache = { ...get().previewCache };
    const entries = Object.entries(cache);

    // 若已达上限，按 timestamp 排序并淘汰最旧的
    if (entries.length >= OFFICE_STORE_CACHE_MAX) {
      entries.sort((a, b) => a[1].timestamp - b[1].timestamp);
      const toRemove = entries.slice(0, entries.length - OFFICE_STORE_CACHE_MAX + 1);
      for (const [key] of toRemove) {
        delete cache[key];
      }
    }

    cache[fileId] = {
      html,
      timestamp: Date.now(),
      mtime,
      ...(data !== undefined ? { data } : {}),
    };
    set({ previewCache: cache });
  },

  invalidatePreviewCache: (fileId) => {
    set((state) => {
      if (!(fileId in state.previewCache)) return {};
      const previewCache = { ...state.previewCache };
      delete previewCache[fileId];
      return { previewCache };
    });
  },

  setEditSession: (session) => {
    set((state) => ({
      editSessions: {
        ...state.editSessions,
        [session.fileName]: session,
      },
    }));
    savePersistedEditSessions(get().editSessions);
    broadcastOfficeEditSessionSync({
      type: "upsert",
      fileId: session.fileName,
      session,
    });
  },

  clearEditSession: (fileId) => {
    const removed = get().editSessions[fileId];
    set((state) => {
      if (!(fileId in state.editSessions)) return {};
      const editSessions = { ...state.editSessions };
      delete editSessions[fileId];
      return { editSessions };
    });
    savePersistedEditSessions(get().editSessions);
    if (removed) {
      broadcastOfficeEditSessionSync({
        type: "remove",
        fileId,
        sessionId: removed.id,
      });
    }
  },

  ensureEditSession: async (file) => {
    const key = file.id ?? file.name;
    const existing = get().editSessions[key];
    if (existing) return existing.status === "active" ? existing : null;
    try {
      const res = await officeEditSessionApi.create(file.path ?? file.name);
      if (!res.ok) return null;
      set((state) => ({
        editSessions: {
          ...state.editSessions,
          [res.session.fileName]: res.session,
        },
      }));
      savePersistedEditSessions(get().editSessions);
      broadcastOfficeEditSessionSync({
        type: "upsert",
        fileId: res.session.fileName,
        session: res.session,
      });
      get().invalidatePreviewCache(key);
      return res.session;
    } catch {
      // @ignore-catch — 会话创建失败不阻塞消息发送；无会话时保留工具既有行为
      return null;
    }
  },

  refreshEditSession: async (fileId) => {
    const current = get().editSessions[fileId];
    if (!current) return null;
    try {
      const res = await officeEditSessionApi.get(current.id);
      if (!res.ok) {
        if (res.code === "SESSION_NOT_FOUND") {
          get().clearEditSession(fileId);
          get().invalidatePreviewCache(fileId);
        }
        return null;
      }
      const changed =
        res.session.revision !== current.revision ||
        res.session.status !== current.status;
      set((state) => ({
        editSessions: {
          ...state.editSessions,
          [res.session.fileName]: res.session,
        },
      }));
      savePersistedEditSessions(get().editSessions);
      broadcastOfficeEditSessionSync({
        type: "upsert",
        fileId: res.session.fileName,
        session: res.session,
      });
      if (changed) get().invalidatePreviewCache(fileId);
      return res.session;
    } catch {
      // @ignore-catch — 网络/服务不可用时不伪造会话状态
      return null;
    }
  },

  applyDraftOperation: async (fileId, operation) => {
    const current = get().editSessions[fileId];
    if (!current) {
      return { ok: false, error: "没有活动草稿会话" };
    }
    const res = await officeEditSessionApi.applyOperation(current.id, {
      origin: "user",
      operation,
      expectedRevision: current.revision,
    });
    if (!res.ok) {
      if (
        res.code === "REVISION_CONFLICT" ||
        res.code === "FILE_CHANGED" ||
        res.code === "SESSION_NOT_FOUND"
      ) {
        await get().refreshEditSession(fileId);
      }
      return {
        ok: false,
        error: res.error ?? "草稿操作失败",
        ...(res.code ? { code: res.code } : {}),
      };
    }
    const refreshed = await get().refreshEditSession(fileId);
    if (refreshed) {
      get().invalidatePreviewCache(fileId);
      get().setPreviewState("loading");
    }
    return {
      ok: true,
      ...(res.result.reference ? { reference: res.result.reference } : {}),
    };
  },

  undoEditSession: async (fileId) => {
    const current = get().editSessions[fileId];
    if (!current) return { ok: false, error: "没有可撤销的编辑草稿" };
    const res = await officeEditSessionApi.undo(
      current.id,
      current.revision,
    );
    if (!res.ok) return { ok: false, error: res.error };
    const updated: OfficeEditSession = {
      ...current,
      revision: res.result.revision,
      operations: current.operations.filter(
        (item) => item.revision <= res.result.revision,
      ),
      updatedAt: Date.now(),
    };
    set((state) => ({
      editSessions: {
        ...state.editSessions,
        [fileId]: updated,
      },
    }));
    savePersistedEditSessions(get().editSessions);
    broadcastOfficeEditSessionSync({
      type: "upsert",
      fileId,
      session: updated,
    });
    get().invalidatePreviewCache(fileId);
    return { ok: true };
  },

  redoEditSession: async (fileId) => {
    const current = get().editSessions[fileId];
    if (!current) return { ok: false, error: "没有可重做的编辑草稿" };
    const res = await officeEditSessionApi.redo(current.id, current.revision);
    if (!res.ok) return { ok: false, error: res.error };
    const refreshed = await officeEditSessionApi.get(current.id);
    const redoSession: OfficeEditSession = refreshed.ok
      ? refreshed.session
      : { ...current, revision: res.result.revision };
    set((state) => ({
      editSessions: {
        ...state.editSessions,
        [redoSession.fileName]: redoSession,
      },
    }));
    savePersistedEditSessions(get().editSessions);
    broadcastOfficeEditSessionSync({
      type: "upsert",
      fileId: redoSession.fileName,
      session: redoSession,
    });
    get().invalidatePreviewCache(fileId);
    return { ok: true };
  },

  commitEditSession: async (fileId, options) => {
    const current = get().editSessions[fileId];
    if (!current) return { ok: false, error: "没有可发布的编辑草稿" };
    const res = await officeEditSessionApi.commit(
      current.id,
      current.revision,
      options,
    );
    if (!res.ok) {
      if (res.code === "FILE_CHANGED" && options?.mode !== "copy") {
        const conflictSession: OfficeEditSession = {
          ...current,
          status: "conflict",
        };
        set((state) => ({
          editSessions: {
            ...state.editSessions,
            [fileId]: conflictSession,
          },
        }));
        savePersistedEditSessions(get().editSessions);
        broadcastOfficeEditSessionSync({
          type: "upsert",
          fileId,
          session: conflictSession,
        });
      }
      return { ok: false, error: res.error };
    }
    get().clearEditSession(fileId);
    get().invalidatePreviewCache(fileId);
    return {
      ok: true,
      ...(res.commit.filePath ? { filePath: res.commit.filePath } : {}),
    };
  },

  rebaseEditSession: async (fileId) => {
    const current = get().editSessions[fileId];
    if (!current) return { ok: false, error: "没有可重建的编辑草稿" };
    const res = await officeEditSessionApi.rebase(current.id);
    if (!res.ok) {
      if (res.code === "SESSION_NOT_FOUND") {
        get().clearEditSession(fileId);
        get().invalidatePreviewCache(fileId);
      }
      return { ok: false, error: res.error };
    }
    const next = res.session;
    set((state) => {
      const editSessions: Record<string, OfficeEditSession> = {};
      for (const [key, value] of Object.entries(state.editSessions)) {
        if (key === fileId || value.id === current.id) continue;
        editSessions[key] = value;
      }
      editSessions[next.fileName] = next;
      return { editSessions };
    });
    savePersistedEditSessions(get().editSessions);
    broadcastOfficeEditSessionSync({
      type: "remove",
      fileId,
      sessionId: current.id,
    });
    broadcastOfficeEditSessionSync({
      type: "upsert",
      fileId: next.fileName,
      session: next,
    });
    get().invalidatePreviewCache(fileId);
    get().setPreviewState("loading");
    return { ok: true };
  },

  discardEditSession: async (fileId) => {
    const current = get().editSessions[fileId];
    if (!current) return { ok: false, error: "没有可放弃的编辑草稿" };
    const res = await officeEditSessionApi.discard(current.id);
    if (!res.ok) return { ok: false, error: res.error };
    get().clearEditSession(fileId);
    get().invalidatePreviewCache(fileId);
    return { ok: true };
  },

  addChatMessage: (msg) =>
    set((s) => ({ chatMessages: [...s.chatMessages, msg] })),

  clearChatMessages: () => set({ chatMessages: [] }),

  restoreChatMessages: (msgs) => set({ chatMessages: msgs }),

  addComposerContextRef: (ref) => {
    const current = get().composerRefs;
    const existingIndex = current.findIndex(
      (item) => item.file.id === ref.file.id,
    );
    if (existingIndex >= 0) {
      const next = [...current];
      next[existingIndex] = ref;
      set({ composerRefs: next });
      return true;
    }
    if (current.length >= OFFICE_CONTEXT_MAX_REFS) return false;
    set({ composerRefs: [...current, ref] });
    return true;
  },

  removeComposerContextRef: (id) =>
    set((state) => ({
      composerRefs: state.composerRefs.filter((item) => item.id !== id),
    })),

  clearComposerRefs: () => set({ composerRefs: [] }),

  markChatMessageUpdated: (id, fileName) =>
    set((state) => ({
      chatMessages: state.chatMessages.map((msg) =>
        msg.id === id && !(msg.updatedFiles ?? []).includes(fileName)
          ? { ...msg, updatedFiles: [...(msg.updatedFiles ?? []), fileName] }
          : msg,
      ),
    })),

  setDocStatus: (s, templates, docs) =>
    set((state) => {
      const fileList = docs
        ? docs.map((d) => ({ ...d, id: d.name }))
        : state.fileList;
      return {
        docStatus: s,
        docTemplates: templates ?? state.docTemplates,
        fileList,
        ...(docs
          ? {
              previewCache: prunePreviewCache(state.previewCache, fileList),
              ...reconcileSelectedFile(fileList, state.selectedFile),
            }
          : {}),
      };
    }),

  setMailConfigured: (v) => set({ mailConfigured: v }),

  setMailList: (m) => set({ mailList: m }),

  setMailSentList: (m) => set({ mailSentList: m }),

  setCalendarEvents: (e) => set({ calendarEvents: e }),

  // --- 日历三源 Actions ---
  setMergedCalendar: (data) =>
    set({
      mergedCalendar: data,
      mergedErrors: data?.errors ?? [],
      calendarLoading: false,
    }),

  setCalendarLoading: (loading) => set({ calendarLoading: loading }),

  toggleVisibleSource: (source) =>
    set((s) => ({
      visibleSources: {
        ...s.visibleSources,
        [source]: !s.visibleSources[source],
      },
    })),

  setStatusFilter: (filter) => set({ statusFilter: filter }),
}));

if (typeof window !== "undefined") {
  subscribeOfficeEditSessionSync((event) => {
    const store = useOfficeStore.getState();
    if (event.type === "remove") {
      const current = store.editSessions[event.fileId];
      if (
        !current ||
        (event.sessionId && current.id !== event.sessionId)
      ) {
        return;
      }
      const editSessions = { ...store.editSessions };
      delete editSessions[event.fileId];
      useOfficeStore.setState({ editSessions });
      savePersistedEditSessions(editSessions);
      store.invalidatePreviewCache(event.fileId);
      if (store.selectedFile?.id === event.fileId) {
        useOfficeStore.setState({ previewState: "loading" });
      }
      return;
    }
    const current = store.editSessions[event.session.fileName];
    if (
      current &&
      current.id === event.session.id &&
      current.revision > event.session.revision
    ) {
      return;
    }
    const editSessions = {
      ...store.editSessions,
      [event.session.fileName]: event.session,
    };
    useOfficeStore.setState({ editSessions });
    savePersistedEditSessions(editSessions);
    store.invalidatePreviewCache(event.session.fileName);
    if (store.selectedFile?.id === event.session.fileName) {
      useOfficeStore.setState({ previewState: "loading" });
    }
  });
}
