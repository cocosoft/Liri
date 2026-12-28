import { LOCAL_SERVICE_HOST } from '@openliri/kernel';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { handleError } from '@openliri/infra/error';
import { sendError } from '../handler-utils';
// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * knowledge-routes.ts — dispatchKnowledgeRoutes
 *
 * 由 route-table.ts 拆分而来（FSZ-002 阶段二：注册式路由收敛，领域分发模块）。
 * 保持与拆分前完全一致的匹配顺序与 handler 调用。
 */

import type http from 'http';
import type { HandlerCtx } from '../handler-utils';
import {
  handleGetAgentModelBindings,
  handleGetOrchestrationHistory,
  handleGetOrchestrationSnapshot,
  handleGetSwarmStatus,
  handleOrchestrationStream,
  handleUpdateAgentModelBindings,
} from '../orchestration-handlers';
import {
  handleBatchDeleteKnowledge,
  handleBatchTagKnowledge,
  handleCloneKnowledgeBase,
  handleCreateKnowledge,
  handleCreateKnowledgeBase,
  handleDeleteKnowledge,
  handleDeleteKnowledgeBase,
  handleDuplicateKnowledgeBase,
  handleExportToNotebook,
  handleGetRawFiles,
  handleGetKnowledgeDoc,
  handleImportFromFile,
  handleKnowledgeCompile,
  handleKnowledgeCompileStatus,
  handleKnowledgeUpload,
  handleListKnowledge,
  handleListKnowledgeBases,
  handleSaveFromChat,
  handleSearchKnowledge,
  handleUpdateKnowledge,
  handleUpdateKnowledgeBase,
  handleUpdateKnowledgeDoc,
} from '../knowledge-handlers';
// 大文件拆分（spec file-size-debt-partition-plan §39）：维护类 handlers 外迁
import {
  handleExportKnowledge,
  handleKnowledgeHealth,
  handleListSnapshots,
  handleRestoreSnapshot,
  handleRestoreTrash,
  handleTrashKnowledge,
} from '../knowledge-maintenance-handlers';
import {
  handleBatchDeleteFAQ,
  handleCreateFAQ,
  handleDeleteFAQ,
  handleFAQCategories,
  handleImportFAQ,
  handleListFAQ,
  handleSearchFAQ,
  handleUpdateFAQ,
} from '../faq-handlers';
import {
  handleAddTeamMember,
  handleCreateTeam,
  handleDeleteTeam,
  handleGetTeam,
  handleListTeams,
  handleRemoveTeamMember,
  handleUpdateMemberRole,
  handleUpdateTeam,
} from '../team-handlers';

/**
 * 编排（orchestration / swarm / 模型绑定）段（P3-2，2026-11-16：由下方分发函数
 * **原样外移**，匹配顺序不变）。
 * @returns true 表示已匹配并处理
 */
async function dispatchOrchestrationRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  handlerCtx: HandlerCtx
): Promise<boolean> {
  const method = req.method || 'GET';
  // ---- Knowledge ----
  if (
    method === 'GET' &&
    url.match(/^\/v1\/workspaces\/(.+)\/items\/(.+)\/orchestration\/stream$/)
  ) {
    const match = url.match(
      /^\/v1\/workspaces\/(.+)\/items\/(.+)\/orchestration\/stream$/
    )!;
    await handleOrchestrationStream(handlerCtx, req, res, match[1], match[2]);
    return true;
  }
  if (
    method === 'GET' &&
    url.match(/^\/v1\/workspaces\/(.+)\/items\/(.+)\/orchestration\/history$/)
  ) {
    const match = url.match(
      /^\/v1\/workspaces\/(.+)\/items\/(.+)\/orchestration\/history$/
    )!;
    await handleGetOrchestrationHistory(
      handlerCtx,
      req,
      res,
      match[1],
      match[2]
    );
    return true;
  }
  if (
    method === 'GET' &&
    url.match(/^\/v1\/workspaces\/(.+)\/items\/(.+)\/orchestration$/)
  ) {
    const match = url.match(
      /^\/v1\/workspaces\/(.+)\/items\/(.+)\/orchestration$/
    )!;
    await handleGetOrchestrationSnapshot(
      handlerCtx,
      req,
      res,
      match[1],
      match[2]
    );
    return true;
  }
  if (method === 'GET' && url.match(/^\/v1\/workspaces\/(.+)\/swarm$/)) {
    const workspaceId = url.match(/^\/v1\/workspaces\/(.+)\/swarm$/)![1];
    await handleGetSwarmStatus(handlerCtx, req, res, workspaceId);
    return true;
  }
  if (
    method === 'GET' &&
    url.match(/^\/v1\/workspaces\/(.+)\/agent-model-bindings$/)
  ) {
    const workspaceId = url.match(
      /^\/v1\/workspaces\/(.+)\/agent-model-bindings$/
    )![1];
    await handleGetAgentModelBindings(handlerCtx, req, res, workspaceId);
    return true;
  }
  if (
    method === 'PUT' &&
    url.match(/^\/v1\/workspaces\/(.+)\/agent-model-bindings$/)
  ) {
    const workspaceId = url.match(
      /^\/v1\/workspaces\/(.+)\/agent-model-bindings$/
    )![1];
    await handleUpdateAgentModelBindings(handlerCtx, req, res, workspaceId);
    return true;
  }
  return false;
}

/**
 * 知识库集合与文档基础段（列表 / 单文档 / 原文预览 / 搜索 / 新增 / bases CRUD 与克隆）
 * （P3-2，2026-11-16：由下方分发函数**原样外移**，匹配顺序不变）。
 * @returns true 表示已匹配并处理
 */
async function dispatchKnowledgeCollectionRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string
): Promise<boolean> {
  const method = req.method || 'GET';
  // ---- Knowledge ----
  if (method === 'GET' && url === '/v1/knowledge') {
    await handleListKnowledge(req, res);
    return true;
  }
  // KB-DOC（2026-08-27）：单文档读取（编辑器/详情按需拉全文）
  if (method === 'GET' && url === '/v1/knowledge/doc') {
    await handleGetKnowledgeDoc(req, res);
    return true;
  }
  // F5：原文 raw 文件内嵌预览（PDF；iframe/#page=N）
  if (method === 'GET' && url.startsWith('/v1/knowledge/raw-preview')) {
    const { handleKnowledgeRawPreview } =
      await import('@modules/infrastructure/http/handlers/knowledge-handlers');
    await handleKnowledgeRawPreview(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/knowledge/search') {
    await handleSearchKnowledge(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/knowledge') {
    await handleCreateKnowledge(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/knowledge/bases') {
    await handleListKnowledgeBases(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/knowledge/bases') {
    await handleCreateKnowledgeBase(req, res);
    return true;
  }
  if (method === 'PUT' && url.match(/^\/v1\/knowledge\/bases\/(.+)$/)) {
    await handleUpdateKnowledgeBase(
      req,
      res,
      url.match(/^\/v1\/knowledge\/bases\/(.+)$/)![1]
    );
    return true;
  }
  if (method === 'DELETE' && url.match(/^\/v1\/knowledge\/bases\/(.+)$/)) {
    await handleDeleteKnowledgeBase(
      req,
      res,
      url.match(/^\/v1\/knowledge\/bases\/(.+)$/)![1]
    );
    return true;
  }
  if (method === 'POST' && url.match(/^\/v1\/knowledge\/bases\/(.+)\/clone$/)) {
    await handleCloneKnowledgeBase(
      req,
      res,
      url.match(/^\/v1\/knowledge\/bases\/(.+)\/clone$/)![1]
    );
    return true;
  }
  if (
    method === 'POST' &&
    url.match(/^\/v1\/knowledge\/bases\/(.+)\/duplicate$/)
  ) {
    await handleDuplicateKnowledgeBase(
      req,
      res,
      url.match(/^\/v1\/knowledge\/bases\/(.+)\/duplicate$/)![1]
    );
    return true;
  }
  return false;
}

/**
 * 知识管道段（入库 / 编译 / 血缘 / 原始文件 / 健康 / 配置 / 数据源 / 图谱）
 * （P3-2，2026-11-16：由下方分发函数**原样外移**，匹配顺序不变）。
 * @returns true 表示已匹配并处理
 */
async function dispatchKnowledgePipelineRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string
): Promise<boolean> {
  const method = req.method || 'GET';
  if (method === 'POST' && url === '/v1/knowledge/save-from-chat') {
    await handleSaveFromChat(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/knowledge/upload') {
    await handleKnowledgeUpload(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/knowledge/compile') {
    await handleKnowledgeCompile(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/knowledge/compile-status') {
    await handleKnowledgeCompileStatus(req, res);
    return true;
  }
  // R6：血缘反查（doc ↔ 产物双向）
  if (method === 'GET' && url === '/v1/knowledge/lineage') {
    const { handleKnowledgeLineage } =
      await import('@modules/infrastructure/http/handlers/knowledge-handlers');
    await handleKnowledgeLineage(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/knowledge/raw-files') {
    await handleGetRawFiles(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/knowledge/health') {
    await handleKnowledgeHealth(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/knowledge/config') {
    const { handleGetKnowledgeConfig } =
      await import('@modules/infrastructure/http/handlers/knowledge-maintenance-handlers');
    await handleGetKnowledgeConfig(req, res);
    return true;
  }
  if (method === 'PUT' && url === '/v1/knowledge/config') {
    const { handleUpdateKnowledgeConfig } =
      await import('@modules/infrastructure/http/handlers/knowledge-maintenance-handlers');
    await handleUpdateKnowledgeConfig(req, res);
    return true;
  }
  // 数据源管理
  if (url.startsWith('/v1/knowledge/datasources')) {
    const {
      handleListDataSources,
      handleCreateDataSource,
      handleDeleteDataSource,
      handleSyncDataSource,
    } =
      await import('@modules/infrastructure/http/handlers/datasource-handlers');
    if (method === 'GET' && url === '/v1/knowledge/datasources') {
      await handleListDataSources(req, res);
    } else if (method === 'POST' && url === '/v1/knowledge/datasources') {
      await handleCreateDataSource(req, res);
    } else if (method === 'DELETE') {
      await handleDeleteDataSource(req, res);
    } else if (method === 'POST' && url.endsWith('/sync')) {
      await handleSyncDataSource(req, res);
    } else {
      res.writeHead(405);
      res.end('Method not allowed');
    }
    return true;
  }
  if (method === 'GET' && url.startsWith('/v1/knowledge/graph')) {
    if (
      url === '/v1/knowledge/graph/edges' ||
      url.startsWith('/v1/knowledge/graph/edges?')
    ) {
      await handleListGraphEdges(req, res);
    } else {
      await handleGraphStats(req, res);
    }
    return true;
  }
  return false;
}

/**
 * 知识快照 / 回收站 / 导出导入 / 批处理段（P3-2，2026-11-16：由下方分发函数**原样外移**，
 * 匹配顺序不变 —— 回收站精确 POST 仍在 startsWith 的 GET/DELETE 之前）。
 * @returns true 表示已匹配并处理
 */
async function dispatchKnowledgeSnapshotRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string
): Promise<boolean> {
  const method = req.method || 'GET';
  if (method === 'GET' && url.startsWith('/v1/knowledge/snapshots')) {
    await handleListSnapshots(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/knowledge/restore') {
    await handleRestoreSnapshot(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/knowledge/trash') {
    await handleTrashKnowledge(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/knowledge/restore-trash') {
    await handleRestoreTrash(req, res);
    return true;
  }
  // P2#18：回收站查看/永久删除
  if (method === 'GET' && url.startsWith('/v1/knowledge/trash')) {
    const { handleListKnowledgeTrash } =
      await import('@modules/infrastructure/http/handlers/knowledge-maintenance-handlers');
    await handleListKnowledgeTrash(req, res);
    return true;
  }
  if (method === 'DELETE' && url.startsWith('/v1/knowledge/trash')) {
    const { handlePurgeKnowledgeTrash } =
      await import('@modules/infrastructure/http/handlers/knowledge-maintenance-handlers');
    await handlePurgeKnowledgeTrash(req, res);
    return true;
  }
  if (method === 'GET' && url.startsWith('/v1/knowledge/export')) {
    await handleExportKnowledge(req, res);
    return true;
  }
  if (method === 'PUT' && url === '/v1/knowledge/docs') {
    await handleUpdateKnowledgeDoc(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/knowledge/export-to-notebook') {
    await handleExportToNotebook(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/knowledge/import-from-file') {
    await handleImportFromFile(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/knowledge/ingest') {
    await handleImportFromFile(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/knowledge/batch-delete') {
    await handleBatchDeleteKnowledge(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/knowledge/batch-tag') {
    await handleBatchTagKnowledge(req, res);
    return true;
  }
  return false;
}

/**
 * FAQ 段（P3-2，2026-11-16：由下方分发函数**原样外移**，匹配顺序不变）。
 * @returns true 表示已匹配并处理
 */
async function dispatchFaqRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string
): Promise<boolean> {
  const method = req.method || 'GET';
  // ---- FAQ ----
  if (
    method === 'GET' &&
    url.match(/^\/v1\/knowledge\/([^/]+)\/faq\/categories$/)
  ) {
    await handleFAQCategories(req, res);
    return true;
  }
  if (method === 'GET' && url.match(/^\/v1\/knowledge\/([^/]+)\/faq\/search/)) {
    await handleSearchFAQ(req, res);
    return true;
  }
  if (method === 'GET' && url.match(/^\/v1\/knowledge\/([^/]+)\/faq$/)) {
    await handleListFAQ(req, res);
    return true;
  }
  if (
    method === 'POST' &&
    url.match(/^\/v1\/knowledge\/([^/]+)\/faq\/import$/)
  ) {
    await handleImportFAQ(req, res);
    return true;
  }
  if (
    method === 'POST' &&
    url.match(/^\/v1\/knowledge\/([^/]+)\/faq\/batch-delete$/)
  ) {
    await handleBatchDeleteFAQ(req, res);
    return true;
  }
  if (method === 'POST' && url.match(/^\/v1\/knowledge\/([^/]+)\/faq$/)) {
    await handleCreateFAQ(req, res);
    return true;
  }
  if (
    method === 'PUT' &&
    url.match(/^\/v1\/knowledge\/([^/]+)\/faq\/([^/]+)$/)
  ) {
    await handleUpdateFAQ(req, res);
    return true;
  }
  if (
    method === 'DELETE' &&
    url.match(/^\/v1\/knowledge\/([^/]+)\/faq\/([^/]+)$/)
  ) {
    await handleDeleteFAQ(req, res);
    return true;
  }
  return false;
}

/**
 * 知识通用写段（带负向预查的 PUT / DELETE）（P3-2，2026-11-16：由下方分发函数
 * **原样外移**，匹配顺序不变 —— 仍在 bases / docs 具体路由之后）。
 * @returns true 表示已匹配并处理
 */
async function dispatchKnowledgeGenericRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string
): Promise<boolean> {
  const method = req.method || 'GET';
  // ---- Knowledge (generic) ----
  if (method === 'PUT' && url.match(/^\/v1\/knowledge\/(?!bases|docs)(.+)$/)) {
    await handleUpdateKnowledge(
      req,
      res,
      url.match(/^\/v1\/knowledge\/(?!bases|docs)(.+)$/)![1]
    );
    return true;
  }
  if (method === 'DELETE' && url.match(/^\/v1\/knowledge\/(?!bases)(.+)$/)) {
    await handleDeleteKnowledge(
      req,
      res,
      url.match(/^\/v1\/knowledge\/(?!bases)(.+)$/)![1]
    );
    return true;
  }
  return false;
}

/**
 * 团队（teams）段（P3-2，2026-11-16：由下方分发函数**原样外移**，匹配顺序不变）。
 * @returns true 表示已匹配并处理
 */
async function dispatchTeamRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  handlerCtx: HandlerCtx
): Promise<boolean> {
  const method = req.method || 'GET';
  // ---- Teams ----
  if (method === 'GET' && url.match(/^\/v1\/workspaces\/(.+)\/teams$/)) {
    const workspaceId = url.match(/^\/v1\/workspaces\/(.+)\/teams$/)![1];
    await handleListTeams(handlerCtx, req, res, workspaceId);
    return true;
  }
  if (method === 'POST' && url.match(/^\/v1\/workspaces\/(.+)\/teams$/)) {
    const workspaceId = url.match(/^\/v1\/workspaces\/(.+)\/teams$/)![1];
    await handleCreateTeam(handlerCtx, req, res, workspaceId);
    return true;
  }
  if (
    method === 'GET' &&
    url.match(/^\/v1\/workspaces\/(.+)\/teams\/([^/]+)$/)
  ) {
    const match = url.match(/^\/v1\/workspaces\/(.+)\/teams\/([^/]+)$/)!;
    await handleGetTeam(handlerCtx, req, res, match[1], match[2]);
    return true;
  }
  if (
    method === 'PUT' &&
    url.match(/^\/v1\/workspaces\/(.+)\/teams\/([^/]+)$/)
  ) {
    const match = url.match(/^\/v1\/workspaces\/(.+)\/teams\/([^/]+)$/)!;
    await handleUpdateTeam(handlerCtx, req, res, match[1], match[2]);
    return true;
  }
  if (
    method === 'DELETE' &&
    url.match(/^\/v1\/workspaces\/(.+)\/teams\/([^/]+)$/)
  ) {
    const match = url.match(/^\/v1\/workspaces\/(.+)\/teams\/([^/]+)$/)!;
    await handleDeleteTeam(handlerCtx, req, res, match[1], match[2]);
    return true;
  }
  if (
    method === 'POST' &&
    url.match(/^\/v1\/workspaces\/(.+)\/teams\/([^/]+)\/members$/)
  ) {
    const match = url.match(
      /^\/v1\/workspaces\/(.+)\/teams\/([^/]+)\/members$/
    )!;
    await handleAddTeamMember(handlerCtx, req, res, match[1], match[2]);
    return true;
  }
  if (
    method === 'DELETE' &&
    url.match(/^\/v1\/workspaces\/(.+)\/teams\/([^/]+)\/members\/([^/]+)$/)
  ) {
    const match = url.match(
      /^\/v1\/workspaces\/(.+)\/teams\/([^/]+)\/members\/([^/]+)$/
    )!;
    await handleRemoveTeamMember(
      handlerCtx,
      req,
      res,
      match[1],
      match[2],
      match[3]
    );
    return true;
  }
  if (
    method === 'PUT' &&
    url.match(
      /^\/v1\/workspaces\/(.+)\/teams\/([^/]+)\/members\/([^/]+)\/role$/
    )
  ) {
    const match = url.match(
      /^\/v1\/workspaces\/(.+)\/teams\/([^/]+)\/members\/([^/]+)\/role$/
    )!;
    await handleUpdateMemberRole(
      handlerCtx,
      req,
      res,
      match[1],
      match[2],
      match[3]
    );
    return true;
  }
  return false;
}

// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * graph-handlers.ts — 知识图谱 HTTP 处理器
 *
 * 端点：
 *   GET  /v1/knowledge/graph/edges?domain=&limit= → 查询边列表
 *   GET  /v1/knowledge/graph/stats → 图统计信息
 */

// C1（2026-09-30 D-95，`knowledge` 域 P1）：改经服务层端口

/** GET /v1/knowledge/graph/edges?domain=&limit=&entityId=&type= */
export async function handleListGraphEdges(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const url = new URL(
      req.url!,
      `http://${req.headers.host ?? LOCAL_SERVICE_HOST}`
    );
    const domain = url.searchParams.get('domain') ?? undefined;
    const entityId = url.searchParams.get('entityId') ?? undefined;
    const type = url.searchParams.get('type') ?? undefined;
    const limit = parseInt(url.searchParams.get('limit') ?? '200', 10);

    // `new KnowledgeGraph()` + `init()` 已内聚到端口实现
    const port = await getCoreAPI().getKnowledgeOpsPort();
    const edges = await port.queryKnowledgeGraphEdges({
      domain,
      entityId,
      type,
      limit,
    });
    const stats = await port.getKnowledgeGraphStats();

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        edges,
        stats: {
          totalEdges: stats.totalEdges,
          byType: stats.byType,
          totalEntities: stats.totalEntities,
        },
      })
    );
  } catch (err) {
    await handleError(err, {
      module: 'infra:handler:graph',
      action: 'list_edges',
    });
    sendError(res, (err as Error).message, 500);
  }
}

/** GET /v1/knowledge/graph/stats */
export async function handleGraphStats(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const stats = await (
      await getCoreAPI().getKnowledgeOpsPort()
    ).getKnowledgeGraphStats();

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(stats));
  } catch (err) {
    await handleError(err, { module: 'infra:handler:graph', action: 'stats' });
    sendError(res, (err as Error).message, 500);
  }
}

/**
 * dispatchKnowledgeRoutes — knowledge-routes 领域路由分发
 * @returns true 表示已匹配并处理，false 表示未匹配
 */
export async function dispatchKnowledgeRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  broadcastEvent: (event: string, data: unknown) => void,
  handlerCtx: HandlerCtx
): Promise<boolean> {
  // P3-2（2026-11-16）：各分段原样外移；调用顺序与匹配顺序一致
  if (await dispatchOrchestrationRoutes(req, res, url, handlerCtx)) return true;
  if (await dispatchKnowledgeCollectionRoutes(req, res, url)) return true;
  if (await dispatchKnowledgePipelineRoutes(req, res, url)) return true;
  if (await dispatchKnowledgeSnapshotRoutes(req, res, url)) return true;
  if (await dispatchFaqRoutes(req, res, url)) return true;
  if (await dispatchKnowledgeGenericRoutes(req, res, url)) return true;
  if (await dispatchTeamRoutes(req, res, url, handlerCtx)) return true;
  return false;
}
