/**
 * 办公模块 HTTP API handlers
 * doc / mail / calendar 的 REST 端点
 */

import type http from 'http';
import { handleError } from '@openliri/infra/error/handleError';
import { LOCAL_SERVICE_HOST } from '@openliri/kernel';
import { resolveTenantDbPath } from '@openliri/infra/environment';
import { sendApiError } from '@modules/infrastructure';
import { CronJobStore } from '@modules/tasks';
import {
  readBody,
  readBodyBuffer,
  parseMultipartFile,
} from './officeCoreHelpers';
export {
  handleOfficeCLIStatus,
  handleOfficeCLIInstall,
  handleOfficeCLICancel,
  handleDocStatus,
  handleDocCapabilities,
  handleDocDetect,
  handleDocRemoteTemplatesList,
  handleDocRemoteTemplateInstall,
  handleDocRemoteTemplateUninstall,
  handleDocHistory,
  handleDocUndo,
  handleDocEdit,
  handleDocGraph,
} from './officeDocumentHandlers';
export {
  handleMailPatchRead,
  handleMailSearch,
  handleMailStatus,
  handleCalendarStatus,
  handleMailConfig,
  handleMailConfigRead,
  handleMailConfigDelete,
  handleMailSend,
  handleMailDelete,
  handleMailRefresh,
  handleMailInbox,
  handleMailSent,
  handleCalendarList,
  handleCalendarAdd,
  handleCalendarUpdate,
  handleCalendarDelete,
} from './officeMailCalendarHandlers';

export async function handleDocCreate(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = JSON.parse(await readBody(req));

    const { DocModule } = await import('../DocModule');
    const doc = DocModule.getInstance();
    const { createDocFromApi } =
      await import('@openliri/office/doc/api/docApiService');
    const outcome = await createDocFromApi(body, () => doc.getCapabilities());

    if (!outcome.ok) {
      if (outcome.reason === 'invalid-type') {
        res.writeHead(400, {
          'Content-Type': 'application/json; charset=utf-8',
        });
        res.end(JSON.stringify({ code: 400, message: outcome.message }));
        return;
      }
      sendApiError(res, {
        status: 503,
        code: 'service_unavailable',
        message: '文档模块未就绪，请稍后重试',
      });
      return;
    }

    // 文档创建通过 AI 聊天流程处理（degraded 时由内置原生生成器兜底）
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        code: 200,
        message: outcome.degraded
          ? '文档模块就绪（OfficeCLI 未安装，使用内置原生生成）'
          : '文档模块就绪',
        data: {
          type: outcome.type,
          template: outcome.template,
          degraded: outcome.degraded === true,
          hint: outcome.degraded
            ? '请在聊天界面中使用 AI 创建文档；OfficeCLI 未安装，将使用内置原生生成器（高级版式/编辑/渲染不可用）'
            : '请在聊天界面中使用 AI 创建文档',
        },
      })
    );
  } catch (err) {
    await handleError(err, { module: 'doc:api', action: 'doc_create' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '文档创建失败，请稍后重试',
    });
  }
}

/**
 * 处理 POST /v1/doc/rename
 * BUG-1 修复：重命名 output 目录内的文档
 */
export async function handleDocRename(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = JSON.parse(await readBody(req)) as {
      name?: string;
      newName?: string;
    };
    const { renameDocument } =
      await import('@openliri/office/doc/api/docApiService');
    const outcome = await renameDocument(body);
    if (!outcome.ok) {
      const status = outcome.reason === 'not-found' ? 404 : 400;
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(JSON.stringify({ code: status, message: outcome.message }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: '文档已重命名' }));
  } catch (err) {
    await handleError(err, { module: 'doc:api', action: 'doc_rename' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '重命名失败',
    });
  }
}

/**
 * 处理 DELETE /v1/doc/delete?file=xxx
 * BUG-1 修复：删除 output 目录内的文档
 */
export async function handleDocDelete(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const url = new URL(
      req.url!,
      `http://${req.headers.host ?? LOCAL_SERVICE_HOST}`
    );
    const file = url.searchParams.get('file') || '';
    const { deleteDocumentFile } =
      await import('@openliri/office/doc/api/docApiService');
    const outcome = await deleteDocumentFile(file);
    if (!outcome.ok) {
      const status = outcome.reason === 'not-found' ? 404 : 400;
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(JSON.stringify({ code: status, message: outcome.message }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: '文档已删除' }));
  } catch (err) {
    await handleError(err, { module: 'doc:api', action: 'doc_delete' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '删除失败',
    });
  }
}

/**
 * 处理 POST /v1/doc/upload（multipart/form-data，字段名 file）
 * BUG-1 修复：上传文档到 output 目录
 */
export async function handleDocUpload(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const contentType = req.headers['content-type'] || '';
    if (!contentType.includes('multipart/form-data')) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          code: 400,
          message: '请使用 multipart/form-data 上传',
        })
      );
      return;
    }

    const body = await readBodyBuffer(req);
    const parsed = parseMultipartFile(body, contentType);
    if (!parsed || !parsed.filename) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          code: 400,
          message: '未找到上传文件（字段名应为 file）',
        })
      );
      return;
    }

    const { uploadDocumentFile } =
      await import('@openliri/office/doc/api/docApiService');
    const outcome = await uploadDocumentFile({
      filename: parsed.filename,
      content: parsed.content,
    });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        code: 200,
        message: '文档已上传',
        data: { file: outcome.file },
      })
    );
  } catch (err) {
    await handleError(err, { module: 'doc:api', action: 'doc_upload' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '上传失败',
    });
  }
}

// ==================== 文档下载 API ====================

/**
 * 处理 GET /v1/doc/download?file=report.docx
 * 返回文档文件二进制流（供前端预览使用）
 */
export async function handleDocDownload(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const url = new URL(req.url!, `http://${req.headers.host}`);
    const file = url.searchParams.get('file') || '';

    const { prepareDocDownload } =
      await import('@openliri/office/doc/api/docApiService');
    const outcome = await prepareDocDownload(file);
    if (!outcome.ok) {
      const status =
        outcome.reason === 'missing-file'
          ? 400
          : outcome.reason === 'forbidden'
            ? 403
            : 404;
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(JSON.stringify({ code: status, message: outcome.message }));
      return;
    }

    res.writeHead(200, { 'Content-Type': outcome.contentType });
    res.end(outcome.content);
  } catch (err) {
    await handleError(err, { module: 'doc:api', action: 'doc_download' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '文件下载失败',
    });
  }
}

/**
 * 处理 GET /v1/doc/export 与 /v1/doc/print（打印 = 内联 PDF，与导出同源）
 * 查询参数：file、format（默认 pdf）、page、dpi、sheet、range
 */
async function handleDocExportOrPrint(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  inline: boolean
): Promise<void> {
  try {
    const url = new URL(
      req.url!,
      `http://${req.headers.host ?? LOCAL_SERVICE_HOST}`
    );
    const file = url.searchParams.get('file') || '';
    const format = inline ? 'pdf' : url.searchParams.get('format') || 'pdf';
    const { prepareDocExport } =
      await import('@openliri/office/doc/api/docApiService');
    const outcome = await prepareDocExport(file, {
      format,
      ...(url.searchParams.get('page')
        ? { page: url.searchParams.get('page')! }
        : {}),
      ...(url.searchParams.get('dpi')
        ? { dpi: url.searchParams.get('dpi')! }
        : {}),
      ...(url.searchParams.get('sheet')
        ? { sheet: url.searchParams.get('sheet')! }
        : {}),
      ...(url.searchParams.get('range')
        ? { range: url.searchParams.get('range')! }
        : {}),
      ...(url.searchParams.get('pages')
        ? { pages: url.searchParams.get('pages')! }
        : {}),
    });
    if (!outcome.ok) {
      if (outcome.reason !== 'export-failed') {
        const status =
          outcome.reason === 'missing-file'
            ? 400
            : outcome.reason === 'forbidden'
              ? 403
              : 404;
        sendApiError(res, {
          status,
          code:
            outcome.reason === 'missing-file'
              ? 'invalid_request'
              : outcome.reason === 'forbidden'
                ? 'forbidden'
                : 'not_found',
          message: outcome.message,
        });
        return;
      }
      const passwordProtected = /password|encrypt|密码|加密/i.test(
        outcome.message
      );
      const mapping: Record<string, { status: number; code: string }> = {
        RENDER_BACKEND_UNAVAILABLE: { status: 503, code: 'engine_unavailable' },
        RENDER_TIMEOUT: { status: 504, code: 'timeout' },
        RENDER_UNSUPPORTED_FORMAT: { status: 400, code: 'unsupported_format' },
        RENDER_INVALID_ARGUMENT: { status: 400, code: 'invalid_argument' },
        RENDER_PAGE_RANGE_INVALID: { status: 400, code: 'invalid_argument' },
        RENDER_FILE_NOT_FOUND: { status: 404, code: 'not_found' },
        RENDER_INPUT_TOO_LARGE: { status: 413, code: 'file_too_large' },
        RENDER_OUTPUT_TOO_LARGE: { status: 413, code: 'file_too_large' },
        RENDER_CORRUPT: { status: 422, code: 'corrupt_file' },
      };
      const mapped = passwordProtected
        ? { status: 422, code: 'password_protected' }
        : (mapping[outcome.code] ?? { status: 500, code: 'export_failed' });
      sendApiError(res, {
        status: mapped.status,
        code: mapped.code,
        message: outcome.message,
      });
      return;
    }
    const safeName = outcome.fileName.replace(/["\\\r\n]/g, '_');
    const headers: Record<string, string> = {
      'Content-Type': outcome.contentType,
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(outcome.fileName)}`,
      'X-Office-Bytes': String(outcome.content.length),
      'Cache-Control': 'no-store',
    };
    if (outcome.pageCount !== undefined) {
      headers['X-Office-Page-Count'] = String(outcome.pageCount);
    }
    if (outcome.missingFonts && outcome.missingFonts.length > 0) {
      headers['X-Office-Missing-Fonts'] = encodeURIComponent(
        outcome.missingFonts.join(', ')
      );
    }
    res.writeHead(200, headers);
    res.end(outcome.content);
  } catch (err) {
    await handleError(err, { module: 'doc:api', action: 'doc_export' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '导出失败',
    });
  }
}

/** 处理 GET /v1/doc/export?file=&format=pdf|png|docx|xlsx|pptx|csv|txt */
export async function handleDocExport(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  await handleDocExportOrPrint(req, res, false);
}

/** 处理 GET /v1/doc/print?file= ，内联返回 PDF 供前端预览/打印 */
export async function handleDocPrint(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  await handleDocExportOrPrint(req, res, true);
}

/**
 * 处理 GET /v1/calendar/export/:id
 * 导出 .ics 文件
 */
export async function handleCalendarExport(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const id = req.url!.split('/v1/calendar/export/')[1];

    const { exportCalendarIcs } =
      await import('@openliri/office/calendar/api/calendarApiService');
    const filePath = await exportCalendarIcs(id);

    const fs = await import('fs');
    const content = fs.readFileSync(filePath, 'utf-8');

    res.writeHead(200, {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': `attachment; filename="${id}.ics"`,
    });
    res.end(content);
  } catch (err) {
    await handleError(err, {
      module: 'calendar:api',
      action: 'calendar_export',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '导出失败',
    });
  }
}

/**
 * 处理 PATCH /v1/calendar/events/:id/status
 * 更新日程状态（pending → completed/cancelled/in_progress 等）
 */
export async function handleCalendarUpdateStatus(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const id = req.url!.split('/v1/calendar/events/')[1].split('/status')[0];
    const body = JSON.parse(await readBody(req));

    const { updateCalendarEventStatus } =
      await import('@openliri/office/calendar/api/calendarApiService');
    const outcome = await updateCalendarEventStatus(id, body);

    if (!outcome.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code: 400, message: outcome.message }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        code: 200,
        message: '状态已更新',
        data: { event: outcome.event },
      })
    );
  } catch (err) {
    await handleError(err, {
      module: 'calendar:api',
      action: 'calendar_update_status',
    });
    const msg = (err as Error).message || '';
    const code = msg.includes('不存在') ? 404 : 500;
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code, message: `更新状态失败：${msg}` }));
  }
}

/**
 * 处理 POST /v1/calendar/events/batch-status
 * 批量更新日程状态
 */
export async function handleCalendarBatchStatus(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = JSON.parse(await readBody(req));

    const { batchUpdateCalendarStatus } =
      await import('@openliri/office/calendar/api/calendarApiService');
    const outcome = await batchUpdateCalendarStatus(body);

    if (!outcome.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code: 400, message: outcome.message }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        code: 200,
        message: '批量状态更新完成',
        data: { updated: outcome.updated, total: outcome.total },
      })
    );
  } catch (err) {
    await handleError(err, {
      module: 'calendar:api',
      action: 'calendar_batch_status',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '批量更新状态失败',
    });
  }
}

/**
 * 处理 GET /v1/calendar/overdue-check
 * 触发超时检测，将过期的 pending 事件标记为 overdue
 */
export async function handleCalendarOverdueCheck(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { checkCalendarOverdue } =
      await import('@openliri/office/calendar/api/calendarApiService');
    const overdueIds = await checkCalendarOverdue();

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        code: 200,
        message: '超时检测完成',
        data: { overdueCount: overdueIds.length, overdueIds },
      })
    );
  } catch (err) {
    await handleError(err, {
      module: 'calendar:api',
      action: 'calendar_overdue_check',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '超时检测失败',
    });
  }
}

/**
 * 处理 GET /v1/calendar/merged
 * 聚合三种数据源：手动日程 + Cron 定时任务 + AI 日程
 */
export async function handleCalendarMerged(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const url = new URL(
      req.url!,
      `http://${req.headers.host ?? LOCAL_SERVICE_HOST}`
    );
    const start = url.searchParams.get('start');
    const end = url.searchParams.get('end');
    const timezone = url.searchParams.get('timezone') ?? undefined;

    if (!start || !end) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code: 400, message: '缺少 start 或 end 参数' }));
      return;
    }

    const { getMergedCalendarEvents } =
      await import('@openliri/office/calendar/api/calendarApiService');
    const result = await getMergedCalendarEvents(
      { start, end, timezone },
      {
        createCronJobStore: () => new CronJobStore(resolveTenantDbPath()),
      }
    );
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        code: 200,
        message: 'OK',
        data: result,
      })
    );
  } catch (err) {
    await handleError(err, {
      module: 'calendar:api',
      action: 'calendar_merged',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取聚合日历数据失败',
    });
  }
}
