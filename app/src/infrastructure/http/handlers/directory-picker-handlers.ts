/**
 * Phase 4.3：应用内目录选择器 HTTP 端点（Tauri 原生对话框的浏览器/远程兜底）。
 *
 *   GET  /v1/directory-picker/list?path=
 *   POST /v1/directory-picker/mkdir  body: { parentPath, name }
 *
 * 分层：经 CoreAPI.getWorkspaceOpsPort() 调 app 实现，不直接 import app 模块。
 */
import type http from 'http';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { LOCAL_REQUEST_BASE_URL } from '@openliri/kernel';
import { handleError } from '@openliri/infra/error';
import { json, readBody } from './handler-utils';

function statusForCode(code: string): number {
  if (code === 'not-found') return 404;
  if (code === 'conflict') return 409;
  if (code === 'forbidden') return 403;
  return 400;
}

function extractCode(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const code = (error as unknown as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

export async function handleDirectoryPickerList(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const parsed = new URL(req.url ?? '/', LOCAL_REQUEST_BASE_URL);
    const targetPath = parsed.searchParams.get('path') ?? undefined;
    const port = await getCoreAPI().getWorkspaceOpsPort();
    json(res, 200, await port.directoryPickerList(targetPath));
  } catch (error) {
    const code = extractCode(error);
    if (code && error instanceof Error) {
      json(res, statusForCode(code), {
        error: { code, message: error.message },
      });
      return;
    }
    await handleError(error, {
      module: 'infra:http',
      action: 'directory_picker_list',
    });
    if (!res.headersSent) {
      json(res, 500, {
        error: { code: 'internal_error', message: 'Internal server error' },
      });
    }
  }
}

export async function handleDirectoryPickerMkdir(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const raw = await readBody(req);
    let body: { parentPath?: unknown; name?: unknown };
    try {
      body = JSON.parse(raw || '{}') as typeof body;
    } catch {
      // @ignore-catch — 解析失败已显式返回 400
      json(res, 400, {
        error: { code: 'invalid-request', message: '请求体不是合法 JSON' },
      });
      return;
    }
    if (typeof body.parentPath !== 'string' || typeof body.name !== 'string') {
      json(res, 400, {
        error: {
          code: 'invalid-request',
          message: 'parentPath 与 name 必须是字符串',
        },
      });
      return;
    }
    const port = await getCoreAPI().getWorkspaceOpsPort();
    json(
      res,
      200,
      await port.directoryPickerCreate(body.parentPath, body.name)
    );
  } catch (error) {
    const code = extractCode(error);
    if (code && error instanceof Error) {
      json(res, statusForCode(code), {
        error: { code, message: error.message },
      });
      return;
    }
    await handleError(error, {
      module: 'infra:http',
      action: 'directory_picker_mkdir',
    });
    if (!res.headersSent) {
      json(res, 500, {
        error: { code: 'internal_error', message: 'Internal server error' },
      });
    }
  }
}
