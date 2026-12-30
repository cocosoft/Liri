/**
 * Mail/Calendar HTTP 处理器（P2 切片 56 / issue #1811 自 officeHandlers.ts 抽出）
 */
import type http from 'http';
import { handleError } from '@openliri/infra/error/handleError';
import { sendApiError } from '@modules/infrastructure';
import { readBody, extractMailUid } from './officeCoreHelpers';

export async function handleMailPatchRead(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const uid = extractMailUid(req);
    const body = JSON.parse(await readBody(req));
    const read = body.read === true;

    const { markMailReadByUid } =
      await import('@openliri/office-mail/mail/api/mailApiService');
    await markMailReadByUid(uid, read);

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        code: 200,
        message: read ? '已标记为已读' : '已标记为未读',
      })
    );
  } catch (err) {
    await handleError(err, { module: 'mail:api', action: 'mail_patch_read' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '标记已读失败',
    });
  }
}

/**
 * 处理 GET /v1/mail/search
 * 搜索邮件
 */
export async function handleMailSearch(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const url = new URL(req.url!, `http://${req.headers.host}`);
    const q = url.searchParams.get('q') || '';
    const limit = parseInt(url.searchParams.get('limit') || '20');

    const { searchMail } =
      await import('@openliri/office-mail/mail/api/mailApiService');
    const mails = await searchMail(q, limit);

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: 'ok', data: { mails } }));
  } catch (err) {
    await handleError(err, { module: 'mail:api', action: 'mail_search' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '邮件搜索失败',
    });
  }
}

// ==================== mail 已发送 API ====================

/**
 * 处理 GET /v1/mail/status
 * 获取邮件模块状态
 */
export async function handleMailStatus(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { MailModule } = await import('../../mail/MailModule');
    const mail = MailModule.getInstance();
    const capabilities = mail.getCapabilities();

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: 'ok', data: capabilities }));
  } catch (err) {
    await handleError(err, { module: 'mail:api', action: 'mail_status' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取邮件状态失败',
    });
  }
}

// ==================== calendar 模块 API ====================

/**
 * 处理 GET /v1/calendar/status
 * 获取日历模块状态
 */
export async function handleCalendarStatus(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { CalendarModule } = await import('../../calendar/CalendarModule');
    const cal = CalendarModule.getInstance();
    const capabilities = cal.getCapabilities();

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: 'ok', data: capabilities }));
  } catch (err) {
    await handleError(err, {
      module: 'calendar:api',
      action: 'calendar_status',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取日历状态失败',
    });
  }
}

// ==================== mail 配置 + 发送 + 收件箱 API ====================

/**
 * 处理 POST /v1/mail/config
 * 保存邮箱配置（密码加密存储 + IMAP 连通性测试）
 */
export async function handleMailConfig(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = JSON.parse(await readBody(req));

    const { saveMailConfig } =
      await import('@openliri/office-mail/mail/api/mailApiService');
    const outcome = await saveMailConfig(body);

    if (!outcome.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code: 400, message: outcome.message }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        code: 200,
        message: '邮箱配置已保存',
        data: { accountCount: outcome.accountCount },
      })
    );
  } catch (err) {
    await handleError(err, { module: 'mail:api', action: 'mail_config' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '保存邮箱配置失败',
    });
  }
}

/**
 * 处理 GET /v1/mail/config
 * 读取邮箱配置（脱敏，不返回密码）
 */
export async function handleMailConfigRead(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { readMailConfig } =
      await import('@openliri/office-mail/mail/api/mailApiService');
    const safeAccounts = await readMailConfig();

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        code: 200,
        message: 'ok',
        data: { accounts: safeAccounts },
      })
    );
  } catch (err) {
    await handleError(err, { module: 'mail:api', action: 'mail_config_read' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '读取邮箱配置失败',
    });
  }
}

/**
 * 处理 DELETE /v1/mail/config
 * 清除邮箱配置
 */
export async function handleMailConfigDelete(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const url = new URL(req.url!, `http://${req.headers.host}`);
    const accountId = url.searchParams.get('accountId') || undefined;
    const { deleteMailConfig } =
      await import('@openliri/office-mail/mail/api/mailApiService');
    const result = await deleteMailConfig(accountId);

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        code: 200,
        message: accountId ? '邮箱账户已删除' : '邮箱配置已清除',
        data: result,
      })
    );
  } catch (err) {
    await handleError(err, {
      module: 'mail:api',
      action: 'mail_config_delete',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '清除邮箱配置失败',
    });
  }
}

/**
 * 处理 POST /v1/mail/send
 * 用户面发送邮件
 */
export async function handleMailSend(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = JSON.parse(await readBody(req));

    const { sendMailFromApi } =
      await import('@openliri/office-mail/mail/api/mailApiService');
    const outcome = await sendMailFromApi(body);

    if (!outcome.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code: 400, message: outcome.message }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        code: 200,
        message: '邮件已发送',
        data: outcome.result,
      })
    );
  } catch (err) {
    await handleError(err, { module: 'mail:api', action: 'mail_send' });
    const message = (err as Error).message || '';
    const code = message.includes('MAIL_AUTH_FAILED')
      ? 400
      : message.includes('MAIL_SEND_FAILED')
        ? 500
        : 500;
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code, message: `发送失败：${message}` }));
  }
}

/**
 * 处理 DELETE /v1/mail/:id
 * 删除邮件（IMAP 删除 + 本地缓存移除）
 */
export async function handleMailDelete(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const uid = extractMailUid(req);

    const { deleteMailByUid } =
      await import('@openliri/office-mail/mail/api/mailApiService');
    await deleteMailByUid(uid);

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        code: 200,
        message: '邮件已删除',
      })
    );
  } catch (err) {
    await handleError(err, { module: 'mail:api', action: 'mail_delete' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '删除邮件失败',
    });
  }
}

/**
 * 处理 POST /v1/mail/refresh
 * 手动刷新收件箱（重新拉取 IMAP）
 */
export async function handleMailRefresh(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { refreshMailInbox } =
      await import('@openliri/office-mail/mail/api/mailApiService');
    const count = await refreshMailInbox();

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        code: 200,
        message: '收件箱已刷新',
        data: { count },
      })
    );
  } catch (err) {
    await handleError(err, { module: 'mail:api', action: 'mail_refresh' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '刷新收件箱失败',
    });
  }
}

/**
 * 处理 GET /v1/mail/inbox
 * 读取收件箱
 */
export async function handleMailInbox(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const url = new URL(req.url!, `http://${req.headers.host}`);
    const limit = parseInt(url.searchParams.get('limit') || '20');

    const { listMailInbox } =
      await import('@openliri/office-mail/mail/api/mailApiService');
    const mails = await listMailInbox(limit);

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: 'ok', data: { mails } }));
  } catch (err) {
    // 未配置邮箱账户时返回空收件箱（非错误状态）
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('未配置邮箱账户') || msg.includes('MAIL_AUTH_FAILED')) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          code: 200,
          message: '未配置邮箱账户',
          data: { mails: [] },
        })
      );
      return;
    }
    await handleError(err, { module: 'mail:api', action: 'mail_inbox' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取收件箱失败',
    });
  }
}

/**
 * 处理 GET /v1/mail/sent
 * 已发送邮件列表
 */
export async function handleMailSent(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { listSentMails } =
      await import('@openliri/office-mail/mail/api/mailApiService');
    const mails = await listSentMails();

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: 'ok', data: { mails } }));
  } catch (err) {
    await handleError(err, { module: 'mail:api', action: 'mail_sent' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取已发送失败',
    });
  }
}

// ==================== calendar 事件 API ====================

/**
 * 处理 GET /v1/calendar/events
 * 日程列表（支持 ?from=&to=&q= 查询参数）
 */
export async function handleCalendarList(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const url = new URL(req.url!, `http://${req.headers.host}`);
    const from = url.searchParams.get('from') || '';
    const to = url.searchParams.get('to') || '';
    const q = url.searchParams.get('q') || '';

    const { listCalendarEvents } =
      await import('@openliri/office-calendar/api/calendarApiService');
    const events = await listCalendarEvents({ from, to, q });

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: 'ok', data: { events } }));
  } catch (err) {
    await handleError(err, { module: 'calendar:api', action: 'calendar_list' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取日程列表失败',
    });
  }
}

/**
 * 处理 POST /v1/calendar/events
 * 添加日程
 */
export async function handleCalendarAdd(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = JSON.parse(await readBody(req));

    const { addCalendarEvent } =
      await import('@openliri/office-calendar/api/calendarApiService');
    const outcome = await addCalendarEvent(body);

    if (!outcome.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code: 400, message: outcome.message }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        code: 200,
        message: '日程已添加',
        data: { event: outcome.event },
      })
    );
  } catch (err) {
    await handleError(err, { module: 'calendar:api', action: 'calendar_add' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '添加日程失败',
    });
  }
}

/**
 * 处理 PUT /v1/calendar/events/:id
 * 更新日程
 */
export async function handleCalendarUpdate(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    // N-9：用 URL.pathname 提取 id，避免 query/尾斜杠污染（否则白名单校验 500）
    const url = new URL(req.url!, `http://${req.headers.host}`);
    const id = url.pathname.split('/v1/calendar/events/')[1];
    const body = JSON.parse(await readBody(req));

    const { updateCalendarEvent } =
      await import('@openliri/office-calendar/api/calendarApiService');
    await updateCalendarEvent(id, body);

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: '日程已更新', data: { id } }));
  } catch (err) {
    await handleError(err, {
      module: 'calendar:api',
      action: 'calendar_update',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '更新日程失败',
    });
  }
}

/**
 * 处理 DELETE /v1/calendar/events/:id
 * 删除日程
 */
export async function handleCalendarDelete(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    // N-9：用 URL.pathname 提取 id，避免 query 污染
    const url = new URL(req.url!, `http://${req.headers.host}`);
    const id = url.pathname.split('/v1/calendar/events/')[1];

    const { deleteCalendarEvent } =
      await import('@openliri/office-calendar/api/calendarApiService');
    await deleteCalendarEvent(id);

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 200, message: '日程已删除', data: { id } }));
  } catch (err) {
    await handleError(err, {
      module: 'calendar:api',
      action: 'calendar_delete',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '删除日程失败',
    });
  }
}

// ==================== 文档下载 API ====================

/**
 * 处理 POST /v1/doc/create
 * 创建文档：full（officecli 可用）与 degraded（officecli 缺失，走内置原生生成）均可创建，
 * 仅模块未就绪 / 类型非法时拒绝（OFF-20：与 doc_generate 的原生回退语义对齐）
 */
