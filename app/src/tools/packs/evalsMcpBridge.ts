/**
 * B3：Liri evals 工具面的 MCP 优先桥接（evals-mcp）。
 *
 * evals-mcp 仅做套件管理/校验/报告摘要/消融计划，不调用模型、不执行命令；
 * 未配置/连接失败返回 null，宿主继续现有评测流程。
 */

import { resolve } from 'node:path';
import { McpToolWrapper } from '@openliri/mcp/McpToolWrapper';
import type { SerializedTool, ScopedMcpServerConfig } from '@openliri/mcp/types';
import type { Tool } from '@openliri/infra/utils/toolContract';
import { resolveMcpServerEntry } from './mcpServerPath';

export const EVALS_MCP_SERVER_NAME = 'evals-mcp';
const READ_ONLY_TOOLS = new Set(['eval_list_suites', 'eval_validate_suite', 'eval_report', 'eval_ablation_plan']);

export interface EvalsMcpBridgeResult {
  tools: Tool[];
  cleanup?: () => Promise<void>;
}

function splitArgs(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    // @ignore-catch — 非 JSON 时按空白切分
  }
  return raw.split(/\s+/u).filter(Boolean);
}

function defaultEvalsMcpConfig(): ScopedMcpServerConfig | null {
  const envCommand = process.env['LIRI_EVALS_MCP_COMMAND']?.trim();
  const autoStart = process.env['LIRI_EVALS_MCP_AUTOSTART'] === 'true';
  if (!envCommand && !autoStart) return null;
  const serverPath = resolveMcpServerEntry(
    '@openliri/evals-mcp/server',
    resolve(import.meta.dir, '../../../../packages/evals-mcp/src/server.ts')
  );
  const command = envCommand || 'bun';
  const envArgs = splitArgs(process.env['LIRI_EVALS_MCP_ARGS']);
  const args = envArgs.length > 0 ? envArgs : envCommand ? [] : serverPath ? ['run', serverPath] : [];
  if (!envCommand && !serverPath) return null;
  return {
    type: 'stdio',
    command,
    args,
    scope: 'user',
    env: {
      ...(process.env['EVALS_MCP_WORKSPACE_ROOT']
        ? { EVALS_MCP_WORKSPACE_ROOT: process.env['EVALS_MCP_WORKSPACE_ROOT'] }
        : {}),
    },
  } as ScopedMcpServerConfig;
}

function createAdapter(toolData: SerializedTool, getClient: () => unknown): Tool {
  const wrapper = new McpToolWrapper(EVALS_MCP_SERVER_NAME, toolData, getClient as never, () => true);
  const readOnly = READ_ONLY_TOOLS.has(toolData.name);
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
      return { ...info, readOnly, destructive: !readOnly, concurrencySafe: readOnly };
    },
  } as unknown as Tool;
}

export async function tryLoadEvalsMcpTools(): Promise<EvalsMcpBridgeResult | null> {
  try {
    const { getMCPServerManager } = await import('@openliri/mcp/MCPServerManager');
    const { mcpConnectionManager } = await import('@openliri/mcp/MCPConnectionManager');
    const manager = getMCPServerManager();
    const configured = manager.getServer(EVALS_MCP_SERVER_NAME)?.getConfig();
    const config: ScopedMcpServerConfig | null =
      (configured as ScopedMcpServerConfig | undefined) ?? defaultEvalsMcpConfig();
    if (!config) return null;
    let client = mcpConnectionManager.getSdkClient(EVALS_MCP_SERVER_NAME);
    let tools = mcpConnectionManager.getServerTools(EVALS_MCP_SERVER_NAME);
    let cleanup: (() => Promise<void>) | undefined;
    if (!client) {
      const { approveMcpServerLaunch } = await import('@openliri/mcp/serverLaunchGate');
      if (!approveMcpServerLaunch(EVALS_MCP_SERVER_NAME, config, 'builtin')) return null;
      const { reconnectMcpServerImpl } = await import('@openliri/mcp/client');
      const result = await reconnectMcpServerImpl(EVALS_MCP_SERVER_NAME, config);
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
    return { tools: tools.map((toolData) => createAdapter(toolData, () => client)), cleanup };
  } catch {
    // @ignore-catch — MCP 不可用/启动失败/超时由调用方降级
    return null;
  }
}
