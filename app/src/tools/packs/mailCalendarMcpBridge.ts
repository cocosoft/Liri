/**
 * W4：Liri mail/calendar pack 的 MCP 优先桥接。
 *
 * - 已配置/连接 mail-calendar-mcp，或显式设置 LIRI_MAIL_CALENDAR_MCP_COMMAND
 *   时启动/复用 MCP 并把工具名映射回既有 wire 名（mail_send → mail:send 等）；
 * - 未配置/连接失败/超时 ⇒ 返回 null，由 office-mail-calendar pack 降级到内置实现。
 */

import { existsSync } from 'node:fs';

import { McpToolWrapper } from '@openliri/mcp/McpToolWrapper';
import type {
  SerializedTool,
  ScopedMcpServerConfig,
} from '@openliri/mcp/types';
import type { Tool } from '@openliri/infra/utils/toolContract';
import {
  resolveMcpServerEntry,
  warnMcpAutoStartUnresolved,
} from './mcpServerPath';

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

export interface MailCalendarMcpBridgeResult {
  tools: Tool[];
  cleanup?: () => Promise<void>;
}

function splitArgs(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed))
      return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    // @ignore-catch — 非 JSON 时按空白切分
  }
  return raw.split(/\s+/u).filter(Boolean);
}

function defaultMailCalendarMcpConfig(): ScopedMcpServerConfig | null {
  const envCommand = process.env['LIRI_MAIL_CALENDAR_MCP_COMMAND']?.trim();
  const autoStart = process.env['LIRI_MAIL_CALENDAR_MCP_AUTOSTART'] === 'true';
  if (!envCommand && !autoStart) return null;

  const serverPath = resolveMcpServerEntry(
    '@openliri/mail-calendar-mcp/server',
    {
      repo: 'liri-office-mcp',
      entry: 'packages/mail-calendar-mcp/src/server.ts',
    }
  );
  const command = envCommand || 'bun';
  const envArgs = splitArgs(process.env['LIRI_MAIL_CALENDAR_MCP_ARGS']);
  const args =
    envArgs.length > 0
      ? envArgs
      : envCommand
        ? []
        : serverPath
          ? ['run', serverPath]
          : [];
  if (!envCommand && !serverPath) {
    warnMcpAutoStartUnresolved({
      bridge: 'mail-calendar',
      packageSpecifier: '@openliri/mail-calendar-mcp/server',
      envName: 'LIRI_MAIL_CALENDAR_MCP_AUTOSTART',
      devRepo: {
        repo: 'liri-office-mcp',
        entry: 'packages/mail-calendar-mcp/src/server.ts',
      },
    });
    return null;
  }

  return {
    type: 'stdio',
    command,
    args,
    scope: 'user',
    env: {
      ...(process.env['MAIL_CALENDAR_MCP_WORKSPACE_ROOT']
        ? {
            MAIL_CALENDAR_MCP_WORKSPACE_ROOT:
              process.env['MAIL_CALENDAR_MCP_WORKSPACE_ROOT'],
          }
        : {}),
    },
  } as ScopedMcpServerConfig;
}

function createCanonicalAdapter(
  toolData: SerializedTool,
  getClient: () => unknown
): Tool {
  const wrapper = new McpToolWrapper(
    MAIL_CALENDAR_MCP_SERVER_NAME,
    toolData,
    getClient as never,
    () => true
  );
  const canonical = CANONICAL_NAMES[toolData.name] ?? toolData.name;
  const readOnly = MAIL_CALENDAR_READ_ONLY_TOOLS.has(canonical);
  const aliases = new Set<string>();
  if (canonical !== toolData.name) aliases.add(toolData.name);
  aliases.add(canonical.replace(/:/gu, '_'));
  for (const alias of wrapper.aliases ?? []) {
    if (alias !== canonical) aliases.add(alias);
  }
  const adapted = {
    name: canonical,
    description: wrapper.description,
    params: wrapper.params,
    aliases: [...aliases],
    inputJSONSchema: wrapper.inputJSONSchema,
    isMcp: true,
    mcpInfo: wrapper.mcpInfo,
    riskClass: readOnly ? 'read' : 'write',
    isEnabled: () => true,
    isReadOnly: () => readOnly,
    isDestructive: () => !readOnly,
    isConcurrencySafe: () => readOnly,
    execute: (input: unknown, context: unknown, onProgress?: unknown) =>
      wrapper.execute(input as never, context as never, onProgress),
    getInfo: () => {
      const info = wrapper.getInfo();
      return {
        ...info,
        name: canonical,
        readOnly,
        destructive: !readOnly,
        concurrencySafe: readOnly,
      };
    },
  };
  return adapted as unknown as Tool;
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
      process.env['MAIL_CALENDAR_MCP_WORKSPACE_ROOT'] ?? process.cwd(),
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
      createCanonicalAdapter(
        toolData as unknown as SerializedTool,
        () => client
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
    const { getMCPServerManager } =
      await import('@openliri/mcp/MCPServerManager');
    const { mcpConnectionManager } =
      await import('@openliri/mcp/MCPConnectionManager');
    const manager = getMCPServerManager();

    const configured = manager
      .getServer(MAIL_CALENDAR_MCP_SERVER_NAME)
      ?.getConfig();
    const config: ScopedMcpServerConfig | null =
      (configured as ScopedMcpServerConfig | undefined) ??
      defaultMailCalendarMcpConfig();
    if (!config) {
      if (process.env['LIRI_MAIL_CALENDAR_MCP_INPROCESS'] === 'true') {
        return await tryLoadInProcessMailCalendarMcpTools();
      }
      return null;
    }

    let client = mcpConnectionManager.getSdkClient(
      MAIL_CALENDAR_MCP_SERVER_NAME
    );
    let tools = mcpConnectionManager.getServerTools(
      MAIL_CALENDAR_MCP_SERVER_NAME
    );
    let cleanup: (() => Promise<void>) | undefined;

    if (!client) {
      const { approveMcpServerLaunch } =
        await import('@openliri/mcp/serverLaunchGate');
      const approved = approveMcpServerLaunch(
        MAIL_CALENDAR_MCP_SERVER_NAME,
        config,
        'builtin'
      );
      if (!approved) return null;
      const { reconnectMcpServerImpl } = await import('@openliri/mcp/client');
      const result = await reconnectMcpServerImpl(
        MAIL_CALENDAR_MCP_SERVER_NAME,
        config
      );
      if (result.connection.type !== 'connected') return null;
      client = result.connection.client;
      tools = result.tools;
      const connection = result.connection;
      cleanup = async () => {
        await connection.cleanup?.();
      };
    }

    if (!client || tools.length === 0) {
      await cleanup?.();
      return null;
    }
    const adapted = tools.map((toolData) =>
      createCanonicalAdapter(toolData, () => client)
    );
    return { tools: adapted, cleanup };
  } catch {
    // @ignore-catch — MCP 不可用/启动失败/超时 ⇒ 由调用方降级到内置实现
    return null;
  }
}
