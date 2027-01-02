/**
 * 共享编辑草稿会话 HTTP handlers（Phase 1A）。
 *
 * 独立于 officeHandlers.ts，避免继续增长历史单体；路径由 officeRouteFacades 分发。
 */
import { getRuntimeDefaults } from '@openliri/infra/constants/defaults';
import type http from 'http';
import { handleError } from '@openliri/infra/error/handleError';
import { sendApiError } from '@modules/infrastructure';
import {
  OfficeEditSessionError,
  type OfficeEditOperationInput,
} from '@openliri/office-doc/edit/OfficeEditSessionService';
import { getOfficeEditSessionService } from '@openliri/office-doc/edit/OfficeEditSessionRuntime';
import { resolveHistoryTarget } from './officeDocumentHandlers';
import { readBody } from './officeCoreHelpers';

function sessionErrorStatus(code: string): number {
  switch (code) {
    case 'SESSION_NOT_FOUND':
      return 404;
    case 'REVISION_CONFLICT':
    case 'FILE_CHANGED':
      return 409;
    case 'FILE_ACCESS_DENIED':
      return 403;
    case 'INVALID_ARGUMENT':
    case 'UNSUPPORTED_FORMAT':
      return 400;
    case 'DRAFT_VALIDATION_FAILED':
    case 'EDIT_FAILED':
      return 422;
    default:
      return 500;
  }
}

function sendSessionError(
  res: http.ServerResponse,
  err: OfficeEditSessionError
): void {
  sendApiError(res, {
    status: sessionErrorStatus(err.code),
    code: err.code,
    message: err.message,
  });
}

async function readJsonObject(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<Record<string, unknown> | null> {
  const raw = await readBody(req);
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_body',
        message: '请求体必须是 JSON 对象',
      });
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    // @ignore-catch — 非法 JSON 是客户端输入错误，统一返回 400
    sendApiError(res, {
      status: 400,
      code: 'invalid_json',
      message: '请求体不是合法 JSON',
    });
    return null;
  }
}

function pathnameOf(req: http.IncomingMessage): string {
  return new URL(
    req.url ?? '/',
    `http://${req.headers.host ?? getRuntimeDefaults().defaultHost}`
  ).pathname;
}

function extractSessionId(
  req: http.IncomingMessage,
  action?: string
): string | null {
  const pathname = pathnameOf(req);
  const pattern = action
    ? new RegExp(`^/v1/doc/edit-sessions/([^/]+)/${action}$`)
    : /^\/v1\/doc\/edit-sessions\/([^/]+)$/;
  const match = pattern.exec(pathname);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]!);
  } catch {
    return match[1]!;
  }
}

function readExpectedRevision(body: Record<string, unknown>): number | null {
  const value = body['expectedRevision'];
  return typeof value === 'number' && Number.isInteger(value) ? value : null;
}

function sendJson(
  res: http.ServerResponse,
  payload: Record<string, unknown>
): void {
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

export async function handleDocEditSessionCreate(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await readJsonObject(req, res);
    if (!body) return;
    const rawFile =
      typeof body['file'] === 'string'
        ? body['file'].trim()
        : typeof body['filePath'] === 'string'
          ? body['filePath'].trim()
          : '';
    if (!rawFile) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_argument',
        message: 'file 必填：待编辑的文件路径或文件名',
      });
      return;
    }
    const target = await resolveHistoryTarget(rawFile);
    if (!target) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_argument',
        message: 'file 路径非法',
      });
      return;
    }
    const session = await getOfficeEditSessionService().create(target);
    sendJson(res, { success: true, session });
  } catch (err) {
    if (err instanceof OfficeEditSessionError) {
      sendSessionError(res, err);
      return;
    }
    await handleError(err, {
      module: 'doc:api',
      action: 'doc_edit_session_create',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '创建编辑会话失败',
    });
  }
}

export async function handleDocEditSessionGet(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const id = extractSessionId(req);
    if (!id) {
      sendApiError(res, {
        status: 404,
        code: 'SESSION_NOT_FOUND',
        message: '编辑会话不存在',
      });
      return;
    }
    const session = await getOfficeEditSessionService().get(id);
    if (!session) {
      sendApiError(res, {
        status: 404,
        code: 'SESSION_NOT_FOUND',
        message: '编辑会话不存在',
      });
      return;
    }
    sendJson(res, { success: true, session });
  } catch (err) {
    await handleError(err, {
      module: 'doc:api',
      action: 'doc_edit_session_get',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '读取编辑会话失败',
    });
  }
}

export async function handleDocEditSessionFormFields(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const id = extractSessionId(req, 'form-fields');
    if (!id) {
      sendApiError(res, {
        status: 404,
        code: 'SESSION_NOT_FOUND',
        message: '编辑会话不存在',
      });
      return;
    }
    const fields = await getOfficeEditSessionService().getPdfFormFields(id);
    sendJson(res, { success: true, fields });
  } catch (err) {
    if (err instanceof OfficeEditSessionError) {
      sendSessionError(res, err);
      return;
    }
    await handleError(err, {
      module: 'doc:api',
      action: 'doc_edit_session_form_fields',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '读取 PDF 表单字段失败',
    });
  }
}

export async function handleDocEditSessionOverlays(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const id = extractSessionId(req, 'overlays');
    if (!id) {
      sendApiError(res, {
        status: 404,
        code: 'SESSION_NOT_FOUND',
        message: '编辑会话不存在',
      });
      return;
    }
    const overlays = await getOfficeEditSessionService().listPdfOverlays(id);
    sendJson(res, { success: true, overlays });
  } catch (err) {
    if (err instanceof OfficeEditSessionError) {
      sendSessionError(res, err);
      return;
    }
    await handleError(err, {
      module: 'doc:api',
      action: 'doc_edit_session_overlays',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '读取 PDF 叠加对象失败',
    });
  }
}

export async function handleDocPdfFormFieldsByPath(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const url = new URL(
      req.url ?? '/',
      `http://${req.headers.host ?? getRuntimeDefaults().defaultHost}`
    );
    const filePath = (
      url.searchParams.get('path') ??
      url.searchParams.get('filePath') ??
      ''
    ).trim();
    if (!filePath) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_argument',
        message: 'path 必填',
      });
      return;
    }
    const fields =
      await getOfficeEditSessionService().getPdfFormFieldsByPath(filePath);
    sendJson(res, { success: true, fields });
  } catch (err) {
    if (err instanceof OfficeEditSessionError) {
      sendSessionError(res, err);
      return;
    }
    await handleError(err, {
      module: 'doc:api',
      action: 'doc_pdf_form_fields_by_path',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '读取 PDF 表单字段失败',
    });
  }
}

export async function handleDocEditSessionApplyOperation(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const id = extractSessionId(req, 'operations');
    if (!id) {
      sendApiError(res, {
        status: 404,
        code: 'SESSION_NOT_FOUND',
        message: '编辑会话不存在',
      });
      return;
    }
    const body = await readJsonObject(req, res);
    if (!body) return;
    const expectedRevision = readExpectedRevision(body);
    if (expectedRevision === null) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_argument',
        message: 'expectedRevision 必填且必须为整数',
      });
      return;
    }
    const rawOperation = body['operation'];
    if (
      !rawOperation ||
      typeof rawOperation !== 'object' ||
      Array.isArray(rawOperation)
    ) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_argument',
        message: 'operation 必填且必须为对象',
      });
      return;
    }
    const origin = body['origin'] === 'ai' ? 'ai' : 'user';
    const input: OfficeEditOperationInput = {
      origin,
      operation: rawOperation as Record<string, unknown>,
      expectedRevision,
      ...(typeof body['sourceToolUseId'] === 'string'
        ? { sourceToolUseId: body['sourceToolUseId'] }
        : {}),
      ...(body['anchor'] &&
      typeof body['anchor'] === 'object' &&
      !Array.isArray(body['anchor'])
        ? { anchor: body['anchor'] as Record<string, unknown> }
        : {}),
    };
    const result = await getOfficeEditSessionService().applyOperation(
      id,
      input
    );
    sendJson(res, { success: true, result });
  } catch (err) {
    if (err instanceof OfficeEditSessionError) {
      sendSessionError(res, err);
      return;
    }
    await handleError(err, {
      module: 'doc:api',
      action: 'doc_edit_session_operation',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '应用草稿编辑失败',
    });
  }
}

export async function handleDocEditSessionUndo(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const id = extractSessionId(req, 'undo');
    if (!id) {
      sendApiError(res, {
        status: 404,
        code: 'SESSION_NOT_FOUND',
        message: '编辑会话不存在',
      });
      return;
    }
    const body = await readJsonObject(req, res);
    if (!body) return;
    const expectedRevision = readExpectedRevision(body);
    if (expectedRevision === null) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_argument',
        message: 'expectedRevision 必填且必须为整数',
      });
      return;
    }
    const result = await getOfficeEditSessionService().undo(
      id,
      expectedRevision
    );
    sendJson(res, { success: true, result });
  } catch (err) {
    if (err instanceof OfficeEditSessionError) {
      sendSessionError(res, err);
      return;
    }
    await handleError(err, {
      module: 'doc:api',
      action: 'doc_edit_session_undo',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '撤销草稿操作失败',
    });
  }
}

export async function handleDocEditSessionRedo(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const id = extractSessionId(req, 'redo');
    if (!id) {
      sendApiError(res, {
        status: 404,
        code: 'SESSION_NOT_FOUND',
        message: '编辑会话不存在',
      });
      return;
    }
    const body = await readJsonObject(req, res);
    if (!body) return;
    const expectedRevision = readExpectedRevision(body);
    if (expectedRevision === null) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_argument',
        message: 'expectedRevision 必填且必须为整数',
      });
      return;
    }
    const result = await getOfficeEditSessionService().redo(
      id,
      expectedRevision
    );
    sendJson(res, { success: true, result });
  } catch (err) {
    if (err instanceof OfficeEditSessionError) {
      sendSessionError(res, err);
      return;
    }
    await handleError(err, {
      module: 'doc:api',
      action: 'doc_edit_session_redo',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '重做草稿操作失败',
    });
  }
}

export async function handleDocEditSessionCommit(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const id = extractSessionId(req, 'commit');
    if (!id) {
      sendApiError(res, {
        status: 404,
        code: 'SESSION_NOT_FOUND',
        message: '编辑会话不存在',
      });
      return;
    }
    const body = await readJsonObject(req, res);
    if (!body) return;
    const expectedRevision = readExpectedRevision(body);
    if (expectedRevision === null) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_argument',
        message: 'expectedRevision 必填且必须为整数',
      });
      return;
    }
    const modeRaw = body['mode'];
    if (
      modeRaw !== undefined &&
      modeRaw !== 'overwrite' &&
      modeRaw !== 'copy'
    ) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_argument',
        message: 'mode 必须为 overwrite 或 copy',
      });
      return;
    }
    const filenameRaw = body['filename'];
    if (filenameRaw !== undefined && typeof filenameRaw !== 'string') {
      sendApiError(res, {
        status: 400,
        code: 'invalid_argument',
        message: 'filename 必须为字符串',
      });
      return;
    }
    const filename =
      typeof filenameRaw === 'string' && filenameRaw.trim()
        ? filenameRaw.trim()
        : undefined;
    const commit = await getOfficeEditSessionService().commit(
      id,
      expectedRevision,
      {
        ...(modeRaw === 'copy' || modeRaw === 'overwrite'
          ? { mode: modeRaw }
          : {}),
        ...(filename !== undefined ? { filename } : {}),
      }
    );
    sendJson(res, { success: true, commit });
  } catch (err) {
    if (err instanceof OfficeEditSessionError) {
      sendSessionError(res, err);
      return;
    }
    await handleError(err, {
      module: 'doc:api',
      action: 'doc_edit_session_commit',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '发布编辑草稿失败',
    });
  }
}

export async function handleDocEditSessionRebase(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const id = extractSessionId(req, 'rebase');
    if (!id) {
      sendApiError(res, {
        status: 404,
        code: 'SESSION_NOT_FOUND',
        message: '编辑会话不存在',
      });
      return;
    }
    const session =
      await getOfficeEditSessionService().rebaseLegacyPdfSession(id);
    sendJson(res, { success: true, session });
  } catch (err) {
    if (err instanceof OfficeEditSessionError) {
      sendSessionError(res, err);
      return;
    }
    await handleError(err, {
      module: 'doc:api',
      action: 'doc_edit_session_rebase',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '重建编辑会话失败',
    });
  }
}

export async function handleDocEditSessionDiscard(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const id = extractSessionId(req, 'discard');
    if (!id) {
      sendApiError(res, {
        status: 404,
        code: 'SESSION_NOT_FOUND',
        message: '编辑会话不存在',
      });
      return;
    }
    await getOfficeEditSessionService().discard(id);
    sendJson(res, { success: true });
  } catch (err) {
    if (err instanceof OfficeEditSessionError) {
      sendSessionError(res, err);
      return;
    }
    await handleError(err, {
      module: 'doc:api',
      action: 'doc_edit_session_discard',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '放弃编辑草稿失败',
    });
  }
}
