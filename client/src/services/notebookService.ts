/**
 * notebookService — 笔记/Notebook 轻量读写服务
 */
import { http } from "./httpClient";
import { ENDPOINTS } from "./endpoints";
import i18n from "../i18n";

export interface NotebookSummary {
  id: string;
  title: string;
  preview: string;
  updatedAt: string;
  path?: string;
  cellCount: number;
  editable: boolean;
  isNote: boolean;
  format: "notebook" | "markdown";
  /** 内容修订号（乐观并发 / 外部变更检测） */
  revision?: string;
  /** 来源（manual / quick-note / chat-save / auto-memory / import） */
  source?: string;
  /** 作用域（user / workspace / session） */
  scope?: NoteScope;
  /** 标签 */
  tags?: string[];
}

export type NoteScope = "user" | "workspace" | "session";

export interface NotebookDetail extends NotebookSummary {
  content: string;
}

export interface NotebookSearchHit extends NotebookSummary {
  snippet?: string;
}

export interface NoteSnapshotMeta {
  snapshotId: string;
  savedAt: string;
  title: string;
  size: number;
}

export interface TrashNoteMeta {
  trashId: string;
  format: "markdown" | "notebook";
  title: string;
  originalPath: string;
  deletedAt: string;
}

export interface NoteCaptureSettings {
  enabled: boolean;
  useLlm: boolean;
  maxNotes: number;
}

export interface NotebookSettings {
  autoCapture: NoteCaptureSettings;
}

export interface NoteListFacets {
  tags: string[];
  folders: string[];
}

/** 笔记接口错误：保留 HTTP 状态与结构化响应体（409 冲突时携带 notebook 当前副本） */
export class NotebookRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly payload?: unknown,
  ) {
    super(message);
    this.name = "NotebookRequestError";
  }
}

function unwrap<T>(
  res: {
    ok: boolean;
    data?: T;
    error?: { code: number; message: string; payload?: unknown };
  },
  action: string,
): T {
  if (!res.ok) {
    throw new NotebookRequestError(
      `[${action}] ${res.error?.message ?? i18n.t("errors.unknown")}`,
      typeof res.error?.code === "number" ? res.error.code : 0,
      res.error?.payload,
    );
  }
  return res.data as T;
}

export const notebookService = {
  listNotes: async (params?: {
    scope?: NoteScope;
    tag?: string;
  }): Promise<NotebookSummary[]> => {
    const search = new URLSearchParams();
    if (params?.scope) search.set("scope", params.scope);
    if (params?.tag) search.set("tag", params.tag);
    const query = search.toString() ? `?${search.toString()}` : "";
    const res = await http.get<{ notebooks: NotebookSummary[] }>(
      `${ENDPOINTS.notebooks.base}${query}`,
    );
    return unwrap(res, "NOTEBOOK_LIST").notebooks;
  },

  listNotesPage: async (params?: {
    scope?: NoteScope;
    tag?: string;
    limit?: number;
    offset?: number;
  }): Promise<{
    notebooks: NotebookSummary[];
    total: number;
    facets?: NoteListFacets;
  }> => {
    const search = new URLSearchParams();
    if (params?.scope) search.set("scope", params.scope);
    if (params?.tag) search.set("tag", params.tag);
    if (params?.limit !== undefined) search.set("limit", String(params.limit));
    if (params?.offset !== undefined) {
      search.set("offset", String(params.offset));
    }
    const query = search.toString() ? `?${search.toString()}` : "";
    const res = await http.get<{
      notebooks: NotebookSummary[];
      total?: number;
      facets?: { tags?: unknown; folders?: unknown };
    }>(`${ENDPOINTS.notebooks.base}${query}`);
    const data = unwrap(res, "NOTEBOOK_LIST");
    const notebooks = Array.isArray(data?.notebooks) ? data.notebooks : [];
    const rawFacets = data?.facets;
    const facets: NoteListFacets | undefined =
      rawFacets && typeof rawFacets === "object"
        ? {
            tags: Array.isArray(rawFacets.tags)
              ? rawFacets.tags.filter(
                  (tag): tag is string => typeof tag === "string",
                )
              : [],
            folders: Array.isArray(rawFacets.folders)
              ? rawFacets.folders.filter(
                  (folder): folder is string => typeof folder === "string",
                )
              : [],
          }
        : undefined;
    return {
      notebooks,
      total: typeof data?.total === "number" ? data.total : notebooks.length,
      ...(facets ? { facets } : {}),
    };
  },

  searchNotes: async (
    query: string,
    scope?: NoteScope,
    tag?: string,
  ): Promise<NotebookSearchHit[]> => {
    const params = new URLSearchParams({ q: query });
    if (scope) params.set("scope", scope);
    if (tag) params.set("tag", tag);
    const res = await http.get<{ notes: NotebookSearchHit[] }>(
      `${ENDPOINTS.notebooks.search}?${params.toString()}`,
    );
    return unwrap(res, "NOTEBOOK_SEARCH").notes;
  },

  getNote: async (id: string): Promise<NotebookDetail> => {
    const res = await http.get<{ notebook: NotebookDetail }>(
      ENDPOINTS.notebooks.byId(id),
    );
    return unwrap(res, "NOTEBOOK_GET").notebook;
  },

  createNote: async (params: {
    title: string;
    content: string;
    tags?: string[];
  }): Promise<NotebookDetail> => {
    const res = await http.post<{ notebook: NotebookDetail }>(
      ENDPOINTS.notebooks.base,
      params,
    );
    return unwrap(res, "NOTEBOOK_CREATE").notebook;
  },

  updateNote: async (
    id: string,
    params: {
      title?: string;
      content?: string;
      expectedRevision?: string;
      tags?: string[];
    },
  ): Promise<NotebookDetail> => {
    const res = await http.put<{ notebook: NotebookDetail }>(
      ENDPOINTS.notebooks.byId(id),
      params,
    );
    return unwrap(res, "NOTEBOOK_UPDATE").notebook;
  },

  openMarkdown: async (filePath: string): Promise<NotebookDetail> => {
    const res = await http.post<{ notebook: NotebookDetail }>(
      `${ENDPOINTS.notebooks.base}/open-md`,
      { path: filePath },
    );
    return unwrap(res, "NOTEBOOK_OPEN_MD").notebook;
  },

  moveNote: async (id: string, folder: string): Promise<NotebookDetail> => {
    const res = await http.post<{ notebook: NotebookDetail }>(
      `${ENDPOINTS.notebooks.byId(id)}/move`,
      { folder },
    );
    return unwrap(res, "NOTEBOOK_MOVE").notebook;
  },

  renameNote: async (id: string, title: string): Promise<NotebookDetail> => {
    const res = await http.post<{ notebook: NotebookDetail }>(
      `${ENDPOINTS.notebooks.byId(id)}/rename`,
      { title },
    );
    return unwrap(res, "NOTEBOOK_RENAME").notebook;
  },

  batchDeleteNotes: async (
    ids: string[],
  ): Promise<{
    deleted: string[];
    failed: Array<{ id: string; message: string }>;
  }> => {
    const res = await http.post<{
      deleted: string[];
      failed: Array<{ id: string; message: string }>;
    }>(`${ENDPOINTS.notebooks.base}/batch-delete`, { ids });
    return unwrap(res, "NOTEBOOK_BATCH_DELETE");
  },

  getSettings: async (): Promise<NotebookSettings> => {
    const res = await http.get<{ settings: NotebookSettings }>(
      `${ENDPOINTS.notebooks.base}/settings`,
    );
    return unwrap(res, "NOTEBOOK_SETTINGS_GET").settings;
  },

  updateSettings: async (
    params: Partial<NoteCaptureSettings>,
  ): Promise<NotebookSettings> => {
    const res = await http.put<{ settings: NotebookSettings }>(
      `${ENDPOINTS.notebooks.base}/settings`,
      { autoCapture: params },
    );
    return unwrap(res, "NOTEBOOK_SETTINGS_UPDATE").settings;
  },

  deleteNote: async (id: string): Promise<void> => {
    const res = await http.delete<{ success: boolean }>(
      ENDPOINTS.notebooks.byId(id),
    );
    unwrap(res, "NOTEBOOK_DELETE");
  },

  listSnapshots: async (id: string): Promise<NoteSnapshotMeta[]> => {
    const res = await http.get<{ snapshots: NoteSnapshotMeta[] }>(
      ENDPOINTS.notebooks.snapshots(id),
    );
    return unwrap(res, "NOTEBOOK_SNAPSHOTS").snapshots;
  },

  restoreSnapshot: async (
    id: string,
    snapshotId: string,
  ): Promise<NotebookDetail> => {
    const res = await http.post<{ notebook: NotebookDetail }>(
      ENDPOINTS.notebooks.snapshotRestore(id, snapshotId),
      {},
    );
    return unwrap(res, "NOTEBOOK_SNAPSHOT_RESTORE").notebook;
  },

  listTrash: async (): Promise<TrashNoteMeta[]> => {
    const res = await http.get<{ trash: TrashNoteMeta[] }>(
      ENDPOINTS.notebooks.trash,
    );
    return unwrap(res, "NOTEBOOK_TRASH_LIST").trash;
  },

  purgeTrash: async (
    trashId?: string,
  ): Promise<{ success: boolean; purged?: number }> => {
    const url = trashId
      ? `${ENDPOINTS.notebooks.trash}/${encodeURIComponent(trashId)}`
      : ENDPOINTS.notebooks.trash;
    const res = await http.delete<{ success: boolean; purged?: number }>(url);
    return unwrap(res, "NOTEBOOK_TRASH_PURGE");
  },

  restoreTrash: async (
    trashId: string,
  ): Promise<{ success: boolean; notebook?: NotebookDetail }> => {
    const res = await http.post<{
      success: boolean;
      notebook?: NotebookDetail;
    }>(ENDPOINTS.notebooks.trashRestore, { trashId });
    return unwrap(res, "NOTEBOOK_TRASH_RESTORE");
  },
};
