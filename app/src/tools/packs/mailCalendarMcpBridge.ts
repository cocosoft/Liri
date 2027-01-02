/**
 * W4：Liri mail/calendar pack 的 MCP 优先桥接。
 *
 * - 已配置/连接 mail-calendar-mcp，或显式设置 LIRI_MAIL_CALENDAR_MCP_COMMAND
 *   时启动/复用 MCP 并把工具名映射回既有 wire 名（mail_send → mail:send 等）；
 * - 未配置/连接失败/超时 ⇒ 返回 null，由 office-mail-calendar pack 降级到内置实现。
 */

import type { Tool } from '@openliri/infra/utils/toolContract';
import { readUtilEnv } from '@openliri/infra/utils/envAccess';
import {
  buildStdioMcpConfig,
  connectConfiguredMcpServer,
  createMcpToolAdapter,
  resolveConfiguredMcpConfig,
  type McpBridgeResult,
} from './mcpBridgeCommon';
import type { SerializedTool } from '@openliri/mcp/types';

interface MailCalendarSendInput {
  to: string | string[];
  subject: string;
  body: string;
  cc?: string[];
  attachments?: string[];
}

interface MailCalendarEventInput {
  id?: string;
  summary: string;
  start: string;
  end: string;
  description?: string;
  location?: string;
  attendees?: string[];
}

interface MailCalendarListInput {
  start?: string;
  end?: string;
}

/** 宿主注入端口（与 @openliri/mail-calendar-mcp 的结构契约保持兼容） */
interface MailCalendarAdapter {
  sendMail(args: MailCalendarSendInput): Promise<unknown>;
  addEvent(event: MailCalendarEventInput): Promise<unknown>;
  listEvents(input?: MailCalendarListInput): Promise<unknown>;
  updateEvent(event: MailCalendarEventInput): Promise<unknown>;
  deleteEvent(id: string): Promise<unknown>;
}

export const MAIL_CALENDAR_MCP_SERVER_NAME = 'mail-calendar-mcp';

const MAIL_CALENDAR_READ_ONLY_TOOLS = new Set(['calendar:list']);

const CANONICAL_NAMES: Readonly<Record<string, string>> = {
  mail_send: 'mail:send',
  calendar_add: 'calendar:add',
  calendar_list: 'calendar:list',
  calendar_update: 'calendar:update',
  calendar_delete: 'calendar:delete',
};

export type MailCalendarMcpBridgeResult = McpBridgeResult;

function defaultMailCalendarMcpConfig() {
  return buildStdioMcpConfig({
    bridge: 'mail-calendar',
    packageSpecifier: '@openliri/mail-calendar-mcp/server',
    devRepo: {
      repo: 'liri-office-mcp',
      entry: 'packages/mail-calendar-mcp/src/server.ts',
    },
    commandEnvNames: ['LIRI_MAIL_CALENDAR_MCP_COMMAND'],
    argsEnvNames: ['LIRI_MAIL_CALENDAR_MCP_ARGS'],
    autoStartEnvNames: ['LIRI_MAIL_CALENDAR_MCP_AUTOSTART'],
    forwardEnvNames: ['MAIL_CALENDAR_MCP_WORKSPACE_ROOT'],
  });
}

async function createLocalMailCalendarAdapter(): Promise<MailCalendarAdapter> {
  const [{ EmailTool }, { CalendarTool }] = await Promise.all([
    import('@openliri/office-mail'),
    import('@openliri/office-calendar'),
  ]);
  const email = new EmailTool();
  const calendar = new CalendarTool();
  return {
    async sendMail(args) {
      return email.send({
        to: args.to,
        subject: args.subject,
        body: args.body,
        ...(args.cc ? { cc: args.cc } : {}),
        ...(args.attachments && args.attachments.length > 0
          ? {
              attachments: args.attachments.map((path) => ({ path })),
            }
          : {}),
      });
    },
    async addEvent(event) {
      return calendar.add({
        summary: event.summary,
        start: event.start,
        end: event.end,
        ...(event.description ? { description: event.description } : {}),
        ...(event.location ? { location: event.location } : {}),
        ...(event.attendees ? { attendees: event.attendees } : {}),
      });
    },
    async listEvents(input = {}) {
      const events = await calendar.list();
      return events.filter(
        (event) =>
          (!input.start || event.start >= input.start) &&
          (!input.end || event.end <= input.end)
      );
    },
    async updateEvent(event) {
      if (!event.id) throw new Error('calendar event id is required');
      await calendar.update(event.id, {
        summary: event.summary,
        start: event.start,
        end: event.end,
        ...(event.description !== undefined
          ? { description: event.description }
          : {}),
        ...(event.location !== undefined ? { location: event.location } : {}),
        ...(event.attendees !== undefined
          ? { attendees: event.attendees }
          : {}),
      });
      return { ...event, id: event.id };
    },
    async deleteEvent(id) {
      await calendar.delete(id);
      return { deleted: true, id };
    },
  };
}

async function tryLoadInProcessMailCalendarMcpTools(): Promise<MailCalendarMcpBridgeResult | null> {
  const serverSpecifier = ['@openliri', 'mail-calendar-mcp', 'server'].join(
    '/'
  );
  const [{ Client }, { InMemoryTransport }, mailServerMod] = await Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'),
    import('@modelcontextprotocol/sdk/inMemory.js'),
    import(serverSpecifier) as Promise<{
      createMailCalendarMcpServer: (options: {
        adapter: MailCalendarAdapter;
        workspaceRoot: string;
      }) => {
        connect(transport: unknown): Promise<void>;
        close(): Promise<void>;
      };
    }>,
  ]);
  const { createMailCalendarMcpServer } = mailServerMod;
  const adapter = await createLocalMailCalendarAdapter();
  const server = createMailCalendarMcpServer({
    adapter,
    workspaceRoot:
      readUtilEnv('MAIL_CALENDAR_MCP_WORKSPACE_ROOT') ?? process.cwd(),
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({
    name: 'liri-host-mail-calendar',
    version: '1.0.0',
  });
  await client.connect(clientTransport);
  try {
    const listed = await client.listTools();
    if (listed.tools.length === 0) {
      await client.close();
      await server.close();
      return null;
    }
    const tools = listed.tools.map((toolData) =>
      createMcpToolAdapter(
        toolData as unknown as SerializedTool,
        () => client,
        {
          serverName: MAIL_CALENDAR_MCP_SERVER_NAME,
          canonicalNames: CANONICAL_NAMES,
          readOnlyTools: MAIL_CALENDAR_READ_ONLY_TOOLS,
          addCanonicalUnderscoreAlias: true,
        }
      )
    );
    return {
      tools,
      cleanup: async () => {
        await client.close();
        await server.close();
      },
    };
  } catch {
    // @ignore-catch — 进程内 MCP 初始化失败返回 null 由调用方降级
    await client.close().catch(() => undefined);
    await server.close().catch(() => undefined);
    return null;
  }
}

/**
 * 尝试以 MCP 方式加载 mail/calendar 工具；不可用/失败返回 null 由调用方降级。
 */
export async function tryLoadMailCalendarMcpTools(): Promise<MailCalendarMcpBridgeResult | null> {
  try {
    const config = await resolveConfiguredMcpConfig(
      MAIL_CALENDAR_MCP_SERVER_NAME,
      defaultMailCalendarMcpConfig
    );
    if (!config) {
      if (readUtilEnv('LIRI_MAIL_CALENDAR_MCP_INPROCESS') === 'true') {
        return await tryLoadInProcessMailCalendarMcpTools();
      }
      return null;
    }
    const connection = await connectConfiguredMcpServer(
      MAIL_CALENDAR_MCP_SERVER_NAME,
      config
    );
    if (!connection) return null;
    const adapted = connection.tools.map((toolData) =>
      createMcpToolAdapter(toolData, () => connection.client, {
        serverName: MAIL_CALENDAR_MCP_SERVER_NAME,
        canonicalNames: CANONICAL_NAMES,
        readOnlyTools: MAIL_CALENDAR_READ_ONLY_TOOLS,
        addCanonicalUnderscoreAlias: true,
      })
    );
    return { tools: adapted, cleanup: connection.cleanup };
  } catch {
    // @ignore-catch — MCP 不可用/启动失败/超时 ⇒ 由调用方降级到内置实现
    return null;
  }
}
