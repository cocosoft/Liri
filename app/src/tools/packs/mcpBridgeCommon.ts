/**
 * P0-1：MCP bridge 公共运行层。
 *
 * 统一 6 个领域 bridge 的重复逻辑：env/args 解析、server entry 解析、stdio
 * config 构造、MCP 连接/批准/清理、工具适配和 risk 分类。领域 bridge 只保留
 * 工具名映射、readOnly 集合、领域 env 与 fallback loader。
 */
import { McpToolWrapper } from '@openliri/mcp/McpToolWrapper';
import type {
  SerializedTool,
  ScopedMcpServerConfig,
} from '@openliri/mcp/types';
import type { Tool } from '@openliri/infra/utils/toolContract';
import {
  describeMcpServerResolution,
  resolveMcpServerEntry,
  warnMcpAutoStartUnresolved,
  type McpDevRepo,
  type McpServerResolution,
} from './mcpServerPath';
import { getLogger } from '@openliri/infra/monitoring';
import { configManager } from '@openliri/infra/config';

const logger = getLogger('tools:mcpBridge');

export interface McpBridgeResult {
  tools: Tool[];
  cleanup?: () => Promise<void>;
}

export function splitMcpArgs(raw: string | undefined): string[] {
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

export interface StdioMcpConfigSpec {
  bridge: string;
  packageSpecifier: string;
  devRepo: McpDevRepo;
  /** 依优先级读取的第一个非空 COMMAND env */
  commandEnvNames: readonly string[];
  /** 依优先级读取的第一个非空 ARGS env */
  argsEnvNames: readonly string[];
  /** 任一为 'true' 即启用 AUTOSTART */
  autoStartEnvNames: readonly string[];
  /** 显式透传给子进程的 env 名（值为非空时转发） */
  forwardEnvNames?: readonly string[];
  /** 领域固定 env（如媒体 domain） */
  extraEnv?: () => Record<string, string>;
}

/**
 * 构造 stdio MCP server 配置；未启用、或显式启用但无法解析入口时返回 null。
 */
export function buildStdioMcpConfig(
  spec: StdioMcpConfigSpec
): ScopedMcpServerConfig | null {
  const readEnv = (names: readonly string[]): string | undefined => {
    for (const name of names) {
      const value = configManager.env(name)?.trim();
      if (value) return value;
    }
    return undefined;
  };
  const envCommand = readEnv(spec.commandEnvNames);
  const autoStart = spec.autoStartEnvNames.some(
    (name) => configManager.env(name) === 'true'
  );
  if (!envCommand && !autoStart) return null;

  const resolution = describeMcpServerResolution(
    spec.packageSpecifier,
    spec.devRepo
  );
  const serverPath = resolveMcpServerEntry(spec.packageSpecifier, spec.devRepo);
  const command = envCommand || 'bun';
  const envArgs = splitMcpArgs(
    spec.argsEnvNames
      .map((name) => configManager.env(name))
      .find((value): value is string => Boolean(value?.trim()))
  );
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
      bridge: spec.bridge,
      packageSpecifier: spec.packageSpecifier,
      envName: spec.autoStartEnvNames[0] ?? spec.autoStartEnvNames.join('/'),
      devRepo: spec.devRepo,
    });
    return null;
  }

  const env: Record<string, string> = { ...(spec.extraEnv?.() ?? {}) };
  for (const name of spec.forwardEnvNames ?? []) {
    const value = configManager.env(name);
    if (value) env[name] = value;
  }
  const source = envCommand ? 'env-command' : resolution.source;
  logger.info(`MCP bridge ${spec.bridge} enabled`, {
    bridge: spec.bridge,
    source,
    command,
    args,
    resolvedPath: resolution.path,
    devRootConfigured: resolution.devRootConfigured,
    forwardEnvKeys: Object.keys(env).sort(),
  });
  return {
    type: 'stdio',
    command,
    args,
    scope: 'user',
    env,
  } as ScopedMcpServerConfig;
}

export interface McpConnectionResult {
  client: unknown;
  tools: SerializedTool[];
  cleanup?: () => Promise<void>;
}

export async function resolveConfiguredMcpConfig(
  serverName: string,
  fallback: () => ScopedMcpServerConfig | null
): Promise<ScopedMcpServerConfig | null> {
  const { getMCPServerManager } =
    await import('@openliri/mcp/MCPServerManager');
  const manager = getMCPServerManager();
  const configured = manager.getServer(serverName)?.getConfig();
  return (configured as ScopedMcpServerConfig | undefined) ?? fallback();
}

export async function connectConfiguredMcpServer(
  serverName: string,
  config: ScopedMcpServerConfig | null
): Promise<McpConnectionResult | null> {
  if (!config) return null;
  const { mcpConnectionManager } =
    await import('@openliri/mcp/MCPConnectionManager');
  let client = mcpConnectionManager.getSdkClient(serverName);
  let tools = mcpConnectionManager.getServerTools(serverName);
  let cleanup: (() => Promise<void>) | undefined;

  if (!client) {
    const { approveMcpServerLaunch } =
      await import('@openliri/mcp/serverLaunchGate');
    if (!approveMcpServerLaunch(serverName, config, 'builtin')) return null;
    const { reconnectMcpServerImpl } = await import('@openliri/mcp/client');
    const result = await reconnectMcpServerImpl(serverName, config);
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
    client,
    tools: tools as SerializedTool[],
    cleanup,
  };
}

export interface McpProxyToolParam {
  name: string;
  type: 'string' | 'number';
  description: string;
  required?: boolean;
  enum?: string[];
}

export interface McpProxyToolSpec {
  name: string;
  description: string;
  params: readonly McpProxyToolParam[];
  readOnly?: boolean;
}

export interface LazyMcpProxyOptions {
  spec: McpProxyToolSpec;
  readOnly: boolean;
  unavailableMessage: string;
  loadTools: () => Promise<McpBridgeResult | null>;
}

/** 构造尚未连接的 lazy MCP proxy Tool；首次执行时才加载 MCP，不可用时返回 env_unavailable。 */
export function createLazyMcpProxyTool(options: LazyMcpProxyOptions): Tool {
  const { spec, readOnly } = options;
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
  let mcpPromise: Promise<McpBridgeResult | null> | null = null;
  return {
    name: spec.name,
    description: spec.description,
    params: spec.params,
    aliases: [],
    inputJSONSchema,
    outputJsonSchema,
    isMcp: true,
    riskClass: readOnly ? 'read' : 'write',
    isEnabled: () => true,
    isReadOnly: () => readOnly,
    isDestructive: () => !readOnly,
    isConcurrencySafe: () => readOnly,
    execute: async (input: unknown, context: unknown, onProgress?: unknown) => {
      if (!mcpPromise) mcpPromise = options.loadTools();
      const result = await mcpPromise;
      const target = result?.tools.find((item) => item.name === spec.name);
      if (!target) {
        return {
          success: false,
          data: null,
          error: options.unavailableMessage,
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
      readOnly,
      destructive: !readOnly,
      concurrencySafe: readOnly,
    }),
  } as unknown as Tool;
}

export interface McpToolAdapterOptions {
  serverName: string;
  /** MCP raw tool name -> Liri wire/canonical tool name */
  canonicalNames?: Readonly<Record<string, string>>;
  readOnlyTools: ReadonlySet<string>;
  /** 与既有 office/mail 行为一致：额外加入 canonical 冒号转下划线别名 */
  addCanonicalUnderscoreAlias?: boolean;
}

/** 把 MCP 原始工具适配为 Liri 现有 Tool 形态（保留 risk/readOnly/alias 语义）。 */
export function createMcpToolAdapter(
  toolData: SerializedTool,
  getClient: () => unknown,
  options: McpToolAdapterOptions
): Tool {
  const wrapper = new McpToolWrapper(
    options.serverName,
    toolData,
    getClient as never,
    () => true
  );
  const canonical = options.canonicalNames?.[toolData.name] ?? toolData.name;
  const readOnly = options.readOnlyTools.has(canonical);
  const aliases = new Set<string>();
  if (canonical !== toolData.name) aliases.add(toolData.name);
  if (options.addCanonicalUnderscoreAlias) {
    aliases.add(canonical.replace(/:/gu, '_'));
  }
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
