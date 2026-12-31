/**
 * B2：Liri notebook 工具面的 MCP 优先桥接（notebook-mcp）。
 *
 * 未配置/连接失败返回 null，宿主继续使用内置 NotebookToolAdapter fallback。
 */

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

export const NOTEBOOK_MCP_SERVER_NAME = 'notebook-mcp';

const NOTEBOOK_MCP_READ_ONLY_TOOLS = new Set([
  'notebook_read',
  'notebook_validate',
]);

export interface NotebookMcpBridgeResult {
  tools: Tool[];
  cleanup?: () => Promise<void>;
}

function splitArgs(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === 'string');
    }
  } catch {
    // @ignore-catch — 非 JSON 时按空白切分
  }
  return raw.split(/\s+/u).filter(Boolean);
}

function defaultNotebookMcpConfig(): ScopedMcpServerConfig | null {
  const envCommand = process.env['LIRI_NOTEBOOK_MCP_COMMAND']?.trim();
  const autoStart = process.env['LIRI_NOTEBOOK_MCP_AUTOSTART'] === 'true';
  if (!envCommand && !autoStart) return null;
  const serverPath = resolveMcpServerEntry('@openliri/notebook-mcp/server', {
    repo: 'liri-notebook-mcp',
    entry: 'packages/notebook-mcp/src/server.ts',
  });
  const command = envCommand || 'bun';
  const envArgs = splitArgs(process.env['LIRI_NOTEBOOK_MCP_ARGS']);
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
      bridge: 'notebook',
      packageSpecifier: '@openliri/notebook-mcp/server',
      envName: 'LIRI_NOTEBOOK_MCP_AUTOSTART',
      devRepo: {
        repo: 'liri-notebook-mcp',
        entry: 'packages/notebook-mcp/src/server.ts',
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
      ...(process.env['NOTEBOOK_MCP_WORKSPACE_ROOT']
        ? {
            NOTEBOOK_MCP_WORKSPACE_ROOT:
              process.env['NOTEBOOK_MCP_WORKSPACE_ROOT'],
          }
        : {}),
    },
  } as ScopedMcpServerConfig;
}

function createAdapter(
  toolData: SerializedTool,
  getClient: () => unknown
): Tool {
  const wrapper = new McpToolWrapper(
    NOTEBOOK_MCP_SERVER_NAME,
    toolData,
    getClient as never,
    () => true
  );
  const readOnly = NOTEBOOK_MCP_READ_ONLY_TOOLS.has(toolData.name);
  return {
    name: toolData.name,
    description: wrapper.description,
    params: wrapper.params,
    aliases: wrapper.aliases ?? [],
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
        readOnly,
        destructive: !readOnly,
        concurrencySafe: readOnly,
      };
    },
  } as unknown as Tool;
}

const NOTEBOOK_MCP_TOOL_SPECS: ReadonlyArray<{
  name: string;
  description: string;
  readOnly: boolean;
  params: Array<{
    name: string;
    type: 'string' | 'number';
    description: string;
    required?: boolean;
    enum?: string[];
  }>;
}> = [
  {
    name: 'notebook_read',
    description:
      'Read a Jupyter notebook (.ipynb) in workspace (cell types/source; binary outputs stripped).',
    readOnly: true,
    params: [
      {
        name: 'path',
        type: 'string',
        description: 'Notebook path in workspace',
        required: true,
      },
    ],
  },
  {
    name: 'notebook_write_cell',
    description:
      'Append or update a cell in a Jupyter notebook (.ipynb) inside workspace.',
    readOnly: false,
    params: [
      {
        name: 'path',
        type: 'string',
        description: 'Notebook path in workspace',
        required: true,
      },
      {
        name: 'source',
        type: 'string',
        description: 'Cell source text',
        required: true,
      },
      {
        name: 'cellIndex',
        type: 'number',
        description: 'Cell index to update; omit to append',
      },
      {
        name: 'cellType',
        type: 'string',
        description: 'Cell type',
        enum: ['code', 'markdown'],
      },
    ],
  },
  {
    name: 'notebook_convert',
    description:
      'Convert a notebook to a Markdown artifact inside workspace and return artifact path.',
    readOnly: false,
    params: [
      {
        name: 'path',
        type: 'string',
        description: 'Notebook path in workspace',
        required: true,
      },
      {
        name: 'output',
        type: 'string',
        description: 'Optional markdown output path',
      },
    ],
  },
  {
    name: 'notebook_validate',
    description:
      'Validate nbformat structure of a notebook (.ipynb) inside workspace.',
    readOnly: true,
    params: [
      {
        name: 'path',
        type: 'string',
        description: 'Notebook path in workspace',
        required: true,
      },
    ],
  },
];

export function isNotebookMcpConfigured(): boolean {
  return Boolean(
    process.env['LIRI_NOTEBOOK_MCP_COMMAND']?.trim() ||
    process.env['LIRI_NOTEBOOK_MCP_AUTOSTART'] === 'true'
  );
}

export function createNotebookMcpProxyTool(toolName: string): Tool {
  const spec = NOTEBOOK_MCP_TOOL_SPECS.find((item) => item.name === toolName);
  if (!spec) throw new Error(`Unknown notebook-mcp tool: ${toolName}`);
  const inputJSONSchema = {
    type: 'object',
    properties: Object.fromEntries(
      spec.params.map((param) => [
        param.name,
        {
          type: param.type,
          description: param.description,
          ...(param.enum ? { enum: param.enum } : {}),
        },
      ])
    ),
    required: spec.params
      .filter((param) => param.required)
      .map((param) => param.name),
  };
  const outputJsonSchema = { type: 'object' };
  let mcpPromise: Promise<NotebookMcpBridgeResult | null> | null = null;
  const tool: Tool = {
    name: spec.name,
    description: spec.description,
    params: spec.params,
    aliases: [],
    inputJSONSchema,
    outputJsonSchema,
    isMcp: true,
    riskClass: spec.readOnly ? 'read' : 'write',
    isEnabled: () => true,
    isReadOnly: () => spec.readOnly,
    isDestructive: () => !spec.readOnly,
    isConcurrencySafe: () => spec.readOnly,
    execute: async (input: unknown, context: unknown, onProgress?: unknown) => {
      if (!mcpPromise) mcpPromise = tryLoadNotebookMcpTools();
      const result = await mcpPromise;
      const target = result?.tools.find((item) => item.name === spec.name);
      if (!target) {
        return {
          success: false,
          data: null,
          error: 'notebook-mcp 不可用（未配置/连接失败）',
          failureKind: 'env_unavailable',
        };
      }
      return target.execute(
        input as never,
        context as never,
        onProgress as never
      );
    },
    getInfo: () => ({
      name: spec.name,
      description: spec.description,
      params: spec.params,
      aliases: [],
      inputJSONSchema,
      outputJsonSchema,
      readOnly: spec.readOnly,
      destructive: !spec.readOnly,
      concurrencySafe: spec.readOnly,
    }),
  } as unknown as Tool;
  return tool;
}

export function createNotebookMcpProxyTools(): Tool[] {
  return NOTEBOOK_MCP_TOOL_SPECS.map((spec) =>
    createNotebookMcpProxyTool(spec.name)
  );
}

export async function tryLoadNotebookMcpTools(): Promise<NotebookMcpBridgeResult | null> {
  try {
    const { getMCPServerManager } =
      await import('@openliri/mcp/MCPServerManager');
    const { mcpConnectionManager } =
      await import('@openliri/mcp/MCPConnectionManager');
    const manager = getMCPServerManager();
    const configured = manager.getServer(NOTEBOOK_MCP_SERVER_NAME)?.getConfig();
    const config: ScopedMcpServerConfig | null =
      (configured as ScopedMcpServerConfig | undefined) ??
      defaultNotebookMcpConfig();
    if (!config) return null;
    let client = mcpConnectionManager.getSdkClient(NOTEBOOK_MCP_SERVER_NAME);
    let tools = mcpConnectionManager.getServerTools(NOTEBOOK_MCP_SERVER_NAME);
    let cleanup: (() => Promise<void>) | undefined;
    if (!client) {
      const { approveMcpServerLaunch } =
        await import('@openliri/mcp/serverLaunchGate');
      if (
        !approveMcpServerLaunch(NOTEBOOK_MCP_SERVER_NAME, config, 'builtin')
      ) {
        return null;
      }
      const { reconnectMcpServerImpl } = await import('@openliri/mcp/client');
      const result = await reconnectMcpServerImpl(
        NOTEBOOK_MCP_SERVER_NAME,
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
    return {
      tools: tools.map((toolData) => createAdapter(toolData, () => client)),
      cleanup,
    };
  } catch {
    // @ignore-catch — MCP 不可用/启动失败/超时由调用方降级内置
    return null;
  }
}
