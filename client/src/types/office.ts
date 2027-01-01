/**
 * 办公模块前端类型定义
 * 复用项目已有的 ApiResponse（src/types/api.ts）
 */

/** 文档项（来自 /v1/doc/status） */
export interface DocItem {
  name: string;
  size: number;
  mtime: number;
  /** 绝对路径（供文件预览读取内容/静态访问） */
  path?: string;
}

/** /v1/doc/status 响应类型 */
export interface DocStatusResponse {
  status?: string;
  officeCliInfo?: { installed?: boolean; version?: string };
  templateCount?: number;
  templates?: string[];
  documents?: DocItem[];
}

/** 远程模板条目（GET /v1/doc/templates/remote） */
export interface RemoteTemplateSummary {
  name: string;
  displayName?: string;
  outputFormat?: "docx" | "xlsx" | "pptx" | "md";
  description?: string;
  tags?: string[];
  version?: string;
  author?: string;
  previewImage?: string;
  url?: string;
  sha256?: string;
  /** 本地受管目录是否已安装该远程模板（不含内置模板） */
  installed: boolean;
  /** 已安装时的本地版本 */
  installedVersion?: string;
  /** 已安装且远端内容/版本已变化（重新安装即更新） */
  updateAvailable: boolean;
  source: "inline" | "remote";
}

/** GET /v1/doc/templates/remote 响应 data */
export interface RemoteTemplateListData {
  registryUrl: string | null;
  templates: RemoteTemplateSummary[];
  fromCache: boolean;
  stale: boolean;
  fetchedAt: string;
}

/** OfficeCLI 安装状态（GET /v1/officecli/status 数据源） */
export type OfficeCliInstallState = "idle" | "running" | "completed" | "failed";

/** OfficeCLI 检测结果 */
export interface OfficeCliInfo {
  installed: boolean;
  version?: string;
  path?: string;
  incompatible?: boolean;
}

/** OfficeCLI 版本约束 */
export interface OfficeCliVersionConstraint {
  minVersion: string;
  maxVersion: string;
  lastTested: string;
}

/** GET /v1/officecli/status 响应 */
export interface OfficeCliInstallStatus {
  state: OfficeCliInstallState;
  info: OfficeCliInfo;
  constraint: OfficeCliVersionConstraint;
  startedAt: number | null;
  finishedAt: number | null;
  error?: string;
}

/** 邮件项（来自 /v1/mail/inbox） */
export interface MailItem {
  subject: string;
  from: string;
  date: string;
  uid?: number;
  messageId?: string;
  /** 已发送条目：收件人 / 发送时间（与后端 SentMailEntry 对齐） */
  to?: string;
  sentAt?: string;
  /** 正文纯文本（后端 EmailReader 解析 IMAP body，无正文时回退主题） */
  snippet?: string;
  /** issue #682：详情接口返回的完整纯文本正文 */
  body?: string;
  /** issue #682：附件元数据 */
  attachments?: Array<{
    filename: string;
    contentType?: string;
    sizeBytes?: number;
    /** IMAP bodyStructure part 路径，用于按需下载 */
    part?: string;
  }>;
}

/** 邮件配置提交参数 */
export interface MailConfigPayload {
  provider: string;
  authMethod: string;
  emailAddress: string;
  password?: string;
  smtpHost?: string;
  smtpPort?: number;
  imapHost?: string;
  imapPort?: number;
  /** issue #633：指定则按账户 upsert（保留其它账户） */
  accountId?: string;
}

/** 邮件配置响应 */
export interface MailConfigResponse {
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
}

/** 日历事件项（来自 /v1/calendar/events） */
export interface CalendarEventItem {
  id: string;
  summary: string;
  start: string;
  end: string;
  description?: string;
  location?: string;
  /** issue #635：全天事件 / 重复规则 / 展开实例关联原始 id */
  allDay?: boolean;
  recurrence?: string;
  exdates?: string[];
  seriesId?: string;
  status?: EventStatus;
  priority?: number;
  tags?: string[];
  completedAt?: string;
  reminderMinutes?: number[];
}

/** 事件来源类型 */
export type EventSource = "manual" | "cron" | "ai";

/** 事件状态类型 */
export type EventStatus =
  "pending" | "in_progress" | "completed" | "cancelled" | "overdue";

/** 统一日历事件（来自 /v1/calendar/merged） */
export interface UnifiedCalendarEvent {
  date: string;
  time?: string;
  /** issue #635：全天事件标记 */
  allDay?: boolean;
  summary: string;
  source: EventSource;
  sourceId: string;
  details?: string;
  state?: string;
  draggable: boolean;
  action: {
    type: "edit" | "navigate-cron" | "navigate-chat";
    label: string;
    payload: { id: string };
  };
  /** 事件状态 */
  status?: EventStatus;
  /** 优先级 1-5 */
  priority?: number;
  /** 标签 */
  tags?: string[];
  /** 完成时间 */
  completedAt?: string;
}

/** Cron 日历事件（merged 响应中的 cronEvents） */
export interface CronCalendarEvent {
  jobId: string;
  calendarEventId?: string;
  taskDetailUrl?: string;
  name: string;
  schedule: string;
  cronExpression: string;
  occurrences: Array<{
    date: string;
    time: string;
  }>;
  state: string;
  canRunNow: boolean;
  truncated: boolean;
}

/** AI 日程事件（merged 响应中的 aiSchedules） */
export interface AIScheduleEvent {
  id: string;
  calendarEventId: string;
  date: string;
  time?: string;
  summary: string;
  sessionId?: string;
  conversationSnippet?: string;
  source: "ai";
}

/** 聚合日历响应 */
export interface MergedCalendarResponse {
  data: {
    calendarEvents: CalendarEventItem[];
    cronEvents: CronCalendarEvent[];
    aiSchedules: AIScheduleEvent[];
  };
  errors: Array<{
    source: EventSource;
    code: string;
    message: string;
  }>;
  timestamp: string;
}

/** 办公文件类型（AI 文件上下文） */
export type OfficeFileExt = "docx" | "xlsx" | "pptx" | "pdf" | "other";

/** 预览位置锚点（由三件套渲染器只读上报，供右侧 AI 助手附带文件上下文） */
export interface OfficePdfFormFieldSummary {
  name: string;
  type: "text" | "checkbox" | "dropdown" | "radio" | "optionList" | "other";
  value?: string | boolean | string[];
  options?: string[];
  required?: boolean;
  readOnly?: boolean;
}

export interface OfficePdfOverlaySummary {
  revision: number;
  action: string;
  page?: number;
  text?: string;
}

export type OfficeViewAnchor =
  | { kind: "docx"; page?: number; paragraphIndex?: number }
  | {
      kind: "xlsx";
      sheetIndex: number;
      sheetName: string;
      /** A1 表示法（如 B2:D8），未选中单元格时省略 */
      range?: string;
      activeCell?: string;
      selectionText?: string;
    }
  | {
      kind: "pptx";
      slideIndex: number;
      slideCount: number;
      slideTitle?: string;
      selectedText?: string;
    }
  | {
      kind: "pdf";
      /** 1-based 当前页 */
      page: number;
      pageCount?: number;
      selectedText?: string;
      /** 页内区域（PDF 坐标 pt，左下角原点），由拖拽高亮/区域选择产生 */
      region?: { x: number; y: number; width: number; height: number };
      /** 当前 PDF 可填写表单字段摘要（供 AI 识别字段并填写） */
      formFields?: OfficePdfFormFieldSummary[];
      /** 当前 PDF 草稿叠加对象摘要（供 AI 引用/更新/删除） */
      overlays?: OfficePdfOverlaySummary[];
      /** 当前选中的叠加对象 revision 列表（供 AI 定位用户当前编辑对象） */
      selectedOverlays?: number[];
    };

export type OfficeContextRefSource =
  "current-file" | "selection" | "file-picker";

/** 单条用户消息最多附带文件上下文引用数 */
export const OFFICE_CONTEXT_MAX_REFS = 5;

/** AI 回答定位标记解析出的目标位置（不含运行时工作表下标） */
export type OfficeFocusTarget =
  | { kind: "xlsx"; sheetName: string; range?: string; activeCell?: string }
  | { kind: "pptx"; slideIndex: number }
  | { kind: "docx"; page?: number; paragraphIndex?: number }
  | { kind: "pdf"; page: number };

/** 待当前文件渲染器消费的一次性定位请求 */
export interface OfficePendingFocus {
  fileId: string;
  target: OfficeFocusTarget;
}

/** 用户消息附带的文件上下文引用 */
export interface OfficeContextRef {
  id: string;
  file: {
    id: string;
    name: string;
    path?: string;
    ext: OfficeFileExt;
    mtime?: number;
    size?: number;
  };
  anchor?: OfficeViewAnchor;
  excerpt?: string;
  source: OfficeContextRefSource;
  /** 当前活动编辑草稿会话（AI 编辑据此写入草稿） */
  editSessionId?: string;
  /** 发送消息时的草稿修订号（expected_revision 参考） */
  revision?: number;
  /** 最近草稿操作摘要（编号/来源/说明，供 AI 理解近期修改上下文） */
  recentDraftOperations?: string[];
}

export interface OfficeContextFileLike {
  id?: string;
  name: string;
  path?: string;
  mtime?: number;
  size?: number;
}

/** 多级历史版本条目（GET /v1/doc/history；version 与 undo 参数同索引） */
export interface DocHistoryVersion {
  version: number;
  id: string;
  timestamp: number;
  operation: string;
  label?: string;
  fileName: string;
  beforeBytes: number;
  afterBytes: number;
  sessionId: string;
  restorable: boolean;
}

/** AI 编辑变更摘要（office:edit 工具结果 changeSummary 的前端投影） */
export interface OfficeEditChangeSummary {
  /** text = 文本级差异；coarse = 仅文件元数据摘要（视图不可用） */
  mode: "text" | "coarse";
  changed: boolean;
  summary: string;
  beforeBytes?: number;
  afterBytes?: number;
  addedCount?: number;
  removedCount?: number;
  additions?: string[];
  removals?: string[];
  note?: string;
}

/** 助手消息下的「改动卡片」（可展开差异；点击文件名定位预览） */
export interface OfficeEditCard {
  id: string;
  /** 编辑后的文件绝对路径（结果 file/filePath；草稿模式为原文件路径） */
  file: string;
  fileName: string;
  op: string;
  saveMode: "copy" | "overwrite" | "draft";
  overwritten: boolean;
  changeSummary: OfficeEditChangeSummary;
  diffRef?: string;
  reference?: string;
  editSessionId?: string;
  revision?: number;
}

export type OfficeEditSessionStatus =
  | "active"
  | "committed"
  | "discarded"
  | "conflict";

export interface OfficeEditOperationRecord {
  revision: number;
  origin: "user" | "ai";
  op: string;
  summary: string;
  timestamp: number;
  changeSummary?: OfficeEditChangeSummary;
  reference?: string;
  sourceToolUseId?: string;
}

/** 共享编辑草稿会话（/v1/doc/edit-sessions*） */
export interface OfficeEditSession {
  id: string;
  filePath: string;
  fileName: string;
  format: "docx" | "xlsx" | "pptx" | "pdf";
  baseFingerprint?: {
    size: number;
    mtimeMs: number;
    sha256: string;
  };
  draftPath: string;
  draftRelativePath: string;
  revision: number;
  status: OfficeEditSessionStatus;
  createdAt: number;
  updatedAt: number;
  operations: OfficeEditOperationRecord[];
  redoStack?: Array<{ revision: number }>;
}

export interface OfficeEditOperationResult {
  sessionId: string;
  revision: number;
  applied: boolean;
  undone?: boolean;
  redone?: boolean;
  changeSummary?: OfficeEditChangeSummary;
  reference?: string;
  output?: string;
}

/** PDF AcroForm 字段信息（草稿会话表单字段读取） */
export interface OfficePdfFormFieldWidget {
  pageIndex: number;
  x: number;
  y: number;
  width: number;
  height: number;
  option?: string;
}

export interface OfficePdfOverlayInfo {
  /** 原始叠加操作 revision（update_overlay / delete_overlay 以此为目标） */
  revision: number;
  action: string;
  summary: string;
  page: number;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  text?: string;
  color?: string;
  opacity?: number;
  fontSize?: number;
  rotation?: number;
  imagePath?: string;
  fontPath?: string;
  borderWidth?: number;
  borderColor?: string;
  fillColor?: string;
  bold?: boolean;
  textAlign?: string;
  annotationType?: string;
  borderRadius?: number;
  borderStyle?: string;
  textShadow?: boolean;
  textStroke?: boolean;
  textShadowColor?: string;
  textShadowOffset?: number;
  textShadowAngle?: number;
  textStrokeColor?: string;
  textStrokeWidth?: number;
  gradientStartColor?: string;
  gradientEndColor?: string;
  reference?: string;
}

export interface OfficePdfFormField {
  name: string;
  type: "text" | "checkbox" | "dropdown" | "radio" | "optionList" | "other";
  value?: string | boolean | string[];
  options?: string[];
  widgets?: OfficePdfFormFieldWidget[];
  readOnly?: boolean;
  required?: boolean;
}

export interface OfficeEditCommitOptions {
  mode?: "overwrite" | "copy";
  /** 仅 copy 模式：输出目录内的副本文件名 */
  filename?: string;
}

export interface OfficeEditCommitResult {
  sessionId: string;
  revision: number;
  filePath: string;
  mode?: "overwrite" | "copy";
  savedAsCopy?: boolean;
  originalFilePath?: string;
  historyEntryId?: string;
  beforeSha256?: string | null;
  afterSha256?: string;
}
