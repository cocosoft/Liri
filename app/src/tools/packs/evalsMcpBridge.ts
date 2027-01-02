/**
 * B3：Liri evals 工具面的 MCP 优先桥接（evals-mcp）。
 *
 * evals-mcp 仅做套件管理/校验/报告摘要/消融计划，不调用模型、不执行命令；
 * 未配置/连接失败返回 null，宿主继续现有评测流程。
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

export const EVALS_MCP_SERVER_NAME = 'evals-mcp';
const EVALS_MCP_READ_ONLY_TOOLS = new Set([
  'eval_list_suites',
  'eval_validate_suite',
  'eval_report',
  'eval_ablation_plan',
]);

export type EvalsMcpBridgeResult = McpBridgeResult;

function defaultEvalsMcpConfig() {
  return buildStdioMcpConfig({
    bridge: 'evals',
    packageSpecifier: '@openliri/evals-mcp/server',
    devRepo: {
      repo: 'liri-evals-mcp',
      entry: 'packages/evals-mcp/src/server.ts',
    },
    commandEnvNames: ['LIRI_EVALS_MCP_COMMAND'],
    argsEnvNames: ['LIRI_EVALS_MCP_ARGS'],
    autoStartEnvNames: ['LIRI_EVALS_MCP_AUTOSTART'],
    forwardEnvNames: ['EVALS_MCP_WORKSPACE_ROOT'],
  });
}

function createAdapter(
  toolData: SerializedTool,
  getClient: () => unknown
): Tool {
  return createMcpToolAdapter(toolData, getClient, {
    serverName: EVALS_MCP_SERVER_NAME,
    readOnlyTools: EVALS_MCP_READ_ONLY_TOOLS,
  });
}

const EVALS_MCP_TOOL_SPECS: ReadonlyArray<{
  name: string;
  description: string;
  params: Array<{
    name: string;
    type: 'string' | 'number';
    description: string;
    required?: boolean;
  }>;
}> = [
  {
    name: 'eval_list_suites',
    description:
      'List JSON eval suites inside workspace evals/ directory with case counts and validity.',
    params: [
      {
        name: 'dir',
        type: 'string',
        description: 'Workspace-relative directory (default evals)',
      },
    ],
  },
  {
    name: 'eval_validate_suite',
    description:
      'Validate an eval suite JSON inside workspace (name/cases/ids/prompts).',
    params: [
      {
        name: 'path',
        type: 'string',
        description: 'Suite JSON path in workspace',
        required: true,
      },
    ],
  },
  {
    name: 'eval_report',
    description:
      'Read an eval report JSON inside workspace and return normalized summary metrics.',
    params: [
      {
        name: 'path',
        type: 'string',
        description: 'Report JSON path in workspace',
        required: true,
      },
    ],
  },
  {
    name: 'eval_ablation_plan',
    description:
      'Build a deterministic ablation plan for an eval suite (no model/shell execution).',
    params: [
      {
        name: 'path',
        type: 'string',
        description: 'Suite JSON path in workspace',
        required: true,
      },
      {
        name: 'variants',
        type: 'string',
        description: 'Optional variant labels (array in MCP call)',
      },
    ],
  },
  {
    name: 'eval_run_suite',
    description:
      'Controlled eval run: invoke a workspace runner script for a validated suite; requires host approval and EVALS_MCP_ALLOW_RUN=true.',
    params: [
      {
        name: 'path',
        type: 'string',
        description: 'Suite JSON path in workspace',
        required: true,
      },
      {
        name: 'runner',
        type: 'string',
        description: 'Workspace-relative .ts/.js/.mjs runner',
        required: true,
      },
      {
        name: 'timeoutMs',
        type: 'number',
        description: 'Timeout ms (default 60000, max 300000)',
      },
    ],
  },
];

export function isEvalsMcpConfigured(): boolean {
  return Boolean(
    readUtilEnv('LIRI_EVALS_MCP_COMMAND')?.trim() ||
    readUtilEnv('LIRI_EVALS_MCP_AUTOSTART') === 'true'
  );
}

export function createEvalsMcpProxyTool(toolName: string): Tool {
  const spec = EVALS_MCP_TOOL_SPECS.find((item) => item.name === toolName);
  if (!spec) throw new Error(`Unknown evals-mcp tool: ${toolName}`);
  return createLazyMcpProxyTool({
    spec,
    readOnly: spec.name !== 'eval_run_suite',
    unavailableMessage: 'evals-mcp 不可用（未配置/连接失败）',
    loadTools: tryLoadEvalsMcpTools,
  });
}

export function createEvalsMcpProxyTools(): Tool[] {
  return EVALS_MCP_TOOL_SPECS.map((spec) =>
    createLazyMcpProxyTool({
      spec,
      readOnly: spec.name !== 'eval_run_suite',
      unavailableMessage: 'evals-mcp 不可用（未配置/连接失败）',
      loadTools: tryLoadEvalsMcpTools,
    })
  );
}

export async function tryLoadEvalsMcpTools(): Promise<EvalsMcpBridgeResult | null> {
  try {
    const config = await resolveConfiguredMcpConfig(
      EVALS_MCP_SERVER_NAME,
      defaultEvalsMcpConfig
    );
    const connection = await connectConfiguredMcpServer(
      EVALS_MCP_SERVER_NAME,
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
    // @ignore-catch — MCP 不可用/启动失败/超时由调用方降级
    return null;
  }
}
