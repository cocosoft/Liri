import type {
  KnowledgeItem,
  KnowledgeSearchResult,
  KnowledgeSearchHit,
  BucketedKnowledgeSearch,
  KnowledgeBase,
  KnowledgeFile,
} from "../types";
import { http } from "./httpClient";
import { ENDPOINTS } from "./endpoints";
import { handleClientError } from "../utils/handleError";
import { getOTelTracing } from "../monitoring/otel";
import i18n from "../i18n";

// ─── 工具 ────────────────────────────────────────────────

/** 从 ApiResponse 解包，失败时抛 Error（服务层职责边界） */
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

/** P3-2: 统一"按知识库拉取文件列表"逻辑（listFiles 与 getFileByDocPath 共用） */
async function fetchFiles(
  base?: string,
  offset?: number,
  limit?: number,
  includeContent?: boolean,
  sortBy?: string,
  docPath?: string,
  category?: string,
  source?: string,
): Promise<{
  items: KnowledgeFile[];
  total: number;
  /** P2#9：base 级分类/来源全量清单（跨页） */
  categoryNames?: string[];
  sourceNames?: string[];
}> {
  const params = new URLSearchParams();
  if (base) params.set("base", base);
  if (offset !== undefined) params.set("offset", String(offset));
  if (limit !== undefined) params.set("limit", String(limit));
  // KB-P1-7.5：列表优化——includeContent=false 时后端裁剪 content 字段
  if (includeContent === false) params.set("includeContent", "false");
  // KB-C6：排序下移服务端（updated/title/created）
  if (sortBy) params.set("sortBy", sortBy);
  // KB-L2：docPath 精确过滤（getFileByDocPath 单文档查询，避免全量拉取）
  if (docPath) params.set("docPath", docPath);
  // P1：分类/来源过滤下移服务端（跨页命中可达）
  if (category) params.set("category", category);
  if (source) params.set("source", source);
  const qs = params.toString();
  const url = qs
    ? `${ENDPOINTS.knowledge.base}?${qs}`
    : ENDPOINTS.knowledge.base;
  const res = await http.get<{
    items: KnowledgeFile[];
    total: number;
    categoryNames?: string[];
    sourceNames?: string[];
  }>(url);
  return unwrap(res, "KNOWLEDGE_LIST_FILES");
}

// ─── knowledgeService ────────────────────────────────────

export const knowledgeService = {
  list: (): Promise<KnowledgeItem[]> => {
    return getOTelTracing().asyncWrap("services:knowledge:list", async () => {
      const res = await http.get<{ items: KnowledgeItem[]; total: number }>(
        ENDPOINTS.knowledge.base,
      );
      const data = unwrap(res, "KNOWLEDGE_LIST");
      return Array.isArray(data) ? data : (data.items ?? []);
    });
  },

  get: async (id: string): Promise<KnowledgeItem | null> => {
    const res = await http.get<KnowledgeItem | null>(
      ENDPOINTS.knowledge.byId(id),
    );
    return unwrap(res, "KNOWLEDGE_GET");
  },

  create: async (
    item: Omit<KnowledgeItem, "id" | "created_at" | "updated_at">,
  ): Promise<KnowledgeItem> => {
    const res = await http.post<KnowledgeItem>(ENDPOINTS.knowledge.base, item);
    return unwrap(res, "KNOWLEDGE_CREATE");
  },

  update: async (
    id: string,
    updates: Partial<KnowledgeItem>,
  ): Promise<KnowledgeItem> => {
    const res = await http.put<KnowledgeItem>(
      ENDPOINTS.knowledge.byId(id),
      updates,
    );
    return unwrap(res, "KNOWLEDGE_UPDATE");
  },

  delete: async (id: string): Promise<void> => {
    const res = await http.delete<unknown>(ENDPOINTS.knowledge.byId(id));
    unwrap(res, "KNOWLEDGE_DELETE");
  },

  search: (query: string): Promise<KnowledgeItem[]> => {
    return getOTelTracing().asyncWrap("services:knowledge:search", async () => {
      const res = await http.post<KnowledgeItem[]>(ENDPOINTS.knowledge.search, {
        query,
      });
      return unwrap(res, "KNOWLEDGE_SEARCH");
    });
  },

  /** R3+B7：分桶搜索（docs + rules/faqs/records/sources，?buckets=1） */
  searchBucketed: (
    query: string,
    base?: string,
  ): Promise<BucketedKnowledgeSearch> => {
    return getOTelTracing().asyncWrap(
      "services:knowledge:searchBucketed",
      async () => {
        const params = new URLSearchParams();
        params.set("buckets", "1");
        if (base) params.set("base", base);
        const res = await http.post<BucketedKnowledgeSearch>(
          `${ENDPOINTS.knowledge.search}?${params.toString()}`,
          { query },
        );
        return unwrap(res, "KNOWLEDGE_SEARCH_BUCKETED");
      },
    );
  },

  hybridSearch: async (
    query: string,
    base?: string,
    domain?: string,
    tags?: string[],
  ): Promise<KnowledgeSearchHit[]> => {
    const params = new URLSearchParams();
    if (base) params.set("base", base);
    if (domain) params.set("domain", domain);
    if (tags && tags.length > 0) params.set("tags", tags.join(","));
    const qs = params.toString();
    const url = qs
      ? `${ENDPOINTS.knowledge.search}?${qs}`
      : ENDPOINTS.knowledge.search;
    const res = await http.post<KnowledgeSearchResult[]>(url, { query, tags });
    const results = unwrap(res, "KNOWLEDGE_HYBRID_SEARCH");
    return results.map((r) => ({
      file: {
        id: r.id,
        title: r.title,
        content: r.content,
        tags: r.tags ?? [],
        category: r.category,
        docPath: r.docPath,
        // P2-7: 优先使用后端真实元数据，缺失时回退默认值
        size: r.size ?? 0,
        updated_at: r.updated_at ?? 0,
        created_at: r.created_at ?? 0, // KB-L4：透传后端字段，缺失回退 0（原硬编码 0）
        source: r.source ?? "manual",
        base: base ?? "",
      },
      score: r.score,
      matchType: (r.matchType as KnowledgeSearchHit["matchType"]) ?? "keyword",
      snippet: r.content.slice(0, 200),
      // B10 透出：keyword/语义命中行号（F2 行定位前置）
      startLine: r.startLine,
      endLine: r.endLine,
    }));
  },

  /** 获取增强知识列表（支持按知识库过滤，返回完整文件元数据） */
  listFiles: async (
    base?: string,
    offset?: number,
    limit?: number,
    includeContent?: boolean,
    // KB-C6：排序下移服务端（updated/title/created）
    sortBy?: string,
    // P1：分类/来源过滤下移服务端（跨页命中可达）
    category?: string,
    source?: string,
  ): Promise<{
    items: KnowledgeFile[];
    total: number;
    categoryNames?: string[];
    sourceNames?: string[];
  }> => {
    return fetchFiles(
      base,
      offset,
      limit,
      includeContent,
      sortBy,
      undefined,
      category,
      source,
    );
  },

  /** P3-2: 按 docPath 从列表接口拉取真实文件元数据（搜索结果占位元数据的统一获取通道） */
  getFileByDocPath: async (
    docPath: string,
    base?: string,
  ): Promise<KnowledgeFile | null> => {
    try {
      // KB-L2：后端 docPath 精确过滤（limit=1），不再全量拉取 100000 条再 find
      const { items } = await fetchFiles(base, 0, 1, true, undefined, docPath);
      return items[0] ?? null;
    } catch {
      return null;
    }
  },

  /** KB-DOC（2026-08-27）：按 docPath 获取单文档完整内容（编辑器/详情按需拉全文） */
  getDoc: async (docPath: string): Promise<KnowledgeFile | null> => {
    const params = new URLSearchParams();
    params.set("docPath", docPath);
    const res = await http.get<KnowledgeFile>(
      `${ENDPOINTS.knowledge.doc}?${params.toString()}`,
    );
    if (!res.ok) return null;
    return res.data ?? null;
  },

  listBases: async (): Promise<KnowledgeBase[]> => {
    const res = await http.get<KnowledgeBase[]>(ENDPOINTS.knowledge.bases);
    return unwrap(res, "KNOWLEDGE_LIST_BASES");
  },

  createBase: async (
    name: string,
    label: string,
    icon?: string,
  ): Promise<KnowledgeBase> => {
    const res = await http.post<KnowledgeBase>(ENDPOINTS.knowledge.bases, {
      name,
      label,
      icon,
    });
    return unwrap(res, "KNOWLEDGE_CREATE_BASE");
  },

  updateBase: async (
    name: string,
    updates: Partial<KnowledgeBase>,
  ): Promise<KnowledgeBase> => {
    const res = await http.put<KnowledgeBase>(
      ENDPOINTS.knowledge.baseByName(name),
      updates,
    );
    return unwrap(res, "KNOWLEDGE_UPDATE_BASE");
  },

  deleteBase: async (name: string): Promise<void> => {
    const res = await http.delete<unknown>(
      ENDPOINTS.knowledge.baseByName(name),
    );
    unwrap(res, "KNOWLEDGE_DELETE_BASE");
  },

  /** 克隆知识库（深拷贝，含文档和索引） */
  cloneBase: async (name: string, newName: string): Promise<KnowledgeBase> => {
    const res = await http.post<KnowledgeBase>(
      ENDPOINTS.knowledge.cloneBase(name),
      { target: newName },
    );
    return unwrap(res, "KNOWLEDGE_CLONE_BASE");
  },

  /** 复制知识库配置（浅拷贝，仅配置不含文档） */
  duplicateBase: async (
    name: string,
    newName: string,
  ): Promise<KnowledgeBase> => {
    const res = await http.post<KnowledgeBase>(
      ENDPOINTS.knowledge.duplicateBase(name),
      { target: newName },
    );
    return unwrap(res, "KNOWLEDGE_DUPLICATE_BASE");
  },

  saveFromChat: async (params: {
    base?: string;
    title: string;
    content: string;
    sessionId?: string;
    /** 来源标记：聊天保存（默认）或全局速记（quick-note） */
    source?: "chat-save" | "quick-note";
  }): Promise<{ success: boolean; docPath: string; title: string }> => {
    const res = await http.post<{
      success: boolean;
      docPath: string;
      title: string;
    }>(ENDPOINTS.knowledge.saveFromChat, params);
    return unwrap(res, "KNOWLEDGE_SAVE_FROM_CHAT");
  },

  /** 获取待编译的 raw 文件列表 */
  getRawFiles: async (): Promise<{
    files: Array<{
      fileName: string;
      ext: string;
      size: number;
      modifiedAt: number;
      createdAt: number;
      category: string | null;
      source: string | null;
    }>;
    totalCount: number;
  }> => {
    const res = await http.get<{
      files: Array<{
        fileName: string;
        ext: string;
        size: number;
        modifiedAt: number;
        createdAt: number;
        category: string | null;
        source: string | null;
      }>;
      totalCount: number;
    }>(ENDPOINTS.knowledge.rawFiles);
    return unwrap(res, "KNOWLEDGE_RAW_FILES");
  },

  /** 更新知识库文档内容（保留 frontmatter 元数据） */
  updateDoc: async (
    docPath: string,
    content: string,
    title?: string,
    extra?: { tags?: string[]; category?: string; base?: string },
  ): Promise<{ docPath: string; updatedAt: string }> => {
    const body: Record<string, unknown> = { docPath, content };
    if (title !== undefined) body.title = title;
    if (extra?.tags !== undefined) body.tags = extra.tags;
    if (extra?.category !== undefined) body.category = extra.category;
    if (extra?.base !== undefined) body.base = extra.base;
    const res = await http.put<{ docPath: string; updatedAt: string }>(
      ENDPOINTS.knowledge.docs,
      body,
    );
    return unwrap(res, "KNOWLEDGE_UPDATE_DOC");
  },

  /** 上传文件到指定知识库 */
  uploadToBase: (
    baseName: string,
    file: { name: string; data: string },
    tags?: string[],
  ): Promise<{ docPath: string; title: string; size: number }> => {
    return getOTelTracing().asyncWrap("services:knowledge:upload", async () => {
      try {
        const res = await http.post<{
          docPath: string;
          title: string;
          size: number;
        }>(ENDPOINTS.knowledge.upload, {
          baseName,
          ...file,
          tags,
        });
        return unwrap(res, "KNOWLEDGE_UPLOAD");
      } catch (err) {
        handleClientError(err, {
          module: "services:knowledge",
          action: "uploadToBase",
        });
        throw err;
      }
    });
  },

  /**
   * 触发知识库编译
   * KB-COMPILE-ASYNC（2026-08-28）：后端改为异步启动（202 立即返回），
   * 真实结果需轮询 getCompileStatus()（status=done 后取 result）。
   */
  triggerCompile: async (
    force?: boolean,
  ): Promise<{ success: boolean; started: boolean; message?: string }> => {
    const res = await http.post<{
      success: boolean;
      started: boolean;
      message?: string;
    }>(ENDPOINTS.knowledge.compile, { force });
    return unwrap(res, "KNOWLEDGE_COMPILE");
  },

  /** W9: 获取编译进度（done 后 result 含成功/跳过/错误统计） */
  getCompileStatus: async (): Promise<{
    status: "idle" | "compiling" | "done";
    current: number;
    total: number;
    startedAt: number;
    lastError: string | null;
    result: {
      compiled: number;
      skipped: number;
      errors: number;
    } | null;
  }> => {
    const res = await http.get<{
      status: "idle" | "compiling" | "done";
      current: number;
      total: number;
      startedAt: number;
      lastError: string | null;
      result: {
        compiled: number;
        skipped: number;
        errors: number;
      } | null;
    }>(ENDPOINTS.knowledge.compileStatus);
    return unwrap(res, "KNOWLEDGE_COMPILE_STATUS");
  },

  /** 将知识文档导出到 Notebook 兼容格式 */
  exportToNotebook: async (
    docPath: string,
    title?: string,
  ): Promise<{ exportPath: string; fileName: string; size: number }> => {
    const res = await http.post<{
      exportPath: string;
      fileName: string;
      size: number;
    }>(ENDPOINTS.knowledge.exportToNotebook, {
      docPath,
      title,
    });
    return unwrap(res, "KNOWLEDGE_EXPORT_NOTEBOOK");
  },

  /** 从外部文件导入知识文档 */
  importFromFile: async (
    filePath: string,
    baseName?: string,
    tags?: string[],
  ): Promise<{ docPath: string; title: string; size: number }> => {
    const res = await http.post<{
      docPath: string;
      title: string;
      size: number;
    }>(ENDPOINTS.knowledge.importFromFile, {
      filePath,
      baseName,
      tags,
    });
    return unwrap(res, "KNOWLEDGE_IMPORT_FILE");
  },

  /** 批量删除知识文档 */
  batchDelete: async (ids: string[]): Promise<{ deleted: number }> => {
    const res = await http.post<{ deleted: number }>(
      ENDPOINTS.knowledge.batchDelete,
      { ids },
    );
    return unwrap(res, "KNOWLEDGE_BATCH_DELETE");
  },

  /** 批量添加标签到知识文档 */
  batchTag: async (
    ids: string[],
    tags: string[],
  ): Promise<{ updated: number }> => {
    const res = await http.post<{ updated: number }>(
      ENDPOINTS.knowledge.batchTag,
      { ids, tags },
    );
    return unwrap(res, "KNOWLEDGE_BATCH_TAG");
  },

  /** 列出文档的快照版本 */
  listSnapshots: async (title: string): Promise<string[]> => {
    const res = await http.get<{ snapshots: string[] }>(
      `${ENDPOINTS.knowledge.snapshots}?title=${encodeURIComponent(title)}`,
    );
    if (!res.ok) {
      // 400 表示无快照，返回空数组
      if (res.error?.code === 400) return [];
      throw new Error(
        `[KNOWLEDGE_SNAPSHOTS] ${res.error?.message ?? i18n.t("errors.unknown")}`,
      );
    }
    return res.data?.snapshots ?? [];
  },

  /** W6: 获取快照内容 */
  getSnapshotContent: async (
    title: string,
    snapshot: string,
  ): Promise<string | null> => {
    const snapDir = `.knowledge-snapshots/${title}/${snapshot}`;
    const res = await http.get<{ content: string }>(
      `/api/files/read?path=${encodeURIComponent(snapDir)}`,
    );
    return res.ok ? (res.data?.content ?? null) : null;
  },

  /** 从快照恢复文档，返回恢复后的内容（失败返回 null） */
  restoreSnapshot: async (
    title: string,
    snapshot: string,
  ): Promise<string | null> => {
    const res = await http.post<{ restored: boolean; content: string | null }>(
      ENDPOINTS.knowledge.restore,
      { title, snapshot },
    );
    return res.ok ? (res.data?.content ?? null) : null;
  },

  /** 获取知识库健康指标 */
  health: async (): Promise<{
    totalDocs: number;
    totalIssues: number;
    brokenLinks: number;
    expiredDocs: number;
    orphanDocs: number;
    structureErrors: number;
    consistencyWarnings: number;
    qualityIssues: number;
    lintScore: number;
    /** C4：lint 棘轮（当前 wiki lint 计数 vs 编译基线；与编译后 lint 同源） */
    lintRatchet?: {
      errors: number;
      warnings: number;
      baseline: number | null;
      status: "no_baseline" | "unchanged" | "lowered" | "exceeded";
    };
    /** D5：扫描件 OCR 开关状态（默认关） */
    ocr?: {
      enabled: boolean;
      envVar: string;
      scanMinCharsPerPage: number;
      note: string;
    };
    // KB-P2-12（2026-08-27）：统计面板聚合字段（原 store.items 全量拉取改为单接口聚合）
    sourceDistribution: { source: string; count: number }[];
    tagDistribution: { tag: string; count: number }[];
    recentItems: { id: string; title: string; updated_at: number }[];
  }> => {
    const res = await http.get<{
      totalDocs: number;
      totalIssues: number;
      brokenLinks: number;
      expiredDocs: number;
      orphanDocs: number;
      structureErrors: number;
      consistencyWarnings: number;
      qualityIssues: number;
      lintScore: number;
      lintRatchet?: {
        errors: number;
        warnings: number;
        baseline: number | null;
        status: "no_baseline" | "unchanged" | "lowered" | "exceeded";
      };
      ocr?: {
        enabled: boolean;
        envVar: string;
        scanMinCharsPerPage: number;
        note: string;
      };
      sourceDistribution: { source: string; count: number }[];
      tagDistribution: { tag: string; count: number }[];
      recentItems: { id: string; title: string; updated_at: number }[];
    }>(ENDPOINTS.knowledge.health);
    const data = unwrap(res, "KNOWLEDGE_HEALTH");
    return data;
  },

  /** D5：读取知识库运行时配置（OCR 开关等） */
  getKnowledgeConfig: async (): Promise<{ ocrEnabled?: boolean }> => {
    const res = await http.get<{ ocrEnabled?: boolean }>(
      ENDPOINTS.knowledge.config,
    );
    return unwrap(res, "KNOWLEDGE_GET_CONFIG");
  },

  /** D5：更新知识库运行时配置（OCR 开关） */
  updateKnowledgeConfig: async (partial: {
    ocrEnabled: boolean;
  }): Promise<{ ocrEnabled?: boolean }> => {
    const res = await http.put<{ ocrEnabled?: boolean }>(
      ENDPOINTS.knowledge.config,
      partial,
    );
    return unwrap(res, "KNOWLEDGE_UPDATE_CONFIG");
  },

  /** 软删除文档（移至回收站） */
  trash: async (docPath: string): Promise<boolean> => {
    const res = await http.post<unknown>(ENDPOINTS.knowledge.trash, {
      docPath,
    });
    if (res.ok) return true;
    handleClientError(
      new Error(res.error?.message ?? i18n.t("knowledge.trashFailed")),
      {
        module: "services:knowledge",
        action: "trash",
      },
    );
    return false;
  },

  /** P2#18：列出回收站（可选 query 关键字过滤） */
  listTrash: async (
    query?: string,
  ): Promise<
    Array<{ docPath: string; fileName: string; trashedAt: number }>
  > => {
    const q = query?.trim();
    const url: string = q
      ? `${ENDPOINTS.knowledge.trash}?query=${encodeURIComponent(q)}`
      : ENDPOINTS.knowledge.trash;
    const res = await http.get<{
      items: Array<{ docPath: string; fileName: string; trashedAt: number }>;
    }>(url);
    const data = unwrap(res, "KNOWLEDGE_LIST_TRASH");
    return data.items ?? [];
  },

  /** P2#18：永久删除回收站条目（不传 docPath 清空全部） */
  purgeTrash: async (docPath?: string): Promise<boolean> => {
    let url: string = ENDPOINTS.knowledge.trash;
    if (docPath) {
      const params = new URLSearchParams();
      params.set("docPath", docPath);
      url = `${url}?${params.toString()}`;
    }
    const res = await http.delete<{ purged: boolean }>(url);
    if (res.ok) return true;
    handleClientError(
      new Error(res.error?.message ?? i18n.t("knowledge.purgeFailed")),
      {
        module: "services:knowledge",
        action: "purgeTrash",
      },
    );
    return false;
  },

  /** 从回收站恢复文档 */
  restoreTrash: async (docPath: string): Promise<boolean> => {
    const res = await http.post<unknown>(ENDPOINTS.knowledge.restoreTrash, {
      docPath,
    });
    if (res.ok) return true;
    handleClientError(
      new Error(res.error?.message ?? i18n.t("knowledge.restoreTrashFailed")),
      {
        module: "services:knowledge",
        action: "restoreTrash",
      },
    );
    return false;
  },

  /** W11: 获取语义索引状态 */
  getSemanticIndex: async (): Promise<Record<string, unknown>> => {
    const res = await http.get<Record<string, unknown>>(
      ENDPOINTS.knowledge.semanticIndex,
    );
    return unwrap(res, "KNOWLEDGE_SEMANTIC_INDEX");
  },
};
