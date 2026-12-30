/**
 * W4：mail-calendar-mcp 工具定义与执行适配。
 *
 * 独立 MCP 进程不持有宿主权限/审批/凭据事实源；真实 SMTP/IMAP/CalDAV 适配器由
 * 宿主注入（测试或宿主桥接），未注入时返回结构化 env_unavailable，不伪造成功。
 */

import { isAbsolute, relative, resolve } from 'node:path';
import type {
  CallToolResult,
  Tool as McpToolDefinition,
} from '@modelcontextprotocol/sdk/types.js';

const MAIL_CALENDAR_DESCRIPTION_LIMIT = 800;

export const MAIL_CALENDAR_MCP_TOOL_NAMES = [
  'mail_send',
  'calendar_add',
  'calendar_list',
  'calendar_update',
  'calendar_delete',
] as const;

export type MailCalendarMcpToolName =
  (typeof MAIL_CALENDAR_MCP_TOOL_NAMES)[number];

export interface MailSendInput {
  to: string | string[];
  subject: string;
  body: string;
  cc?: string[];
  attachments?: string[];
}

export interface CalendarEventInput {
  id?: string;
  summary: string;
  start: string;
  end: string;
  description?: string;
  location?: string;
  attendees?: string[];
}

export interface CalendarListInput {
  start?: string;
  end?: string;
}

export interface MailCalendarAdapter {
  sendMail(args: MailSendInput): Promise<unknown>;
  addEvent(event: CalendarEventInput): Promise<unknown>;
  listEvents(input?: CalendarListInput): Promise<unknown>;
  updateEvent(event: CalendarEventInput): Promise<unknown>;
  deleteEvent(id: string): Promise<unknown>;
}

export interface MailCalendarToolOptions {
  workspaceRoot: string;
  adapter?: MailCalendarAdapter;
  signal?: AbortSignal;
}

interface ParamDef {
  name: string;
  type: string;
  description: string;
  required?: boolean;
}

interface ToolSpec {
  name: MailCalendarMcpToolName;
  liriName: string;
  description: string;
  params: readonly ParamDef[];
}

const TOOL_SPECS: readonly ToolSpec[] = [
  {
    name: 'mail_send',
    liriName: 'mail:send',
    description:
      'Send an email with SMTP/IMAP backend. Attachments must stay inside the host-approved workspace root. Returns messageId/accepted; never returns credentials.',
    params: [
      {
        name: 'to',
        type: 'string',
        description: 'Recipient address(es)',
        required: true,
      },
      {
        name: 'subject',
        type: 'string',
        description: 'Subject',
        required: true,
      },
      {
        name: 'body',
        type: 'string',
        description: 'Body (Markdown/text)',
        required: true,
      },
      { name: 'cc', type: 'array', description: 'CC addresses' },
      {
        name: 'attachments',
        type: 'array',
        description: 'Workspace attachment paths',
      },
    ],
  },
  {
    name: 'calendar_add',
    liriName: 'calendar:add',
    description:
      'Create a calendar event (ICS-compatible fields). Returns the created event id and normalized timestamps.',
    params: [
      {
        name: 'summary',
        type: 'string',
        description: 'Event title',
        required: true,
      },
      {
        name: 'start',
        type: 'string',
        description: 'ISO 8601 start',
        required: true,
      },
      {
        name: 'end',
        type: 'string',
        description: 'ISO 8601 end',
        required: true,
      },
      { name: 'description', type: 'string', description: 'Event description' },
      { name: 'location', type: 'string', description: 'Event location' },
      { name: 'attendees', type: 'array', description: 'Attendee addresses' },
    ],
  },
  {
    name: 'calendar_list',
    liriName: 'calendar:list',
    description:
      'List calendar events optionally filtered by ISO 8601 start/end range. Read-only.',
    params: [
      { name: 'start', type: 'string', description: 'Range start (ISO 8601)' },
      { name: 'end', type: 'string', description: 'Range end (ISO 8601)' },
    ],
  },
  {
    name: 'calendar_update',
    liriName: 'calendar:update',
    description:
      'Update an existing calendar event by id. Requires summary/start/end; returns updated event reference.',
    params: [
      { name: 'id', type: 'string', description: 'Event id', required: true },
      {
        name: 'summary',
        type: 'string',
        description: 'Event title',
        required: true,
      },
      {
        name: 'start',
        type: 'string',
        description: 'ISO 8601 start',
        required: true,
      },
      {
        name: 'end',
        type: 'string',
        description: 'ISO 8601 end',
        required: true,
      },
      { name: 'description', type: 'string', description: 'Event description' },
      { name: 'location', type: 'string', description: 'Event location' },
    ],
  },
  {
    name: 'calendar_delete',
    liriName: 'calendar:delete',
    description:
      'Delete a calendar event by id. Destructive; host approval must be checked before invocation.',
    params: [
      { name: 'id', type: 'string', description: 'Event id', required: true },
    ],
  },
];

export function getMailCalendarMcpToolDefinitions(): McpToolDefinition[] {
  return TOOL_SPECS.map((spec) => {
    const properties: Record<string, { type: string; description: string }> =
      {};
    const required: string[] = [];
    for (const param of spec.params) {
      properties[param.name] = {
        type: param.type,
        description: param.description,
      };
      if (param.required) required.push(param.name);
    }
    return {
      name: spec.name,
      description: spec.description.slice(0, MAIL_CALENDAR_DESCRIPTION_LIMIT),
      inputSchema: {
        type: 'object' as const,
        properties,
        ...(required.length > 0 ? { required } : {}),
      },
    };
  });
}

function errorResult(
  failureKind: string,
  message: string,
  retryable = false
): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          ok: false,
          error: { message },
          failureKind,
          retryable,
          backend: 'mcp' as const,
        }),
      },
    ],
  };
}

function successResult(data: unknown): CallToolResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({ ok: true, data, backend: 'mcp' as const }),
      },
    ],
  };
}

function normalizeToolName(name: string): string {
  if ((MAIL_CALENDAR_MCP_TOOL_NAMES as readonly string[]).includes(name)) {
    return name;
  }
  return name.replace(/:/gu, '_');
}

function stringArray(value: unknown): string[] | undefined {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    return value as string[];
  }
  return undefined;
}

function validateMessage(
  args: Record<string, unknown>
): MailSendInput | string {
  const to = stringArray(args.to);
  if (!to || to.length === 0) return 'mail_send requires to';
  if (typeof args.subject !== 'string' || !args.subject.trim()) {
    return 'mail_send requires subject';
  }
  if (typeof args.body !== 'string' || !args.body.trim()) {
    return 'mail_send requires body';
  }
  const cc = args.cc === undefined ? undefined : stringArray(args.cc);
  if (args.cc !== undefined && !cc) return 'mail_send cc must be string(s)';
  const attachments =
    args.attachments === undefined ? undefined : stringArray(args.attachments);
  if (args.attachments !== undefined && !attachments) {
    return 'mail_send attachments must be string(s)';
  }
  return {
    to,
    subject: args.subject.trim(),
    body: args.body,
    ...(cc ? { cc } : {}),
    ...(attachments ? { attachments } : {}),
  };
}

function validateEvent(
  args: Record<string, unknown>,
  requireId: boolean
): CalendarEventInput | string {
  if (requireId && (typeof args.id !== 'string' || !args.id.trim())) {
    return 'calendar_update requires id';
  }
  if (typeof args.summary !== 'string' || !args.summary.trim()) {
    return 'calendar event requires summary';
  }
  if (typeof args.start !== 'string' || !args.start.trim()) {
    return 'calendar event requires start';
  }
  if (typeof args.end !== 'string' || !args.end.trim()) {
    return 'calendar event requires end';
  }
  const attendees =
    args.attendees === undefined ? undefined : stringArray(args.attendees);
  return {
    ...(typeof args.id === 'string' ? { id: args.id.trim() } : {}),
    summary: args.summary.trim(),
    start: args.start.trim(),
    end: args.end.trim(),
    ...(typeof args.description === 'string'
      ? { description: args.description }
      : {}),
    ...(typeof args.location === 'string' ? { location: args.location } : {}),
    ...(attendees ? { attendees } : {}),
  };
}

function attachmentsInsideRoot(
  workspaceRoot: string,
  attachments: readonly string[]
): boolean {
  const root = resolve(workspaceRoot);
  for (const attachment of attachments) {
    const target = isAbsolute(attachment)
      ? resolve(attachment)
      : resolve(root, attachment);
    const rel = relative(root, target);
    if (rel.startsWith('..') || isAbsolute(rel)) return false;
  }
  return true;
}

export async function executeMailCalendarTool(
  rawName: string,
  args: Record<string, unknown>,
  options: MailCalendarToolOptions
): Promise<CallToolResult> {
  const name = normalizeToolName(rawName);
  if (!(MAIL_CALENDAR_MCP_TOOL_NAMES as readonly string[]).includes(name)) {
    return errorResult('unknown_tool', `Unknown tool: ${rawName}`);
  }
  try {
    if (name === 'mail_send') {
      const message = validateMessage(args);
      if (typeof message === 'string')
        return errorResult('invalid_args', message);
      if (
        message.attachments &&
        !attachmentsInsideRoot(options.workspaceRoot, message.attachments)
      ) {
        return errorResult(
          'workspace_escape',
          'Attachment path escapes workspace root',
          false
        );
      }
      if (!options.adapter) {
        return errorResult(
          'env_unavailable',
          'Mail backend is not configured; host must inject adapter/credential store'
        );
      }
      return successResult(await options.adapter.sendMail(message));
    }

    if (name === 'calendar_add') {
      const event = validateEvent(args, false);
      if (typeof event === 'string') return errorResult('invalid_args', event);
      if (!options.adapter) {
        return errorResult(
          'env_unavailable',
          'Calendar backend is not configured'
        );
      }
      return successResult(await options.adapter.addEvent(event));
    }

    if (name === 'calendar_list') {
      if (!options.adapter) {
        return errorResult(
          'env_unavailable',
          'Calendar backend is not configured'
        );
      }
      return successResult(
        await options.adapter.listEvents({
          ...(typeof args.start === 'string' ? { start: args.start } : {}),
          ...(typeof args.end === 'string' ? { end: args.end } : {}),
        })
      );
    }

    if (name === 'calendar_update') {
      const event = validateEvent(args, true);
      if (typeof event === 'string') return errorResult('invalid_args', event);
      if (!options.adapter) {
        return errorResult(
          'env_unavailable',
          'Calendar backend is not configured'
        );
      }
      return successResult(await options.adapter.updateEvent(event));
    }

    if (typeof args.id !== 'string' || !args.id.trim()) {
      return errorResult('invalid_args', 'calendar_delete requires id');
    }
    if (!options.adapter) {
      return errorResult(
        'env_unavailable',
        'Calendar backend is not configured'
      );
    }
    return successResult(await options.adapter.deleteEvent(args.id.trim()));
  } catch (error) {
    // @ignore-catch — 异常已转为结构化 errorResult('execution_failed') 返回调用方
    return errorResult(
      'execution_failed',
      error instanceof Error ? error.message : String(error),
      true
    );
  }
}
