/**
 * Phase 4.3：客户端应用内目录选择器服务（浏览器/远程环境兜底）。
 */
import { http as apiHttp } from "./httpClient";
import { ENDPOINTS } from "./endpoints";

export class DirectoryPickerClientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DirectoryPickerClientError";
  }
}

export interface DirectoryPickerEntry {
  name: string;
  path: string;
}

export interface DirectoryPickerListing {
  path: string;
  parent: string | null;
  entries: DirectoryPickerEntry[];
  roots: DirectoryPickerEntry[];
  truncated: boolean;
}

function messageOf(error: unknown): string {
  if (typeof error === "string") return error;
  if (
    error &&
    typeof error === "object" &&
    typeof (error as { message?: unknown }).message === "string"
  ) {
    return (error as { message: string }).message;
  }
  return "目录选择失败";
}

export const directoryPickerService = {
  async list(path?: string): Promise<DirectoryPickerListing> {
    const res = await apiHttp.get<DirectoryPickerListing>(
      ENDPOINTS.directoryPicker.list,
      path ? { params: { path } } : undefined,
    );
    if (!res.ok) throw new DirectoryPickerClientError(messageOf(res.error));
    return res.data as DirectoryPickerListing;
  },

  async createDirectory(parentPath: string, name: string): Promise<string> {
    const res = await apiHttp.post<{ path: string }>(
      ENDPOINTS.directoryPicker.mkdir,
      { parentPath, name },
    );
    if (!res.ok) throw new DirectoryPickerClientError(messageOf(res.error));
    return (res.data as { path: string }).path;
  },
};
