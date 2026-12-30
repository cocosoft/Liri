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
 * Translate 子域 REST API 处理器
 *
 * 路由前缀: /v1/translate
 */

import type http from 'http';
import { LOCAL_REQUEST_BASE_URL } from '@openliri/kernel';
import { handleError, AppError } from '@openliri/infra/error';
import { parseBody, sendJson, sendError } from './utils.js';

/** issue #2239：翻译业务错误 → HTTP 状态/机器码映射（与媒体字幕翻译口径一致） */
function mapTranslateError(
  err: unknown,
  fallback: string
): {
  status: number;
  code: string;
  message: string;
  details?: Record<string, unknown>;
} {
  const code =
    (err instanceof AppError
      ? (err as AppError & { code?: string }).code
      : (err as { code?: string } | null)?.code) ?? 'TRANSLATION_FAILED';
  const message = err instanceof Error && err.message ? err.message : fallback;
  const context = (err as { context?: Record<string, unknown> } | null)
    ?.context;
  if (code === 'DAILY_BUDGET_EXCEEDED') {
    return {
      status: 429,
      code,
      message,
      ...(context ? { details: context } : {}),
    };
  }
  if (code === 'TRANSLATION_NO_MODEL' || code === 'TRANSLATION_NO_PROVIDER') {
    return { status: 503, code, message };
  }
  if (
    code === 'TRANSLATION_PROVIDER_ERROR' ||
    code === 'TRANSLATION_REFUSED' ||
    code === 'TRANSLATION_EMPTY'
  ) {
    return { status: 502, code, message };
  }
  const category = String(
    (err as { category?: unknown } | null)?.category ?? ''
  ).toLowerCase();
  if (
    category.includes('valid') ||
    /INVALID|VALIDATION|BAD_REQUEST/.test(code)
  ) {
    return { status: 400, code, message };
  }
  return { status: 500, code, message };
}

function sendTranslateError(
  res: http.ServerResponse,
  err: unknown,
  fallback: string
): void {
  const mapped = mapTranslateError(err, fallback);
  res.writeHead(mapped.status, { 'Content-Type': 'application/json' });
  res.end(
    JSON.stringify({
      error: {
        code: mapped.code,
        message: mapped.message,
        ...(mapped.details ? { details: mapped.details } : {}),
      },
    })
  );
}

function validateTranslateLanguages(body: {
  sourceLang?: unknown;
  targetLang?: unknown;
}):
  | { ok: true; sourceLang: string; targetLang: string }
  | { ok: false; error: string } {
  if (typeof body.targetLang !== 'string' || !body.targetLang.trim()) {
    return { ok: false, error: 'targetLang 不能为空' };
  }
  if (
    body.sourceLang !== undefined &&
    body.sourceLang !== null &&
    typeof body.sourceLang !== 'string'
  ) {
    return { ok: false, error: 'sourceLang 必须为字符串' };
  }
  const source =
    typeof body.sourceLang === 'string' ? body.sourceLang.trim() : '';
  return {
    ok: true,
    sourceLang: source || 'auto',
    targetLang: body.targetLang.trim(),
  };
}

export async function handleTranslateAlternatives(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  _match: RegExpMatchArray | null
): Promise<void> {
  try {
    const body = (await parseBody(req)) as {
      word?: string;
      sourceLang?: string;
      targetLang?: string;
      context?: string;
    };

    if (!body.word || typeof body.word !== 'string' || !body.word.trim()) {
      sendError(res, 'word 不能为空', 400);
      return;
    }
    const langs = validateTranslateLanguages(body);
    if (!langs.ok) {
      sendError(res, langs.error, 400);
      return;
    }

    const { translationService } =
      await import('../translation/TranslationService.js');
    await translationService.initialize();

    const result = await translationService.getAlternatives({
      word: body.word.trim(),
      sourceLang: langs.sourceLang,
      targetLang: langs.targetLang,
      context: body.context,
    });

    sendJson(res, { data: result });
  } catch (err) {
    await handleError(err, {
      module: 'ai:translation',
      action: 'alternatives',
    });
    sendTranslateError(res, err, '备选翻译查询失败');
  }
}

/**
 * POST /v1/translate — 翻译文本（非流式）
 */
export async function handleTranslate(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  _match: RegExpMatchArray | null
): Promise<void> {
  try {
    const body = (await parseBody(req)) as {
      text?: string;
      sourceLang?: string;
      targetLang?: string;
      model?: string;
    };

    if (!body.text || typeof body.text !== 'string' || !body.text.trim()) {
      sendError(res, 'text 不能为空', 400);
      return;
    }
    const langs = validateTranslateLanguages(body);
    if (!langs.ok) {
      sendError(res, langs.error, 400);
      return;
    }

    const { translationService } =
      await import('../translation/TranslationService.js');
    await translationService.initialize();

    const result = await translationService.translate({
      text: body.text.trim(),
      sourceLang: langs.sourceLang,
      targetLang: langs.targetLang,
      model: body.model,
    });

    sendJson(res, { data: result });
  } catch (err) {
    await handleError(err, {
      module: 'ai:translation',
      action: 'translate',
    });
    sendTranslateError(res, err, '翻译失败');
  }
}

/**
 * GET /v1/translate/history — 查询翻译历史（分页）
 */
export async function handleTranslateHistory(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  _match: RegExpMatchArray | null
): Promise<void> {
  try {
    const url = new URL(req.url || '/', LOCAL_REQUEST_BASE_URL);
    const page = parseInt(url.searchParams.get('page') || '1');
    const pageSize = parseInt(url.searchParams.get('pageSize') || '20');
    const sourceLang = url.searchParams.get('sourceLang') || undefined;
    const targetLang = url.searchParams.get('targetLang') || undefined;
    const search = url.searchParams.get('search') || undefined;
    const starred = url.searchParams.has('starred')
      ? url.searchParams.get('starred') === 'true'
      : undefined;

    const { TranslateHistoryStore } =
      await import('../translation/TranslateHistoryStore.js');
    const store = TranslateHistoryStore.getInstance();
    await store.initialize();

    const result = await store.query({
      page,
      pageSize,
      sourceLang,
      targetLang,
      search,
      starred,
    });
    sendJson(res, { data: result });
  } catch (err) {
    await handleError(err, {
      module: 'ai:translation',
      action: 'history',
    });
    sendError(res, `获取翻译历史失败: ${(err as Error).message}`, 500);
  }
}

/**
 * POST /v1/translate/history/:id/star — 切换收藏状态
 */
export async function handleTranslateStar(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  match: RegExpMatchArray | null
): Promise<void> {
  try {
    const id = match?.[1];
    if (!id) {
      sendError(res, 'id 不能为空', 400);
      return;
    }

    const { TranslateHistoryStore } =
      await import('../translation/TranslateHistoryStore.js');
    const store = TranslateHistoryStore.getInstance();
    await store.initialize();

    const starred = await store.toggleStar(id);
    sendJson(res, { data: { starred } });
  } catch (err) {
    const errorCode =
      (err as { code?: string }).code ??
      (err as { errorCode?: string }).errorCode;
    if (
      err instanceof AppError &&
      errorCode === 'TRANSLATE_HISTORY_NOT_FOUND'
    ) {
      sendError(res, (err as Error).message, 404);
      return;
    }
    await handleError(err, { module: 'ai:translation', action: 'star' });
    sendError(res, `切换收藏失败: ${(err as Error).message}`, 500);
  }
}

/**
 * POST /v1/translate/history/delete — 批量删除翻译历史
 */
export async function handleTranslateDelete(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  _match: RegExpMatchArray | null
): Promise<void> {
  try {
    const body = (await parseBody(req)) as { ids?: unknown };
    if (
      !Array.isArray(body.ids) ||
      body.ids.length === 0 ||
      !body.ids.every(
        (id): id is string => typeof id === 'string' && id.trim().length > 0
      )
    ) {
      sendError(res, 'ids 必须为非空字符串数组', 400);
      return;
    }
    const ids = body.ids.map((id) => id.trim());

    const { TranslateHistoryStore } =
      await import('../translation/TranslateHistoryStore.js');
    const store = TranslateHistoryStore.getInstance();
    await store.initialize();

    const deleted = await store.deleteByIds(ids);
    sendJson(res, { data: { deleted } });
  } catch (err) {
    await handleError(err, { module: 'ai:translation', action: 'delete' });
    sendError(res, `批量删除失败: ${(err as Error).message}`, 500);
  }
}

/**
 * GET /v1/translate/history/export — 导出翻译历史为 JSON
 */
export async function handleTranslateExport(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  _match: RegExpMatchArray | null
): Promise<void> {
  try {
    const url = new URL(req.url || '/', LOCAL_REQUEST_BASE_URL);
    const sourceLang = url.searchParams.get('sourceLang') || undefined;
    const targetLang = url.searchParams.get('targetLang') || undefined;

    const { TranslateHistoryStore } =
      await import('../translation/TranslateHistoryStore.js');
    const store = TranslateHistoryStore.getInstance();
    await store.initialize();

    // query() 单页上限 100；导出需按页拉取全部记录，避免静默截断
    const pageSize = 100;
    const first = await store.query({
      page: 1,
      pageSize,
      sourceLang,
      targetLang,
    });
    const records = [...first.records];
    let page = 2;
    while (records.length < first.total) {
      const next = await store.query({
        page,
        pageSize,
        sourceLang,
        targetLang,
      });
      if (next.records.length === 0) break;
      records.push(...next.records);
      page++;
    }
    sendJson(res, { data: records });
  } catch (err) {
    await handleError(err, { module: 'ai:translation', action: 'export' });
    sendError(res, `导出失败: ${(err as Error).message}`, 500);
  }
}

/**
 * POST /v1/translate/stream — 流式翻译（SSE）
 */
export async function handleTranslateStream(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  _match: RegExpMatchArray | null
): Promise<void> {
  let errorFrameSent = false;
  try {
    const body = (await parseBody(req)) as {
      text?: string;
      sourceLang?: string;
      targetLang?: string;
      model?: string;
    };

    if (!body.text || typeof body.text !== 'string' || !body.text.trim()) {
      sendError(res, 'text 不能为空', 400);
      return;
    }
    const langs = validateTranslateLanguages(body);
    if (!langs.ok) {
      sendError(res, langs.error, 400);
      return;
    }

    const { translationService } =
      await import('../translation/TranslationService.js');
    await translationService.initialize();

    // 初始化成功后再写 SSE 响应头，失败走 catch 的非 headersSent 500 JSON 分支
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });

    let aborted = false;
    req.on('close', () => {
      aborted = true;
    });

    const stream = translationService.translateStream({
      text: body.text.trim(),
      sourceLang: langs.sourceLang,
      targetLang: langs.targetLang,
      model: body.model,
    });

    for await (const chunk of stream) {
      if (aborted) break;
      if (
        chunk &&
        typeof chunk === 'object' &&
        (chunk as { type?: unknown }).type === 'error'
      ) {
        errorFrameSent = true;
      }
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }

    res.end();
  } catch (err) {
    if (!(err instanceof AppError && err.category === 'validation')) {
      await handleError(err, {
        module: 'ai:translation',
        action: 'stream',
      });
    }
    const mapped = mapTranslateError(err, '流式翻译失败');
    const message =
      err instanceof Error && err.message ? err.message : '流式翻译失败';
    // 如果响应头还没发送，发送错误 JSON
    if (!res.headersSent) {
      sendTranslateError(res, err, '流式翻译失败');
    } else {
      // 响应头已发送：补发 SSE error 帧，避免客户端把异常中断当成正常结束
      try {
        if (
          !errorFrameSent &&
          typeof res.write === 'function' &&
          !res.writableEnded
        ) {
          res.write(
            `data: ${JSON.stringify({ type: 'error', code: mapped.code, message })}\n\n`
          );
        }
      } catch {
        // 写 error 帧失败时仍结束响应
      }
      res.end();
    }
  }
}
