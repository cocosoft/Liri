/**
 * Phase 2.4：客户端工作区只读文件服务。
 *
 * 对接 `GET /v1/sessions/:id/workspace-files/*`（根 = 会话 effectiveCwd）；
 * 只读，用于项目/会话侧栏文件浏览与预览。
 */
import { http as apiHttp } from "./httpClient";
import { ENDPOINTS } from "./endpoints";

export class WorkspaceFilesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceFilesError";
  }
}

export interface WorkspaceFileStat {
  absolutePath: string;
  version: string;
  bytes: number;
}

export interface WorkspaceFileText extends WorkspaceFileStat {
  offset: number;
  text: string;
  lines: number;
  eof: boolean;
}

export interface WorkspaceFileBytesPayload extends WorkspaceFileStat {
  offset: number;
  eof: boolean;
  encoding: "base64";
  dataBase64: string;
}

export interface WorkspaceDirectoryEntry {
  name: string;
  kind: "file" | "directory" | "symlink" | "other";
}

export interface WorkspaceDirectoryListing {
  path: string;
  entries: WorkspaceDirectoryEntry[];
  truncated: boolean;
}

export interface WorkspaceFileSearchResult {
  matches: Array<{ path: string; kind: "file" | "directory" }>;
  truncated: boolean;
}

export interface WorkspacePathChanges {
  path: string;
  version: string;
  changed: boolean;
  truncated: boolean;
}

function buildQuery(
  params: Array<[string, string | number | boolean | undefined]>
): string {
  const search = new URLSearchParams();
  for (const [key, value] of params) {
    if (value === undefined || value === "") continue;
    search.set(key, String(value));
  }
  const qs = search.toString();
  return qs ? `?${qs}` : "";
}

async function request<T>(
  sessionId: string,
  op: string,
  query: string
): Promise<T> {
  const res = await apiHttp.get<T>(
    `${ENDPOINTS.session.workspaceFiles(sessionId, op)}${query}`
  );
  if (!res.ok) {
    const err = res.error as unknown;
    const message =
      typeof err === "string"
        ? err
        : typeof (err as { message?: unknown } | undefined)?.message === "string"
          ? (err as { message: string }).message
          : "读取工作区文件失败";
    throw new WorkspaceFilesError(message);
  }
  return res.data as T;
}

export const workspaceFilesService = {
  stat(sessionId: string, path: string): Promise<WorkspaceFileStat> {
    return request<WorkspaceFileStat>(
      sessionId,
      "stat",
      buildQuery([["path", path]])
    );
  },

  read(
    sessionId: string,
    path: string,
    options?: { offset?: number; limit?: number }
  ): Promise<WorkspaceFileText> {
    return request<WorkspaceFileText>(
      sessionId,
      "read",
      buildQuery([
        ["path", path],
        ["offset", options?.offset],
        ["limit", options?.limit],
      ])
    );
  },

  readBytes(
    sessionId: string,
    path: string,
    options?: { offset?: number; length?: number }
  ): Promise<WorkspaceFileBytesPayload> {
    return request<WorkspaceFileBytesPayload>(
      sessionId,
      "read-bytes",
      buildQuery([
        ["path", path],
        ["offset", options?.offset],
        ["length", options?.length],
      ])
    );
  },

  list(sessionId: string, path?: string): Promise<WorkspaceDirectoryListing> {
    return request<WorkspaceDirectoryListing>(
      sessionId,
      "list",
      buildQuery([["path", path]])
    );
  },

  search(
    sessionId: string,
    query: string,
    options?: {
      limit?: number;
      includeHidden?: boolean;
      respectGitignore?: boolean;
    }
  ): Promise<WorkspaceFileSearchResult> {
    return request<WorkspaceFileSearchResult>(
      sessionId,
      "search",
      buildQuery([
        ["q", query],
        ["limit", options?.limit],
        ["includeHidden", options?.includeHidden],
        ["respectGitignore", options?.respectGitignore],
      ])
    );
  },

  changes(
    sessionId: string,
    path?: string,
    since?: string
  ): Promise<WorkspacePathChanges> {
    return request<WorkspacePathChanges>(
      sessionId,
      "changes",
      buildQuery([
        ["path", path],
        ["since", since],
      ])
    );
  },
};

/** 将 readBytes 响应的 base64 解码为字节数组。 */
export function decodeWorkspaceFileBytes(
  payload: Pick<WorkspaceFileBytesPayload, "dataBase64">
): Uint8Array {
  const binary = atob(payload.dataBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
