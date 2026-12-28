/**
 * Phase 2.1：会话工作区只读文件 HTTP 端点。
 *
 * 根目录 = 会话 effectiveCwd（与工具 cwd/WorkspaceChip 同源）；仅允许读，不接受写。
 * 端点：
 *   GET /v1/sessions/:id/workspace-files/stat?path=
 *   GET /v1/sessions/:id/workspace-files/read?path=&offset=&limit=
 *   GET /v1/sessions/:id/workspace-files/read-bytes?path=&offset=&length=
 *   GET /v1/sessions/:id/workspace-files/list?path=
 *   GET /v1/sessions/:id/workspace-files/search?q=&limit=&includeHidden=&respectGitignore=
 *
 * 分层：实现属 app 层（@modules/workspaces），本 handler 经 `CoreAPI.getWorkspaceOpsPort()`
 * 端口调用，不直接 import app 模块（R00-001）。
 */
import type http from 'http';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { LOCAL_REQUEST_BASE_URL } from '@openliri/kernel';
import { handleError } from '@openliri/infra/error';
import { json, type HandlerCtx } from './handler-utils';

type FilesOp = 'stat' | 'read' | 'read-bytes' | 'list' | 'search' | 'changes';

class WorkspaceFilesRequestError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'WorkspaceFilesRequestError';
  }
}

function errorStatus(code: string): number {
  if (code === 'not-found') return 404;
  if (code === 'too-large') return 413;
  if (code === 'outside-workspace') return 403;
  return 400;
}

function parseOptionalInt(
  params: URLSearchParams,
  key: string
): number | undefined {
  const raw = params.get(key);
  if (raw === null || raw === '') return undefined;
  if (!/^-?\d+$/.test(raw)) {
    throw new WorkspaceFilesRequestError(
      'invalid-request',
      `${key} 必须是整数`
    );
  }
  return Number(raw);
}

function parseOptionalBool(
  params: URLSearchParams,
  key: string
): boolean | undefined {
  const raw = params.get(key);
  if (raw === null || raw === '') return undefined;
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  throw new WorkspaceFilesRequestError(
    'invalid-request',
    `${key} 必须是布尔值`
  );
}

async function withSessionWorkspace(
  sessionId: string,
  res: http.ServerResponse,
  action: string,
  run: (
    root: string,
    port: Awaited<
      ReturnType<ReturnType<typeof getCoreAPI>['getWorkspaceOpsPort']>
    >
  ) => Promise<void>
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    if (!(await coreAPI.getSession(sessionId, { skipMessageCounts: true }))) {
      json(res, 404, {
        error: { code: 'session_not_found', message: 'Session not found' },
      });
      return;
    }
    const info = await coreAPI.getSessionWorkspaceInfo(sessionId);
    if (!info || info.status !== 'ok') {
      json(res, 409, {
        error: {
          code: 'workspace_unavailable',
          message: '会话工作区不可用',
        },
      });
      return;
    }
    const port = await coreAPI.getWorkspaceOpsPort();
    await run(info.effectiveCwd, port);
  } catch (error) {
    const code =
      error instanceof Error &&
      typeof (error as unknown as { code?: unknown }).code === 'string'
        ? (error as unknown as { code: string }).code
        : undefined;
    if (code && error instanceof Error) {
      json(res, errorStatus(code), {
        error: { code, message: error.message },
      });
      return;
    }
    await handleError(error, {
      module: 'infra:http',
      action,
      context: { sessionId },
    });
    if (!res.headersSent) {
      json(res, 500, {
        error: { code: 'internal_error', message: 'Internal server error' },
      });
    }
  }
}

function readUrl(req: http.IncomingMessage): URL {
  return new URL(req.url ?? '/', LOCAL_REQUEST_BASE_URL);
}

export async function handleWorkspaceFileStat(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  await withSessionWorkspace(
    sessionId,
    res,
    'workspace_files_stat',
    async (root, port) => {
      const params = readUrl(req).searchParams;
      const path = params.get('path') ?? '';
      json(res, 200, await port.workspaceFileStat(root, path));
    }
  );
}

export async function handleWorkspaceFileRead(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  await withSessionWorkspace(
    sessionId,
    res,
    'workspace_files_read',
    async (root, port) => {
      const params = readUrl(req).searchParams;
      const path = params.get('path') ?? '';
      const offset = parseOptionalInt(params, 'offset');
      const limit = parseOptionalInt(params, 'limit');
      json(
        res,
        200,
        await port.workspaceFileReadText(root, path, { offset, limit })
      );
    }
  );
}

export async function handleWorkspaceFileReadBytes(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  await withSessionWorkspace(
    sessionId,
    res,
    'workspace_files_read_bytes',
    async (root, port) => {
      const params = readUrl(req).searchParams;
      const path = params.get('path') ?? '';
      const offset = parseOptionalInt(params, 'offset');
      const length = parseOptionalInt(params, 'length');
      const result = await port.workspaceFileReadBytes(root, path, {
        offset,
        length,
      });
      json(res, 200, {
        ...result,
        encoding: 'base64',
        dataBase64: Buffer.from(result.data).toString('base64'),
      });
    }
  );
}

export async function handleWorkspaceFileList(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  await withSessionWorkspace(
    sessionId,
    res,
    'workspace_files_list',
    async (root, port) => {
      const params = readUrl(req).searchParams;
      const path = params.get('path') ?? '';
      json(res, 200, await port.listWorkspaceDirectory(root, path));
    }
  );
}

export async function handleWorkspaceFileSearch(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  await withSessionWorkspace(
    sessionId,
    res,
    'workspace_files_search',
    async (root, port) => {
      const params = readUrl(req).searchParams;
      const query = params.get('q') ?? params.get('query') ?? '';
      const limit = parseOptionalInt(params, 'limit');
      const includeHidden = parseOptionalBool(params, 'includeHidden');
      const respectGitignore = parseOptionalBool(params, 'respectGitignore');
      json(
        res,
        200,
        await port.searchWorkspaceFiles(root, {
          query,
          ...(limit !== undefined ? { limit } : {}),
          ...(includeHidden !== undefined ? { includeHidden } : {}),
          ...(respectGitignore !== undefined ? { respectGitignore } : {}),
        })
      );
    }
  );
}

export async function handleWorkspaceFileChanges(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  await withSessionWorkspace(
    sessionId,
    res,
    'workspace_files_changes',
    async (root, port) => {
      const params = readUrl(req).searchParams;
      const path = params.get('path') ?? '';
      const since = params.get('since') ?? undefined;
      const result = await port.workspacePathVersion(root, path);
      json(res, 200, {
        path,
        version: result.version,
        changed: since !== undefined && since !== result.version,
        truncated: result.truncated,
      });
    }
  );
}

export const WORKSPACE_FILE_HANDLERS: Record<
  FilesOp,
  (
    ctx: HandlerCtx,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    sessionId: string
  ) => Promise<void>
> = {
  stat: handleWorkspaceFileStat,
  read: handleWorkspaceFileRead,
  'read-bytes': handleWorkspaceFileReadBytes,
  list: handleWorkspaceFileList,
  search: handleWorkspaceFileSearch,
  changes: handleWorkspaceFileChanges,
};
