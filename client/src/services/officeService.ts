/**
 * 办公模块 API Service 层
 * 委托项目已有的 httpClient（自动处理 X-API-Key、超时、错误解析）
 */

import { http } from "./httpClient";
import { ENDPOINTS } from "./endpoints";
import type {
  DocStatusResponse,
  MailConfigPayload,
  MailItem,
  CalendarEventItem,
  MergedCalendarResponse,
  OfficeCliInstallStatus,
  RemoteTemplateListData,
  RemoteTemplateSummary,
} from "../types/office";

/** 后端统一响应信封（{ code, message, data }） */
type ApiEnvelope<T> = { code: number; message: string; data: T };

export const officeService = {
  // ==================== 文档 ====================

  getDocStatus: () =>
    http.get<ApiEnvelope<DocStatusResponse>>(ENDPOINTS.doc.status),

  // ==================== 远程文档模板注册表 ====================

  /** 列出远程模板注册表（?refresh=1 强制刷新；?q= 过滤） */
  getRemoteTemplates: (opts?: { refresh?: boolean; q?: string }) => {
    const params = new URLSearchParams();
    if (opts?.refresh) params.set("refresh", "1");
    if (opts?.q) params.set("q", opts.q);
    const qs = params.toString();
    return http.get<ApiEnvelope<RemoteTemplateListData>>(
      `${ENDPOINTS.doc.remoteTemplates}${qs ? `?${qs}` : ""}`,
    );
  },

  /** 安装/更新远程模板（admin） */
  installRemoteTemplate: (name: string) =>
    http.post<ApiEnvelope<{ template: RemoteTemplateSummary }>>(
      ENDPOINTS.doc.remoteTemplateInstall,
      { name },
    ),

  /** 卸载已安装的远程模板（admin） */
  uninstallRemoteTemplate: (name: string) =>
    http.post<ApiEnvelope<{ name: string }>>(
      ENDPOINTS.doc.remoteTemplateUninstall,
      { name },
    ),

  // ==================== OfficeCLI 安装管理 ====================

  /** 获取 OfficeCLI 安装状态（检测结果 + 安装进度 + 版本约束） */
  getOfficeCLIStatus: () =>
    http.get<ApiEnvelope<OfficeCliInstallStatus>>(ENDPOINTS.officecli.status),

  /** 触发 OfficeCLI 安装（异步后台执行，返回当前状态） */
  installOfficeCLI: () =>
    http.post<ApiEnvelope<OfficeCliInstallStatus>>(ENDPOINTS.officecli.install),

  /** 取消正在进行的 OfficeCLI 安装（幂等：未在安装中时返回当前状态） */
  cancelOfficeCLI: () =>
    http.post<ApiEnvelope<OfficeCliInstallStatus>>(ENDPOINTS.officecli.cancel),

  // ==================== 邮件 ====================

  getMailStatus: () =>
    http.get<ApiEnvelope<{ status: string; accountCount: number }>>(
      ENDPOINTS.mail.status,
    ),

  getMailConfig: () =>
    http.get<
      ApiEnvelope<{
        accounts: Array<{
          id?: string;
          provider: string;
          user: string;
          authMethod: string;
          smtpHost?: string;
          smtpPort?: number;
          imapHost?: string;
          imapPort?: number;
        }>;
      }>
    >(ENDPOINTS.mail.config),

  saveMailConfig: (p: MailConfigPayload) =>
    http.post<ApiEnvelope<{ accountCount: number }>>(ENDPOINTS.mail.config, p),

  deleteMailConfig: (accountId?: string) =>
    http.delete<ApiEnvelope<unknown>>(
      accountId
        ? `${ENDPOINTS.mail.config}?accountId=${encodeURIComponent(accountId)}`
        : ENDPOINTS.mail.config,
    ),

  sendMail: (p: {
    to: string;
    subject: string;
    body: string;
    cc?: string[];
    htmlBody?: string;
    attachments?: { path: string; filename?: string }[];
    accountId?: string;
  }) => http.post<ApiEnvelope<{ messageId: string }>>(ENDPOINTS.mail.send, p),

  getMailInbox: (limit = 20) =>
    http.get<ApiEnvelope<{ mails: MailItem[] }>>(
      `${ENDPOINTS.mail.inbox}?limit=${limit}`,
    ),

  getMailSent: (limit = 20) =>
    http.get<ApiEnvelope<{ mails: MailItem[] }>>(
      `${ENDPOINTS.mail.sent}?limit=${limit}`,
    ),

  searchMail: (q: string, limit = 20) =>
    http.get<ApiEnvelope<{ mails: MailItem[] }>>(
      `${ENDPOINTS.mail.search}?q=${encodeURIComponent(q)}&limit=${limit}`,
    ),

  getMailDetail: (id: string) =>
    http.get<ApiEnvelope<{ mail: MailItem }>>(ENDPOINTS.mail.byId(id)),

  downloadMailAttachment: (id: string, part: string) =>
    http.get<Blob>(ENDPOINTS.mail.attachment(id, part), {
      timeout: 30000,
      responseType: "blob",
    }),

  deleteMail: (id: string) =>
    http.delete<ApiEnvelope<{ id: string }>>(ENDPOINTS.mail.byId(id)),

  patchMailRead: (id: string, read: boolean) =>
    http.patch<ApiEnvelope<{ id: string }>>(ENDPOINTS.mail.read(id), { read }),

  // ==================== 日历 ====================

  getCalendarStatus: () =>
    http.get<ApiEnvelope<{ status: string }>>(ENDPOINTS.calendar.status),

  getCalendarEvents: () =>
    http.get<ApiEnvelope<{ events: CalendarEventItem[] }>>(
      ENDPOINTS.calendar.events,
    ),

  addCalendarEvent: (e: Record<string, unknown>) =>
    http.post<ApiEnvelope<{ event: CalendarEventItem }>>(
      ENDPOINTS.calendar.events,
      e,
    ),

  updateCalendarEvent: (id: string, u: Record<string, unknown>) =>
    http.put<ApiEnvelope<{ id: string }>>(ENDPOINTS.calendar.eventById(id), u),

  deleteCalendarEvent: (id: string) =>
    http.delete<ApiEnvelope<{ id: string }>>(ENDPOINTS.calendar.eventById(id)),

  /** 导出 .ics 文件（走 httpClient 携带鉴权头，返回 Blob） */
  exportCalendarEvent: (id: string) =>
    http.get<Blob>(ENDPOINTS.calendar.exportEvent(id), {
      timeout: 15000,
      responseType: "blob",
    }),

  /** 获取聚合日历数据（三源：手动+Cron+AI） */
  getCalendarMerged: (
    start: string,
    end: string,
    timezone?: string,
    q?: string,
  ) => {
    const tz = timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    return http.get<ApiEnvelope<MergedCalendarResponse>>(
      `${ENDPOINTS.calendar.merged}?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}&timezone=${encodeURIComponent(tz)}${q ? `&q=${encodeURIComponent(q)}` : ""}`,
    );
  },

  /** 更新日程状态 */
  updateCalendarEventStatus: (id: string, status: string) =>
    http.patch<ApiEnvelope<{ event: CalendarEventItem }>>(
      ENDPOINTS.calendar.eventStatus(id),
      { status },
    ),

  /** 批量更新日程状态 */
  batchUpdateCalendarEventStatus: (ids: string[], status: string) =>
    http.post<ApiEnvelope<{ updated: number; total: number }>>(
      ENDPOINTS.calendar.eventsBatchStatus,
      { ids, status },
    ),

  /** 触发超时检测 */
  checkCalendarOverdue: () =>
    http.get<ApiEnvelope<{ overdueCount: number; overdueIds: string[] }>>(
      ENDPOINTS.calendar.overdueCheck,
    ),
};
