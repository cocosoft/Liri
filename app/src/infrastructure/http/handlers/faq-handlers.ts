/**
 * faq-handlers.ts — FAQ 知识类型 HTTP 处理器
 *
 * 端点：
 *   GET    /v1/knowledge/:base/faq          — 列出 FAQ 条目
 *   POST   /v1/knowledge/:base/faq          — 创建 FAQ 条目
 *   PUT    /v1/knowledge/:base/faq/:id      — 更新 FAQ 条目
 *   DELETE /v1/knowledge/:base/faq/:id      — 删除 FAQ 条目
 *   POST   /v1/knowledge/:base/faq/batch-delete — 批量删除
 *   POST   /v1/knowledge/:base/faq/import   — 批量导入（CSV/JSON）
 *   GET    /v1/knowledge/:base/faq/search   — 搜索 FAQ
 *   GET    /v1/knowledge/:base/faq/categories — 获取分类列表
 */

import type http from 'http';
import { sendError, readRequestBody } from './handler-utils';
import { handleError } from '@openliri/infra/error';
// C1（2026-09-30 D-95，`knowledge` 域 P1）：改经服务层端口
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { LOCAL_SERVICE_HOST } from '@openliri/kernel';

/** 从 URL 路径中提取知识库名称 */
function extractBaseName(url: string): string | null {
  const match = url.match(/\/v1\/knowledge\/([^/]+)\/faq/);
  return match ? decodeURIComponent(match[1]!) : null;
}

/** 安全解析 JSON 对象请求体；非法 JSON/非对象返回 null */
function parseJsonObject(body: string) {
  try {
    const parsed = JSON.parse(body);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/** 从 URL 路径中提取 FAQ ID */
function extractFaqId(url: string): string | null {
  const match = url.match(/\/v1\/knowledge\/[^/]+\/faq\/([^/?]+)/);
  return match ? decodeURIComponent(match[1]!) : null;
}

/** 发送 JSON 响应 */
function sendJson(
  res: http.ServerResponse,
  status: number,
  data: unknown
): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

// ---- 列出 FAQ 条目 ----
export async function handleListFAQ(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const base = extractBaseName(req.url ?? '');
    if (!base) {
      sendError(res, 'Missing knowledge base name', 400);
      return;
    }

    const url = new URL(
      req.url!,
      `http://${req.headers.host ?? LOCAL_SERVICE_HOST}`
    );
    const category = url.searchParams.get('category') ?? undefined;
    const rawOffset = parseInt(url.searchParams.get('offset') ?? '0', 10);
    const offset = Number.isFinite(rawOffset) ? Math.max(0, rawOffset) : 0;
    const rawLimit = parseInt(url.searchParams.get('limit') ?? '50', 10);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(200, Math.max(1, rawLimit))
      : 50;

    const service = await getCoreAPI().getKnowledgeOpsPort();
    const entries = await service.listFaqEntries({
      knowledgeBaseName: base,
      category,
      offset,
      limit,
    });
    const total = await service.countFaqEntries(base);

    sendJson(res, 200, { entries, total, offset, limit });
  } catch (err) {
    await handleError(err, { module: 'infra:handler:faq', action: 'list' });
    sendError(res, (err as Error).message, 500);
  }
}

// ---- 创建 FAQ 条目 ----
export async function handleCreateFAQ(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const base = extractBaseName(req.url ?? '');
    if (!base) {
      sendError(res, 'Missing knowledge base name', 400);
      return;
    }

    const body = await readRequestBody(req);
    const params = parseJsonObject(body);
    if (!params) {
      sendError(res, '请求体必须为 JSON 对象', 400);
      return;
    }

    if (!params.question || !params.answer) {
      sendError(res, 'question and answer are required', 400);
      return;
    }

    const service = await getCoreAPI().getKnowledgeOpsPort();
    const entry = await service.createFaqEntry({
      knowledgeBaseName: base,
      question: params.question,
      answer: params.answer,
      similarQuestions: params.similarQuestions,
      tags: params.tags,
      category: params.category,
      recommended: params.recommended,
    });

    sendJson(res, 201, entry);
  } catch (err) {
    if ((err as Record<string, unknown>)?.code === 'KNOWLEDGE_FAQ_DUPLICATE') {
      sendError(res, 'FAQ 条目重复', 409);
      return;
    }
    await handleError(err, { module: 'infra:handler:faq', action: 'create' });
    sendError(res, (err as Error).message, 500);
  }
}

// ---- 更新 FAQ 条目 ----
export async function handleUpdateFAQ(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const id = extractFaqId(req.url ?? '');
    if (!id) {
      sendError(res, 'Missing FAQ id', 400);
      return;
    }

    const body = await readRequestBody(req);
    const params = parseJsonObject(body);
    if (!params) {
      sendError(res, '请求体必须为 JSON 对象', 400);
      return;
    }

    const service = await getCoreAPI().getKnowledgeOpsPort();
    const entry = await service.updateFaqEntry(id, params);

    if (!entry) {
      sendError(res, 'FAQ entry not found', 404);
      return;
    }

    sendJson(res, 200, entry);
  } catch (err) {
    await handleError(err, { module: 'infra:handler:faq', action: 'update' });
    sendError(res, (err as Error).message, 500);
  }
}

// ---- 删除 FAQ 条目 ----
export async function handleDeleteFAQ(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const id = extractFaqId(req.url ?? '');
    if (!id) {
      sendError(res, 'Missing FAQ id', 400);
      return;
    }

    const service = await getCoreAPI().getKnowledgeOpsPort();
    await service.deleteFaqEntry(id);

    sendJson(res, 200, { deleted: true });
  } catch (err) {
    await handleError(err, { module: 'infra:handler:faq', action: 'delete' });
    sendError(res, (err as Error).message, 500);
  }
}

// ---- 批量删除 FAQ ----
export async function handleBatchDeleteFAQ(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    const params = parseJsonObject(body);
    if (!params) {
      sendError(res, '请求体必须为 JSON 对象', 400);
      return;
    }
    const { ids } = params;

    if (!Array.isArray(ids) || ids.length === 0) {
      sendError(res, 'ids array is required', 400);
      return;
    }

    const service = await getCoreAPI().getKnowledgeOpsPort();
    const count = await service.deleteFaqEntries(ids);

    sendJson(res, 200, { deleted: count });
  } catch (err) {
    await handleError(err, {
      module: 'infra:handler:faq',
      action: 'batch_delete',
    });
    sendError(res, (err as Error).message, 500);
  }
}

// ---- 批量导入 FAQ ----
export async function handleImportFAQ(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const base = extractBaseName(req.url ?? '');
    if (!base) {
      sendError(res, 'Missing knowledge base name', 400);
      return;
    }

    const body = await readRequestBody(req);
    const params = parseJsonObject(body);
    if (!params) {
      sendError(res, '请求体必须为 JSON 对象', 400);
      return;
    }
    const { items } = params;

    if (!Array.isArray(items) || items.length === 0) {
      sendError(res, 'items array is required', 400);
      return;
    }

    const service = await getCoreAPI().getKnowledgeOpsPort();
    const report = await service.importFaqEntries(base, items);

    sendJson(res, 200, report);
  } catch (err) {
    await handleError(err, { module: 'infra:handler:faq', action: 'import' });
    sendError(res, (err as Error).message, 500);
  }
}

// ---- 搜索 FAQ ----
export async function handleSearchFAQ(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const base = extractBaseName(req.url ?? '');
    if (!base) {
      sendError(res, 'Missing knowledge base name', 400);
      return;
    }

    const url = new URL(
      req.url!,
      `http://${req.headers.host ?? LOCAL_SERVICE_HOST}`
    );
    const query = url.searchParams.get('q');
    if (!query) {
      sendError(res, 'Missing query parameter q', 400);
      return;
    }

    const category = url.searchParams.get('category') ?? undefined;
    const rawTopK = parseInt(url.searchParams.get('topK') ?? '10', 10);
    const topK = Number.isFinite(rawTopK)
      ? Math.min(200, Math.max(1, rawTopK))
      : 10;

    const service = await getCoreAPI().getKnowledgeOpsPort();
    const entries = await service.searchFaqEntries({
      query,
      knowledgeBaseName: base,
      category,
      topK,
    });

    sendJson(res, 200, { entries, query });
  } catch (err) {
    await handleError(err, { module: 'infra:handler:faq', action: 'search' });
    sendError(res, (err as Error).message, 500);
  }
}

// ---- 获取分类列表 ----
export async function handleFAQCategories(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const base = extractBaseName(req.url ?? '');
    if (!base) {
      sendError(res, 'Missing knowledge base name', 400);
      return;
    }

    const service = await getCoreAPI().getKnowledgeOpsPort();
    const categories = await service.getFaqCategories(base);

    sendJson(res, 200, { categories });
  } catch (err) {
    await handleError(err, {
      module: 'infra:handler:faq',
      action: 'categories',
    });
    sendError(res, (err as Error).message, 500);
  }
}
