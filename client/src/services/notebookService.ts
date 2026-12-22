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
}

export interface NotebookDetail extends NotebookSummary {
  content: string;
}

function unwrap<T>(
  res: { ok: boolean; data?: T; error?: { code: number; message: string } },
  action: string,
): T {
  if (!res.ok) {
    throw new Error(
      `[${action}] ${res.error?.message ?? i18n.t("errors.unknown")}`,
    );
  }
  return res.data as T;
}

export const notebookService = {
  listNotes: async (): Promise<NotebookSummary[]> => {
    const res = await http.get<{ notebooks: NotebookSummary[] }>(
      ENDPOINTS.notebooks.base,
    );
    return unwrap(res, "NOTEBOOK_LIST").notebooks;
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
  }): Promise<NotebookDetail> => {
    const res = await http.post<{ notebook: NotebookDetail }>(
      ENDPOINTS.notebooks.base,
      params,
    );
    return unwrap(res, "NOTEBOOK_CREATE").notebook;
  },

  updateNote: async (
    id: string,
    params: { title?: string; content?: string },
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

  deleteNote: async (id: string): Promise<void> => {
    const res = await http.delete<{ success: boolean }>(
      ENDPOINTS.notebooks.byId(id),
    );
    unwrap(res, "NOTEBOOK_DELETE");
  },
};
