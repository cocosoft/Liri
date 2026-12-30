/**
 * W5/W6：官方扩展管理路由。
 *
 * GET  /v1/extensions/official                    官方包目录 + 安装状态
 * GET  /v1/extensions/diagnostics                 扩展诊断快照（admin 读）
 * GET/PUT/DELETE /v1/extensions/storage/:id/:key   扩展作用域 KV 存储
 * GET  /v1/extensions/storage/:id                扩展作用域 key 列表
 * POST /v1/extensions/official/:id/install        安装官方包
 * POST /v1/extensions/official/:id/approve        显式授权
 * POST /v1/extensions/official/:id/enable         启用
 * POST /v1/extensions/official/:id/uninstall      { purgeData?: boolean }
 *
 * 写接口由 adminWriteRoutes `/v1/extensions` 前缀统一收口。
 */

import type http from 'http';
import type { HandlerCtx } from '../handler-utils';
import { json, readBody } from '../handler-utils';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';

const EXT_ACTION_RE =
  /^\/v1\/extensions\/official\/([^/]+)\/(install|approve|enable|disable|update|rollback)$/u;
const EXT_UNINSTALL_RE = /^\/v1\/extensions\/official\/([^/]+)\/uninstall$/u;
const EXT_UI_ASSET_RE = /^\/v1\/extensions\/official\/([^/]+)\/ui\/(.+)$/u;
const EXT_STORAGE_KEY_RE = /^\/v1\/extensions\/storage\/([^/]+)\/([^/]+)$/u;
const EXT_STORAGE_LIST_RE = /^\/v1\/extensions\/storage\/([^/]+)$/u;
const EXT_FEEDBACK_READ_RE = /^\/v1\/extensions\/feedback\/([^/]+)$/u;
const EXT_FEEDBACK_CANDIDATE_RE =
  /^\/v1\/extensions\/feedback\/([^/]+)\/candidate$/u;

async function readPurgeFlag(
  req: http.IncomingMessage
): Promise<boolean | null> {
  const raw = await readBody(req);
  if (!raw.trim()) return false;
  try {
    const parsed = JSON.parse(raw) as { purgeData?: unknown };
    return parsed?.purgeData === true;
  } catch {
    // @ignore-catch — 非法请求体返回 null 由路由层转 400
    return null;
  }
}

export async function dispatchExtensionRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  _broadcastEvent: (event: string, data: unknown) => void,
  _handlerCtx: HandlerCtx
): Promise<boolean> {
  const method = req.method || 'GET';
  if (!url.startsWith('/v1/extensions')) return false;

  try {
    if (method === 'GET' && url === '/v1/extensions/official') {
      const admin = await getCoreAPI().getWorkbenchExtensionAdmin();
      json(res, 200, { catalog: await admin.listCatalog() });
      return true;
    }
    if (method === 'GET' && url === '/v1/extensions/diagnostics') {
      const admin = await getCoreAPI().getWorkbenchExtensionAdmin();
      json(res, 200, { diagnostics: await admin.getDiagnostics() });
      return true;
    }
    if (method === 'GET' && url === '/v1/extensions/feedback') {
      const admin = await getCoreAPI().getWorkbenchExtensionAdmin();
      json(res, 200, { items: await admin.listExtensionFeedback() });
      return true;
    }
    const feedbackCandidateMatch =
      method === 'POST' ? url.match(EXT_FEEDBACK_CANDIDATE_RE) : null;
    if (feedbackCandidateMatch) {
      const id = decodeURIComponent(feedbackCandidateMatch[1]!);
      if (!/^[A-Za-z0-9_-]{1,128}$/u.test(id)) {
        json(res, 400, { error: { message: 'invalid feedback id' } });
        return true;
      }
      const admin = await getCoreAPI().getWorkbenchExtensionAdmin();
      const result = await admin.createFeedbackCandidate(id);
      if (!result.ok) {
        json(res, 404, {
          error: { message: result.errors?.join('; ') ?? 'feedback not found' },
        });
        return true;
      }
      json(res, 200, { candidate: result });
      return true;
    }
    const feedbackReadMatch =
      method === 'GET' || method === 'DELETE'
        ? url.match(EXT_FEEDBACK_READ_RE)
        : null;
    if (
      feedbackReadMatch &&
      feedbackReadMatch[1] !== 'preview' &&
      feedbackReadMatch[1] !== 'save'
    ) {
      const id = decodeURIComponent(feedbackReadMatch[1]!);
      if (!/^[A-Za-z0-9_-]{1,128}$/u.test(id)) {
        json(res, 400, { error: { message: 'invalid feedback id' } });
        return true;
      }
      const admin = await getCoreAPI().getWorkbenchExtensionAdmin();
      if (method === 'DELETE') {
        const deleted = await admin.deleteExtensionFeedback(id);
        if (!deleted) {
          json(res, 404, { error: { message: 'feedback not found' } });
          return true;
        }
        json(res, 200, { deleted: true });
        return true;
      }
      const item = await admin.readExtensionFeedback(id);
      if (!item) {
        json(res, 404, { error: { message: 'feedback not found' } });
        return true;
      }
      json(res, 200, { item });
      return true;
    }
    const assetMatch = method === 'GET' ? url.match(EXT_UI_ASSET_RE) : null;
    if (assetMatch) {
      const id = decodeURIComponent(assetMatch[1]!);
      const assetPath = decodeURIComponent(assetMatch[2]!);
      const admin = await getCoreAPI().getWorkbenchExtensionAdmin();
      const asset = await admin.readOfficialUiAsset(id, assetPath);
      if (!asset.ok) {
        json(res, 404, { error: { message: asset.errors.join('; ') } });
        return true;
      }
      res.writeHead(200, {
        'Content-Type': asset.contentType,
        'Content-Security-Policy':
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'",
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(asset.text);
      return true;
    }
    if (
      method === 'POST' &&
      (url === '/v1/extensions/install-source' ||
        url === '/v1/extensions/inspect-source')
    ) {
      const isInspect = url === '/v1/extensions/inspect-source';
      const raw = await readBody(req);
      let body: { source?: unknown };
      try {
        body = raw.trim() ? (JSON.parse(raw) as { source?: unknown }) : {};
      } catch {
        // @ignore-catch — 非法 JSON 返回 400
        json(res, 400, { error: { message: 'invalid JSON body' } });
        return true;
      }
      if (
        typeof body.source !== 'string' ||
        !body.source.trim() ||
        body.source.length > 500
      ) {
        json(res, 400, {
          error: { message: 'install-source requires source string' },
        });
        return true;
      }
      const admin = await getCoreAPI().getWorkbenchExtensionAdmin();
      if (isInspect) {
        const inspection = await admin.inspectExtensionSource(
          body.source.trim()
        );
        if (!inspection.ok) {
          json(res, 400, {
            error: {
              message: inspection.errors.join('; '),
            },
          });
          return true;
        }
        json(res, 200, { inspection });
        return true;
      }
      const result = await admin.installFromSource(body.source.trim());
      if (!result.ok) {
        json(res, 400, {
          error: {
            message: result.errors?.join('; ') ?? 'install from source failed',
          },
        });
        return true;
      }
      json(res, 200, { result });
      return true;
    }
    const isFeedbackPreview =
      method === 'POST' && url === '/v1/extensions/feedback/preview';
    const isFeedbackSave =
      method === 'POST' && url === '/v1/extensions/feedback/save';
    if (isFeedbackPreview || isFeedbackSave) {
      const raw = await readBody(req);
      let body: {
        events?: unknown;
        sessionId?: unknown;
        note?: unknown;
        maxEvents?: unknown;
      };
      try {
        body = raw.trim()
          ? (JSON.parse(raw) as {
              events?: unknown;
              sessionId?: unknown;
              note?: unknown;
              maxEvents?: unknown;
            })
          : {};
      } catch {
        // @ignore-catch — 非法 JSON 返回 400，不进入脱敏构建
        json(res, 400, { error: { message: 'invalid JSON body' } });
        return true;
      }
      const coreApi = getCoreAPI();
      // #2708：空数组视为未提供 events（可回落 sessionId）；maxEvents 统一按 builder 口径
      // clamp 到整数 1..1000（默认 200），路由取数与 builder 使用同一归一结果。
      let events: unknown[] | null =
        Array.isArray(body.events) && body.events.length > 0
          ? body.events
          : null;
      const maxEvents =
        typeof body.maxEvents === 'number' && Number.isFinite(body.maxEvents)
          ? Math.max(1, Math.min(Math.floor(body.maxEvents), 1000))
          : 200;
      if (
        !events &&
        typeof body.sessionId === 'string' &&
        body.sessionId.trim()
      ) {
        const sessionEvents = await coreApi.getSessionEvents(
          body.sessionId.trim(),
          { limit: maxEvents, recent: true }
        );
        events = sessionEvents.events;
      }
      if (!events) {
        json(res, 400, {
          error: {
            message: 'feedback preview requires events array or sessionId',
          },
        });
        return true;
      }
      const admin = await coreApi.getWorkbenchExtensionAdmin();
      const input = {
        events,
        ...(typeof body.note === 'string' ? { note: body.note } : {}),
        maxEvents,
      };
      if (isFeedbackSave) {
        json(res, 200, { saved: await admin.saveExtensionFeedback(input) });
        return true;
      }
      json(res, 200, { feedback: await admin.buildFeedbackPreview(input) });
      return true;
    }

    const storageKeyMatch = url.match(EXT_STORAGE_KEY_RE);
    if (storageKeyMatch) {
      const id = decodeURIComponent(storageKeyMatch[1]!);
      const key = decodeURIComponent(storageKeyMatch[2]!);
      if (
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(id) ||
        id.includes('..') ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(key) ||
        key.includes('..')
      ) {
        json(res, 400, {
          error: { message: 'invalid extension storage id or key' },
        });
        return true;
      }
      const admin = await getCoreAPI().getWorkbenchExtensionAdmin();
      if (method === 'GET') {
        json(res, 200, { value: await admin.getExtensionStorage(id, key) });
        return true;
      }
      if (method === 'DELETE') {
        json(res, 200, {
          deleted: await admin.deleteExtensionStorage(id, key),
        });
        return true;
      }
      if (method === 'PUT' || method === 'POST') {
        const raw = await readBody(req);
        let body: { value?: unknown; hasValue?: unknown };
        try {
          body = raw.trim() ? (JSON.parse(raw) as { value?: unknown }) : {};
        } catch {
          // @ignore-catch — 非法 JSON 返回 400
          json(res, 400, { error: { message: 'invalid JSON body' } });
          return true;
        }
        if (!('value' in body)) {
          json(res, 400, {
            error: { message: 'storage set requires value' },
          });
          return true;
        }
        await admin.setExtensionStorage(id, key, body.value);
        json(res, 200, { ok: true });
        return true;
      }
    }
    const storageListMatch = url.match(EXT_STORAGE_LIST_RE);
    if (method === 'GET' && storageListMatch) {
      const id = decodeURIComponent(storageListMatch[1]!);
      if (
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(id) ||
        id.includes('..')
      ) {
        json(res, 400, { error: { message: 'invalid extension storage id' } });
        return true;
      }
      const admin = await getCoreAPI().getWorkbenchExtensionAdmin();
      json(res, 200, { keys: await admin.listExtensionStorage(id) });
      return true;
    }

    const actionMatch = url.match(EXT_ACTION_RE);
    if (method === 'POST' && actionMatch) {
      const id = decodeURIComponent(actionMatch[1]!);
      const action = actionMatch[2]!;
      const admin = await getCoreAPI().getWorkbenchExtensionAdmin();
      const result =
        action === 'install'
          ? await admin.installOfficial(id)
          : action === 'approve'
            ? await admin.approve(id)
            : action === 'enable'
              ? await admin.enable(id)
              : action === 'disable'
                ? await admin.disable(id)
                : action === 'update'
                  ? await admin.updateOfficial(id)
                  : await admin.rollbackOfficial(id);
      if (!result.ok) {
        json(res, 400, {
          error: {
            message: result.errors?.join('; ') ?? `extension ${action} failed`,
          },
        });
        return true;
      }
      json(res, 200, result);
      return true;
    }

    const uninstallMatch = url.match(EXT_UNINSTALL_RE);
    if (method === 'POST' && uninstallMatch) {
      const id = decodeURIComponent(uninstallMatch[1]!);
      const purgeData = await readPurgeFlag(req);
      if (purgeData === null) {
        json(res, 400, { error: { message: 'invalid JSON body' } });
        return true;
      }
      const admin = await getCoreAPI().getWorkbenchExtensionAdmin();
      const ok = await admin.uninstall(id, { purgeData });
      if (!ok) {
        json(res, 400, {
          error: { message: `extension not installed: ${id}` },
        });
        return true;
      }
      json(res, 200, { ok: true });
      return true;
    }
    return false;
  } catch (error) {
    await handleError(error, {
      module: 'extension:routes',
      action: 'dispatch',
    });
    json(res, 500, {
      error: {
        message: error instanceof Error ? error.message : String(error),
      },
    });
    return true;
  }
}
