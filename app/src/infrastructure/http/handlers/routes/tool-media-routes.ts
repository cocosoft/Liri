import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { handleError } from '@openliri/infra/error';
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
 * tool-media-routes.ts — dispatchToolMediaRoutes
 *
 * 由 route-table.ts 拆分而来（FSZ-002 阶段二：注册式路由收敛，领域分发模块）。
 * 保持与拆分前完全一致的匹配顺序与 handler 调用。
 */

import type http from 'http';
import type { HandlerCtx } from '../handler-utils';
import {
  handleExecuteTool,
  handleGetToolVisibility,
  handleListTools,
} from '../tools-handlers';
import {
  handleImageDelete,
  handleImageList,
  handleImageMetadata,
  handleImageStatic,
  handleImageUpload,
} from '../image-handlers';
import {
  handleVideoBySourceImage,
  handleVideoDelete,
  handleVideoExtractAudio,
  handleVideoList,
  handleVideoMetadata,
  handleVideoStatic,
  handleVideoThumbnail,
} from '../video-handlers';
import { handleAudioStatic } from '../audio-handlers';
import { handleVideoTasks } from '../video-task-handlers';

/**
 * dispatchToolMediaRoutes — tool-media-routes 领域路由分发
 * @returns true 表示已匹配并处理，false 表示未匹配
 */
export async function dispatchToolMediaRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  broadcastEvent: (event: string, data: unknown) => void,
  handlerCtx: HandlerCtx
): Promise<boolean> {
  const method = req.method || 'GET';
  // ---- Tools ----
  // P1（2026-10-16）：可见性报表 —— 必须置于 `/v1/tools` 精确匹配**之前**（`===` 本不会吞，
  // 但顺序明确可防后续把此处改成 `startsWith` 时静默劫持）。
  if (method === 'GET' && url === '/v1/tools/visibility') {
    await handleGetToolVisibility(handlerCtx, req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/tools') {
    await handleListTools(handlerCtx, req, res);
    return true;
  }
  if (method === 'POST' && url.match(/^\/v1\/tools\/(.+)\/execute$/)) {
    // 2026-12-02（治理复核）：工具名可能含命名空间冒号（如 `workflow:run-template`）。
    // 客户端/外部集成若按标准 `encodeURIComponent` 编码为 `%3A`，此前未解码 ⇒ 注册表查不到
    // （实测 `workflow%3Arun-template` ⇒ not found）。此处统一解码。
    const rawToolName = url.match(/^\/v1\/tools\/(.+)\/execute$/)![1];
    const toolName = decodeURIComponent(rawToolName);
    await handleExecuteTool(handlerCtx, req, res, toolName);
    return true;
  }

  // ---- Images ----
  if (method === 'GET' && url === '/v1/images/list') {
    await handleImageList(handlerCtx, req, res);
    return true;
  }
  if (method === 'GET' && url.startsWith('/v1/images/metadata')) {
    await handleImageMetadata(handlerCtx, req, res);
    return true;
  }
  // N-2 附带修复：HEAD 与 GET 同状态码、同响应头、无 body（同 videos/static 的问题，
  // 原仅匹配 GET → HEAD 落到 route-table 兜底 404）。
  if (
    (method === 'GET' || method === 'HEAD') &&
    url.startsWith('/v1/images/static/')
  ) {
    const filePath = url.slice('/v1/images/static/'.length);
    await handleImageStatic(handlerCtx, req, res, decodeURIComponent(filePath));
    return true;
  }
  if (method === 'POST' && url === '/v1/images/upload') {
    await handleImageUpload(handlerCtx, req, res);
    return true;
  }
  if (method === 'DELETE' && url.startsWith('/v1/images/delete')) {
    await handleImageDelete(handlerCtx, req, res);
    return true;
  }

  // ---- Videos ----
  if (method === 'GET' && url === '/v1/videos/list') {
    await handleVideoList(handlerCtx, req, res);
    return true;
  }
  if (method === 'GET' && url.startsWith('/v1/videos/metadata')) {
    await handleVideoMetadata(handlerCtx, req, res);
    return true;
  }
  if (method === 'GET' && url.startsWith('/v1/videos/by-source-image')) {
    await handleVideoBySourceImage(handlerCtx, req, res);
    return true;
  }
  if (method === 'GET' && url.startsWith('/v1/videos/thumbnail')) {
    await handleVideoThumbnail(handlerCtx, req, res);
    return true;
  }
  // N-2 附带修复：HTTP 规范要求 GET 可用之处 HEAD 亦须可用（同状态码、同响应头、无 body）。
  // 原实现只匹配 GET，HEAD 落到 route-table 兜底 → 直连 404（经 Vite 代理表现为 500）。
  // Node 的 ServerResponse 对 HEAD 请求自动丢弃 body，故此处放行即可，无需改 handler。
  if (
    (method === 'GET' || method === 'HEAD') &&
    url.startsWith('/v1/videos/static/')
  ) {
    const filePath = url.slice('/v1/videos/static/'.length);
    await handleVideoStatic(handlerCtx, req, res, decodeURIComponent(filePath));
    return true;
  }
  if (method === 'DELETE' && url.startsWith('/v1/videos/delete')) {
    await handleVideoDelete(handlerCtx, req, res);
    return true;
  }
  if (method === 'POST' && url.startsWith('/v1/videos/extract-audio')) {
    await handleVideoExtractAudio(handlerCtx, req, res);
    return true;
  }

  // ---- Audio ----
  // N-2 附带修复：HEAD 与 GET 同状态码、同响应头、无 body（同上）
  if (
    (method === 'GET' || method === 'HEAD') &&
    url.startsWith('/v1/audio/static/')
  ) {
    const filePath = url.slice('/v1/audio/static/'.length);
    await handleAudioStatic(handlerCtx, req, res, decodeURIComponent(filePath));
    return true;
  }

  // ---- Media ----
  // BUG-1 修复：原 `url.startsWith('/v1/media')` 泛匹配会劫持 /v1/media/subtitle（字幕
  // 生成/下载，正确 handler 在 auth-access-routes，分发顺序在其之前导致死代码）。
  // handleMedia 仅处理 /v1/media/templates*，改为精确前缀匹配，其余放行到后续路由。
  if (url.startsWith('/v1/media/templates')) {
    await handleMedia(handlerCtx, req, res);
    return true;
  }

  // ---- Video Tasks (async) ----
  if (url.startsWith('/v1/video/tasks')) {
    await handleVideoTasks(handlerCtx, req, res);
    return true;
  }
  return false;
}

/**
 * MediaHandlers — Phase 2 媒体 API
 *
 * 端点：
 *   GET /v1/media/templates    — 模板预设列表
 *
 * 注意：统一媒体列表 (/v1/media) 由前端分别调 /v1/images/list + /v1/videos/list 合并，
 *       无需后端单独端点，减少复杂度。
 */

// 2026-10-01 D-192（tools 域取用面收敛）：原**静态** `@modules/tools` 取 `getMediaTemplates`
// ⇒ `infrastructure -> app` 倒挂。改经 **service 侧端口**（`getCoreAPI().getToolsPort()`）取用
// —— 同 `file-upload-handlers.ts:29` 的既有做法（service -> service 合法）。

/** 发送 JSON 响应 */
function json(res: http.ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(JSON.stringify(data));
}

/**
 * GET /v1/media/templates
 * 返回所有启用的模板预设（对标 Grok 模板轮播）
 */
async function handleMediaTemplates(
  _ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const tm = await getCoreAPI().getToolsPort();
    const templates = await tm.listMediaTemplates();

    json(res, 200, {
      templates: templates.map((t) => ({
        id: t.templateId,
        name: t.name,
        type: t.type,
        category: t.category,
        thumbnailUrl: t.thumbnailUrl || null,
        promptTemplate: t.promptTemplate || null,
        requiresImage: t.requiresImage,
        sortOrder: t.sortOrder,
      })),
    });
  } catch (e) {
    await handleError(e, { module: 'api:media', action: 'templates' });
    json(res, 500, { error: String(e) });
  }
}

/**
 * Media API 路由分发
 */
export async function handleMedia(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const url = req.url || '/';
  const method = (req.method || 'GET').toUpperCase();

  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    res.end();
    return;
  }

  if (url === '/v1/media/templates' && method === 'GET') {
    return handleMediaTemplates(ctx, req, res);
  }

  json(res, 404, { error: 'Not found' });
}
