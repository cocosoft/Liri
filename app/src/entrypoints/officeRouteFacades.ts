// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Office 领域路由分发门面（2026-12-27，P1-2 切片 12）
 *
 * 原先位于 infrastructure `auth-access-routes.ts` 内并通过 40 处 `await import('@modules/doc')`
 * 访问 app 层 handler（`infrastructure -> doc` 动态跨层）。现整体迁入入口层门面，
 * 由 `CoreApiAppDeps.officeRoutes` 注入；保持原有 doc → mail → calendar 顺序与惰性加载时机。
 */

import type http from 'http';
/** T3（2026-11-17）：Office CLI 与 doc 模块 API（原样搬出）。 */
async function dispatchOfficeDocRoutes(
  method: string,
  url: string,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<boolean> {
  if (method === 'GET' && url === '/v1/officecli/status') {
    const { handleOfficeCLIStatus } = await import('@modules/doc');
    await handleOfficeCLIStatus(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/officecli/install') {
    const { handleOfficeCLIInstall } = await import('@modules/doc');
    await handleOfficeCLIInstall(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/officecli/install/cancel') {
    const { handleOfficeCLICancel } = await import('@modules/doc');
    await handleOfficeCLICancel(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/doc/status') {
    const { handleDocStatus } = await import('@modules/doc');
    await handleDocStatus(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/doc/capabilities') {
    const { handleDocCapabilities } = await import('@modules/doc');
    await handleDocCapabilities(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/doc/detect') {
    const { handleDocDetect } = await import('@modules/doc');
    await handleDocDetect(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/doc/templates/remote') {
    const { handleDocRemoteTemplatesList } = await import('@modules/doc');
    await handleDocRemoteTemplatesList(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/doc/templates/remote/install') {
    const { handleDocRemoteTemplateInstall } = await import('@modules/doc');
    await handleDocRemoteTemplateInstall(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/doc/templates/remote/uninstall') {
    const { handleDocRemoteTemplateUninstall } = await import('@modules/doc');
    await handleDocRemoteTemplateUninstall(req, res);
    return true;
  }
  if (method === 'GET' && url.startsWith('/v1/doc/history')) {
    const { handleDocHistory } = await import('@modules/doc');
    await handleDocHistory(req, res);
    return true;
  }
  {
    const pathname = url.split('?')[0] ?? url;
    if (method === 'POST' && pathname === '/v1/doc/edit-sessions') {
      const { handleDocEditSessionCreate } = await import('@modules/doc');
      await handleDocEditSessionCreate(req, res);
      return true;
    }
    if (
      method === 'GET' &&
      /^\/v1\/doc\/edit-sessions\/[^/]+$/.test(pathname)
    ) {
      const { handleDocEditSessionGet } = await import('@modules/doc');
      await handleDocEditSessionGet(req, res);
      return true;
    }
    if (method === 'GET' && pathname === '/v1/doc/pdf-form-fields') {
      const { handleDocPdfFormFieldsByPath } = await import('@modules/doc');
      await handleDocPdfFormFieldsByPath(req, res);
      return true;
    }
    if (
      method === 'GET' &&
      /^\/v1\/doc\/edit-sessions\/[^/]+\/form-fields$/.test(pathname)
    ) {
      const { handleDocEditSessionFormFields } = await import('@modules/doc');
      await handleDocEditSessionFormFields(req, res);
      return true;
    }
    if (
      method === 'GET' &&
      /^\/v1\/doc\/edit-sessions\/[^/]+\/overlays$/.test(pathname)
    ) {
      const { handleDocEditSessionOverlays } = await import('@modules/doc');
      await handleDocEditSessionOverlays(req, res);
      return true;
    }
    if (
      method === 'POST' &&
      /^\/v1\/doc\/edit-sessions\/[^/]+\/operations$/.test(pathname)
    ) {
      const { handleDocEditSessionApplyOperation } =
        await import('@modules/doc');
      await handleDocEditSessionApplyOperation(req, res);
      return true;
    }
    if (
      method === 'POST' &&
      /^\/v1\/doc\/edit-sessions\/[^/]+\/undo$/.test(pathname)
    ) {
      const { handleDocEditSessionUndo } = await import('@modules/doc');
      await handleDocEditSessionUndo(req, res);
      return true;
    }
    if (
      method === 'POST' &&
      /^\/v1\/doc\/edit-sessions\/[^/]+\/redo$/.test(pathname)
    ) {
      const { handleDocEditSessionRedo } = await import('@modules/doc');
      await handleDocEditSessionRedo(req, res);
      return true;
    }
    if (
      method === 'POST' &&
      /^\/v1\/doc\/edit-sessions\/[^/]+\/commit$/.test(pathname)
    ) {
      const { handleDocEditSessionCommit } = await import('@modules/doc');
      await handleDocEditSessionCommit(req, res);
      return true;
    }
    if (
      method === 'POST' &&
      /^\/v1\/doc\/edit-sessions\/[^/]+\/rebase$/.test(pathname)
    ) {
      const { handleDocEditSessionRebase } = await import('@modules/doc');
      await handleDocEditSessionRebase(req, res);
      return true;
    }
    if (
      method === 'POST' &&
      /^\/v1\/doc\/edit-sessions\/[^/]+\/discard$/.test(pathname)
    ) {
      const { handleDocEditSessionDiscard } = await import('@modules/doc');
      await handleDocEditSessionDiscard(req, res);
      return true;
    }
  }
  if (method === 'POST' && url === '/v1/doc/undo') {
    const { handleDocUndo } = await import('@modules/doc');
    await handleDocUndo(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/doc/edit') {
    const { handleDocEdit } = await import('@modules/doc');
    await handleDocEdit(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/doc/create') {
    const { handleDocCreate } = await import('@modules/doc');
    await handleDocCreate(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/doc/rename') {
    const { handleDocRename } = await import('@modules/doc');
    await handleDocRename(req, res);
    return true;
  }
  if (method === 'DELETE' && url.startsWith('/v1/doc/delete')) {
    const { handleDocDelete } = await import('@modules/doc');
    await handleDocDelete(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/doc/upload') {
    const { handleDocUpload } = await import('@modules/doc');
    await handleDocUpload(req, res);
    return true;
  }
  if (method === 'GET' && url.startsWith('/v1/doc/download')) {
    const { handleDocDownload } = await import('@modules/doc');
    await handleDocDownload(req, res);
    return true;
  }
  if (method === 'GET' && url.startsWith('/v1/doc/export')) {
    const { handleDocExport } = await import('@modules/doc');
    await handleDocExport(req, res);
    return true;
  }
  if (method === 'GET' && url.startsWith('/v1/doc/print')) {
    const { handleDocPrint } = await import('@modules/doc');
    await handleDocPrint(req, res);
    return true;
  }
  if (method === 'GET' && url.startsWith('/v1/doc/graph')) {
    const { handleDocGraph } = await import('@modules/doc');
    await handleDocGraph(req, res);
    return true;
  }
  return false;
}

/** T3（2026-11-17）：mail 模块 API（原样搬出；`config` 精确匹配先于泛匹配）。 */
async function dispatchMailRoutes(
  method: string,
  url: string,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<boolean> {
  if (method === 'GET' && url === '/v1/mail/status') {
    const { handleMailStatus } = await import('@modules/doc');
    await handleMailStatus(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/mail/config') {
    const { handleMailConfig } = await import('@modules/doc');
    await handleMailConfig(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/mail/config') {
    const { handleMailConfigRead } = await import('@modules/doc');
    await handleMailConfigRead(req, res);
    return true;
  }
  if (method === 'DELETE' && url === '/v1/mail/config') {
    const { handleMailConfigDelete } = await import('@modules/doc');
    await handleMailConfigDelete(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/mail/send') {
    const { handleMailSend } = await import('@modules/doc');
    await handleMailSend(req, res);
    return true;
  }
  if (method === 'GET' && url.startsWith('/v1/mail/inbox')) {
    const { handleMailInbox } = await import('@modules/doc');
    await handleMailInbox(req, res);
    return true;
  }
  if (
    method === 'GET' &&
    (/^\/v1\/mail\/[^/]+\/attachments\/[^/]+$/.test(url) ||
      /^\/v1\/mail\/[^/]+\/attachment$/.test(url))
  ) {
    const { handleMailAttachmentDownload } = await import('@modules/doc');
    await handleMailAttachmentDownload(req, res);
    return true;
  }
  if (method === 'GET' && url.startsWith('/v1/mail/search')) {
    const { handleMailSearch } = await import('@modules/doc');
    await handleMailSearch(req, res);
    return true;
  }
  if (method === 'GET' && url.startsWith('/v1/mail/sent')) {
    const { handleMailSent } = await import('@modules/doc');
    await handleMailSent(req, res);
    return true;
  }
  if (method === 'GET' && /^\/v1\/mail\/[^/]+$/.test(url)) {
    const { handleMailDetail } = await import('@modules/doc');
    await handleMailDetail(req, res);
    return true;
  }
  if (
    method === 'PATCH' &&
    url.startsWith('/v1/mail/') &&
    url.endsWith('/read')
  ) {
    const { handleMailPatchRead } = await import('@modules/doc');
    await handleMailPatchRead(req, res);
    return true;
  }
  if (
    method === 'DELETE' &&
    url.startsWith('/v1/mail/') &&
    url !== '/v1/mail/config'
  ) {
    const { handleMailDelete } = await import('@modules/doc');
    await handleMailDelete(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/mail/refresh') {
    const { handleMailRefresh } = await import('@modules/doc');
    await handleMailRefresh(req, res);
    return true;
  }
  return false;
}

/** T3（2026-11-17）：calendar 模块 API（原样搬出；精确匹配在前、带参在后）。 */
async function dispatchCalendarRoutes(
  method: string,
  url: string,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<boolean> {
  // 精确匹配在前，避免被 startsWith 误匹配
  if (method === 'GET' && url === '/v1/calendar/status') {
    const { handleCalendarStatus } = await import('@modules/doc');
    await handleCalendarStatus(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/calendar/events') {
    const { handleCalendarList } = await import('@modules/doc');
    await handleCalendarList(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/calendar/events') {
    const { handleCalendarAdd } = await import('@modules/doc');
    await handleCalendarAdd(req, res);
    return true;
  }
  // 新端点：状态更新和超时检测（必须在泛匹配 /v1/calendar/events/ 之前）
  if (method === 'POST' && url === '/v1/calendar/events/batch-status') {
    const { handleCalendarBatchStatus } = await import('@modules/doc');
    await handleCalendarBatchStatus(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/calendar/overdue-check') {
    const { handleCalendarOverdueCheck } = await import('@modules/doc');
    await handleCalendarOverdueCheck(req, res);
    return true;
  }
  if (
    method === 'PATCH' &&
    url.match(/^\/v1\/calendar\/events\/(.+)\/status$/)
  ) {
    const { handleCalendarUpdateStatus } = await import('@modules/doc');
    await handleCalendarUpdateStatus(req, res);
    return true;
  }
  // 带参数匹配在后（export/:id 在 events/:id 之前避免 export 被 events 匹配）
  if (method === 'GET' && url.startsWith('/v1/calendar/export/')) {
    const { handleCalendarExport } = await import('@modules/doc');
    await handleCalendarExport(req, res);
    return true;
  }
  if (method === 'PUT' && url.startsWith('/v1/calendar/events/')) {
    const { handleCalendarUpdate } = await import('@modules/doc');
    await handleCalendarUpdate(req, res);
    return true;
  }
  if (method === 'DELETE' && url.startsWith('/v1/calendar/events/')) {
    const { handleCalendarDelete } = await import('@modules/doc');
    await handleCalendarDelete(req, res);
    return true;
  }
  if (method === 'GET' && url.startsWith('/v1/calendar/merged')) {
    const { handleCalendarMerged } = await import('@modules/doc');
    await handleCalendarMerged(req, res);
    return true;
  }
  return false;
}
/** 统一顺序分发（与 auth-access-routes 原三段调用逐字等价） */
export async function dispatchOfficeRoutes(
  method: string,
  url: string,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<boolean> {
  if (await dispatchOfficeDocRoutes(method, url, req, res)) return true;
  if (await dispatchMailRoutes(method, url, req, res)) return true;
  if (await dispatchCalendarRoutes(method, url, req, res)) return true;
  return false;
}

/** 组合根门面工厂（CoreApiAppDeps.officeRoutes） */
export function createOfficeRouteFacade(): () => Promise<{
  dispatch(
    method: string,
    url: string,
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<boolean>;
}> {
  return async () => ({ dispatch: dispatchOfficeRoutes });
}
