/**
 * knowledge-handlers.ts — 知识库相关 HTTP 处理器（从 LocalHTTPService 提取）
 */

import type http from 'http';
import { sendError, readRequestBody, broadcastEvent } from './handler-utils';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import {
  publishKnowledgeChanged,
  assertDocPathWithin,
} from './knowledgeHandlerSupport';
export {
  assertDocPathWithin,
  publishKnowledgeChanged,
} from './knowledgeHandlerSupport';
export {
  handleListKnowledge,
  handleGetKnowledgeDoc,
  handleSearchKnowledge,
  handleKnowledgeRawPreview,
  handleCreateKnowledge,
  handleUpdateKnowledge,
  handleDeleteKnowledge,
} from './knowledgeCrudHandlers';
export {
  handleListKnowledgeBases,
  handleCreateKnowledgeBase,
  handleUpdateKnowledgeBase,
  handleDeleteKnowledgeBase,
  handleCloneKnowledgeBase,
  handleDuplicateKnowledgeBase,
  handleSaveFromChat,
  handleKnowledgeUpload,
  handleKnowledgeCompile,
  handleKnowledgeCompileStatus,
  handleKnowledgeLineage,
} from './knowledgeBaseHandlers';
export {
  handleGetRawFiles,
  handleExportToNotebook,
  handleImportFromFile,
  handleUpdateKnowledgeDoc,
} from './knowledgeDocHandlers';

export async function handleBatchDeleteKnowledge(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    const { ids } = JSON.parse(body);

    if (!Array.isArray(ids) || ids.length === 0) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'ids array is required' } }));
      return;
    }

    const { unlink } = await import('fs/promises');
    const { existsSync } = await import('fs');

    const kops = await getCoreAPI().getKnowledgeOpsPort();
    const knowledgeRoot = await kops.getDefaultKnowledgeRoot();

    let deleted = 0;
    const deletedPaths: string[] = [];
    for (const id of ids) {
      // KB-DOC（2026-08-27）：ids 来自请求体，防 ../ 逃逸根目录批量删除
      const filePath = await assertDocPathWithin(knowledgeRoot, id);
      if (existsSync(filePath)) {
        await unlink(filePath);
        deleted++;
        deletedPaths.push(filePath);
      }
    }

    await getCoreAPI().clearKnowledgeDocsCache();
    // KB-P2-11（2026-08-27）：批量删除广播事件，多窗口/托盘场景同步；
    // KB-SEM：同步发布 knowledge:changed 驱动语义索引清理
    for (const id of ids) {
      broadcastEvent('knowledge:deleted', { id });
    }
    for (const p of deletedPaths) {
      publishKnowledgeChanged('deleted', p);
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ deleted }));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 处理批量添加标签请求 POST /v1/knowledge/batch-tag
 *
 * 请求体: { ids: string[], tags: string[] }
 * 为多个知识文档批量添加标签
 */
export async function handleBatchTagKnowledge(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    const { ids, tags } = JSON.parse(body);

    if (!Array.isArray(ids) || ids.length === 0) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'ids array is required' } }));
      return;
    }

    if (!Array.isArray(tags) || tags.length === 0) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'tags array is required' } }));
      return;
    }

    const { readFile, writeFile } = await import('fs/promises');
    const { existsSync } = await import('fs');

    const kops = await getCoreAPI().getKnowledgeOpsPort();
    const knowledgeRoot = await kops.getDefaultKnowledgeRoot();

    let updated = 0;
    const updatedPaths: string[] = [];
    for (const id of ids) {
      // KB-DOC（2026-08-27）：ids 来自请求体，防 ../ 逃逸根目录批量打标签
      const filePath = await assertDocPathWithin(knowledgeRoot, id);
      if (!existsSync(filePath)) continue;

      const content = await readFile(filePath, 'utf-8');
      const lines = content.split('\n');

      if (lines[0]?.trim() !== '---') continue;

      const endIdx = lines.indexOf('---', 1);
      if (endIdx === -1) continue;

      const fmLines = lines.slice(1, endIdx);

      const existingTagLine = fmLines.find((l) => l.startsWith('tags:'));
      const existingTags: string[] = [];

      if (existingTagLine) {
        // KB-BT（2026-08-27）：改用公共 parseTags 解析现有 tags，收敛第三处手写正则
        const existingVal = existingTagLine
          .split(':')
          .slice(1)
          .join(':')
          .trim();
        existingTags.push(...(await kops.parseKnowledgeTags(existingVal)));
      }

      const mergedTags = [...new Set([...existingTags, ...tags])];
      const tagStr = mergedTags.map((t) => `"${t}"`).join(', ');

      // KB-BT（2026-08-27）：批量打标签同步刷新 updated_at（与 update-doc 分支
      // KB-P1-6 一致，旧文件 updatedAt: ISO 一并收敛为数字格式）
      const newFmLines = (
        existingTagLine
          ? fmLines.map((l) =>
              l.startsWith('tags:') ? `tags: [${tagStr}]` : l
            )
          : [...fmLines, `tags: [${tagStr}]`]
      ).filter(
        (l) => !l.startsWith('updated_at:') && !l.startsWith('updatedAt:')
      );
      newFmLines.push(`updated_at: ${Date.now()}`);

      const newContent = [
        '---',
        ...newFmLines,
        '---',
        ...lines.slice(endIdx + 1),
      ].join('\n');

      await writeFile(filePath, newContent, 'utf-8');
      updated++;
      updatedPaths.push(filePath);
    }

    await getCoreAPI().clearKnowledgeDocsCache();
    // KB-P2-11（2026-08-27）：批量标签更新广播事件，多窗口/托盘场景同步；
    // KB-SEM：同步发布 knowledge:changed 驱动语义索引增量更新
    for (const id of ids) {
      broadcastEvent('knowledge:updated', { id });
    }
    for (const p of updatedPaths) {
      publishKnowledgeChanged('updated', p);
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ updated }));
  } catch (err) {
    sendError(res, err);
  }
}

// 维护类 handlers（健康巡检 / 快照与恢复 / 回收站 / ZIP 导出 / 知识库配置）已外迁
// `./knowledge-maintenance-handlers.ts`（大文件拆分 spec file-size-debt-partition-plan §39）。
// 该模块单向 import 本文件的 `assertDocPathWithin` / `publishKnowledgeChanged`（无循环）。

// （快照 & 恢复 handlers 已外迁 knowledge-maintenance-handlers.ts，spec §39）

// （回收站 handlers（移入/恢复/列表/永久删除）已外迁 knowledge-maintenance-handlers.ts，spec §39）

// （ZIP 导出 handler 已外迁 knowledge-maintenance-handlers.ts，spec §39）

// （知识库配置 handlers 已外迁 knowledge-maintenance-handlers.ts，spec §39）
