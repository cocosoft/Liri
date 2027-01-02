/**
 * B2：Liri notebook 工具面的 MCP 优先桥接（notebook-mcp）。
 *
 * 未配置/连接失败返回 null，宿主继续使用内置 NotebookToolAdapter fallback。
 */

import type { SerializedTool } from '@openliri/mcp/types';
import type { Tool } from '@openliri/infra/utils/toolContract';
import { readUtilEnv } from '@openliri/infra/utils/envAccess';
import {
  buildStdioMcpConfig,
  connectConfiguredMcpServer,
  createLazyMcpProxyTool,
  createMcpToolAdapter,
  resolveConfiguredMcpConfig,
  type McpBridgeResult,
} from './mcpBridgeCommon';

export const NOTEBOOK_MCP_SERVER_NAME = 'notebook-mcp';

const NOTEBOOK_MCP_READ_ONLY_TOOLS = new Set([
  'notebook_read',
  'notebook_validate',
]);

export type NotebookMcpBridgeResult = McpBridgeResult;

function defaultNotebookMcpConfig() {
  return buildStdioMcpConfig({
    bridge: 'notebook',
    packageSpecifier: '@openliri/notebook-mcp/server',
    devRepo: {
      repo: 'liri-notebook-mcp',
      entry: 'packages/notebook-mcp/src/server.ts',
    },
    commandEnvNames: ['LIRI_NOTEBOOK_MCP_COMMAND'],
    argsEnvNames: ['LIRI_NOTEBOOK_MCP_ARGS'],
    autoStartEnvNames: ['LIRI_NOTEBOOK_MCP_AUTOSTART'],
    forwardEnvNames: ['NOTEBOOK_MCP_WORKSPACE_ROOT'],
  });
}

function createAdapter(
  toolData: SerializedTool,
  getClient: () => unknown
): Tool {
  return createMcpToolAdapter(toolData, getClient, {
    serverName: NOTEBOOK_MCP_SERVER_NAME,
    readOnlyTools: NOTEBOOK_MCP_READ_ONLY_TOOLS,
  });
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
    readUtilEnv('LIRI_NOTEBOOK_MCP_COMMAND')?.trim() ||
    readUtilEnv('LIRI_NOTEBOOK_MCP_AUTOSTART') === 'true'
  );
}

export function createNotebookMcpProxyTool(toolName: string): Tool {
  const spec = NOTEBOOK_MCP_TOOL_SPECS.find((item) => item.name === toolName);
  if (!spec) throw new Error(`Unknown notebook-mcp tool: ${toolName}`);
  return createLazyMcpProxyTool({
    spec,
    readOnly: Boolean(spec.readOnly),
    unavailableMessage: 'notebook-mcp 不可用（未配置/连接失败）',
    loadTools: tryLoadNotebookMcpTools,
  });
}

export function createNotebookMcpProxyTools(): Tool[] {
  return NOTEBOOK_MCP_TOOL_SPECS.map((spec) =>
    createLazyMcpProxyTool({
      spec,
      readOnly: Boolean(spec.readOnly),
      unavailableMessage: 'notebook-mcp 不可用（未配置/连接失败）',
      loadTools: tryLoadNotebookMcpTools,
    })
  );
}

export async function tryLoadNotebookMcpTools(): Promise<NotebookMcpBridgeResult | null> {
  try {
    const config = await resolveConfiguredMcpConfig(
      NOTEBOOK_MCP_SERVER_NAME,
      defaultNotebookMcpConfig
    );
    const connection = await connectConfiguredMcpServer(
      NOTEBOOK_MCP_SERVER_NAME,
      config
    );
    if (!connection) return null;
    return {
      tools: connection.tools.map((toolData) =>
        createAdapter(toolData, () => connection.client)
      ),
      cleanup: connection.cleanup,
    };
  } catch {
    // @ignore-catch — MCP 不可用/启动失败/超时由调用方降级内置
    return null;
  }
}
