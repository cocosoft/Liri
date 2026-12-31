/**
 * 办公模块 API 服务层（v6）
 * 统一封装所有办公模块接口，含超时控制、CRUD、数据提取
 */

import { http } from "./httpClient";
import { ENDPOINTS } from "./endpoints";
import { officeEditSessionApi } from "./officeEditSession";
import type {
  DocHistoryVersion,
  DocItem,
  OfficeEditSession,
} from "../types/office";

export const officeApi = {
  // ==================== 文档 ====================

  /**
   * 下载文档 blob（15s 超时）
   * 用于前端预览渲染
   * N-1：httpClient 已支持 responseType: "blob"（浏览器 + Tauri 双路径）
   */
  downloadDoc: (file: string) =>
    http.get<Blob>(
      `${ENDPOINTS.doc.download}?file=${encodeURIComponent(file)}`,
      {
        timeout: 15000,
        responseType: "blob",
      },
    ),

  /** 导出文档（PDF/PNG/Office 格式/CSV/TXT），返回 Blob */
  exportDoc: (
    file: string,
    params: {
      format?: string;
      page?: number;
      dpi?: number;
      sheet?: string;
      range?: string;
      pages?: string;
    } = {},
  ) => {
    const q = new URLSearchParams();
    q.set("file", file);
    if (params.format) q.set("format", params.format);
    if (params.page !== undefined) q.set("page", String(params.page));
    if (params.dpi !== undefined) q.set("dpi", String(params.dpi));
    if (params.sheet) q.set("sheet", params.sheet);
    if (params.range) q.set("range", params.range);
    if (params.pages) q.set("pages", params.pages);
    return http.get<Blob>(`${ENDPOINTS.doc.export}?${q.toString()}`, {
      timeout: 120000,
      responseType: "blob",
    });
  },

  /** #684：导出并保存到输出目录，返回落盘路径信息 */
  exportDocToOutput: (
    file: string,
    params: {
      format?: string;
      page?: number;
      dpi?: number;
      sheet?: string;
      range?: string;
      pages?: string;
    } = {},
  ) => {
    const q = new URLSearchParams();
    q.set("file", file);
    q.set("persist", "1");
    if (params.format) q.set("format", params.format);
    if (params.page !== undefined) q.set("page", String(params.page));
    if (params.dpi !== undefined) q.set("dpi", String(params.dpi));
    if (params.sheet) q.set("sheet", params.sheet);
    if (params.range) q.set("range", params.range);
    if (params.pages) q.set("pages", params.pages);
    return http.get<{
      file: string;
      filePath: string;
      format: string;
      bytes: number;
    }>(`${ENDPOINTS.doc.export}?${q.toString()}`, { timeout: 120000 });
  },

  /** 打印：内联返回 PDF Blob（与导出 PDF 同源；可传 pages 页范围切片） */
  printDoc: (file: string, options: { pages?: string } = {}) =>
    http.get<Blob>(
      `${ENDPOINTS.doc.print}?file=${encodeURIComponent(file)}${
        options.pages ? `&pages=${encodeURIComponent(options.pages)}` : ""
      }`,
      {
        timeout: 120000,
        responseType: "blob",
      },
    ),

  /**
   * 撤销最近一次 AI 编辑（阶段 2：支持多级历史回滚）
   * @param target 目标文件绝对路径
   * @param version 0=最近一次（默认），1=倒数第二次……
   */
  undoDoc: (target: string, version?: number) =>
    http.post(ENDPOINTS.doc.undo, {
      target,
      ...(version !== undefined ? { version } : {}),
    }),

  /**
   * 预览工具栏编辑（Phase 1A：创建/复用共享草稿会话并应用操作；原文件发布前不变）。
   * 保持既有 { ok, filePath, output } 返回形状兼容工具栏/测试；额外返回 session 供前端刷新预览。
   */
  editDoc: async (
    target: string,
    input: Record<string, unknown>,
  ): Promise<{
    ok: boolean;
    filePath?: string;
    output?: string;
    error?: string;
    /** 结构化错误码（如 FILE_CHANGED / REVISION_CONFLICT），供调用方同步草稿冲突状态 */
    code?: string;
    session?: OfficeEditSession;
  }> => {
    const created = await officeEditSessionApi.create(target);
    if (!created.ok) {
      return {
        ok: false,
        error: created.error,
        ...(created.code ? { code: created.code } : {}),
      };
    }
    const applied = await officeEditSessionApi.applyOperation(
      created.session.id,
      {
        origin: "user",
        operation: input,
        expectedRevision: created.session.revision,
      },
    );
    if (!applied.ok) {
      return {
        ok: false,
        error: applied.error,
        ...(applied.code ? { code: applied.code } : {}),
      };
    }
    const refreshed = await officeEditSessionApi.get(created.session.id);
    const session: OfficeEditSession = refreshed.ok
      ? refreshed.session
      : {
          ...created.session,
          revision: applied.result.revision,
          updatedAt: Date.now(),
          operations: [
            ...created.session.operations,
            {
              revision: applied.result.revision,
              origin: "user",
              op: typeof input.op === "string" ? input.op : "edit",
              summary:
                applied.result.changeSummary?.summary ?? "草稿编辑已应用",
              timestamp: Date.now(),
              ...(applied.result.changeSummary
                ? { changeSummary: applied.result.changeSummary }
                : {}),
              ...(applied.result.reference
                ? { reference: applied.result.reference }
                : {}),
            },
          ],
        };
    return {
      ok: true,
      filePath: target,
      output: applied.result.output ?? "编辑已应用到共享草稿",
      session,
    };
  },

  /**
   * 查询文件的多级历史版本列表（阶段 2 边界补齐）
   * 返回条目按时间倒序，`version` 可直接传给 undoDoc。
   */
  listDocHistory: async (
    target: string,
  ): Promise<{
    ok: boolean;
    entries: DocHistoryVersion[];
    error?: string;
  }> => {
    const res = await http.get<{
      success?: boolean;
      entries?: DocHistoryVersion[];
      error?: { message?: string };
    }>(`${ENDPOINTS.doc.history}?target=${encodeURIComponent(target)}`);
    if (!res.ok) {
      return {
        ok: false,
        entries: [],
        error: res.error?.message ?? "加载历史版本失败",
      };
    }
    if (!res.data || res.data.success === false) {
      return {
        ok: false,
        entries: [],
        error: res.data?.error?.message ?? "加载历史版本失败",
      };
    }
    return {
      ok: true,
      entries: Array.isArray(res.data.entries) ? res.data.entries : [],
    };
  },

  /**
   * 获取综合状态（含连接状态、文件列表、OfficeCLI 信息）
   * 后端 /v1/doc/status 返回统一结构
   */
  getDocStatus: () =>
    http.get<{
      data: {
        status?: string;
        officeCliInfo?: { installed?: boolean; version?: string };
        templateCount?: number;
        templates?: string[];
        documents?: DocItem[];
      };
    }>(ENDPOINTS.doc.status),

  /**
   * 从 /v1/doc/status 中提取文件列表
   * 与 getDocStatus 共享端点，但分离数据提取逻辑
   */
  listFiles: async (): Promise<DocItem[]> => {
    const res = await http.get<{
      data: { documents?: DocItem[] };
    }>(ENDPOINTS.doc.status);
    // httpClient 失败以 { ok:false, error } 返回不抛错；此处显式抛出，
    // 让 officeStore.refreshFileList 的 catch 真正保留旧列表/选中项（而非误清空）
    if (!res.ok) {
      throw new Error(res.error?.message || "获取文档列表失败");
    }
    const resp = res as unknown as {
      data?: { data?: { documents?: DocItem[] } };
    };
    return resp?.data?.data?.documents ?? [];
  },

  // ==================== CRUD 操作 ====================

  /** 重命名文档 */
  renameDoc: (name: string, newName: string) =>
    http.post(ENDPOINTS.doc.rename, { name, newName }),

  /** 删除文档 */
  deleteDoc: (name: string) =>
    http.delete(`${ENDPOINTS.doc.delete}?file=${encodeURIComponent(name)}`),

  /** 上传文档 */
  uploadDoc: (file: File) => {
    const form = new FormData();
    form.append("file", file);
    return http.post(ENDPOINTS.doc.upload, form);
  },

  // ==================== 邮件/日历（委托 officeService） ====================
  // 这些接口由现有 officeService 管理，此处仅保留引用路径一致性
};
