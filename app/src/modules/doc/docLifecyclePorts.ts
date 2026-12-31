/**
 * DocModule 生命周期端口装配（app 侧，A6-1-2c）
 *
 * 包内 `@openliri/office-doc/DocLifecycleService` 不 import `@modules/*`，
 * 此处把 app 全局单例与动态 `@openliri/mcp/**` 适配为 `DocLifecyclePorts`。
 * MCP 模块仍在每次调用时动态 import，保持既有懒加载时机与失败隔离语义。
 */
import { isAbsolute } from 'node:path';
import { feature } from '@openliri/kernel';
import { getLogger } from '@openliri/kernel/loggerFacade.js';
import {
  globalToolManager,
  getToolRegistry,
  OFFICE_TOOL_GOVERNANCE,
  registerRuntimeToolMeta,
  type ToolCategory,
} from '@modules/tools';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import {
  getWorkflowEngine,
  createRunRecordCollector,
} from '@openliri/workflow';
import type { ToolRiskClass } from '@openliri/infra/utils/toolContract/Tool';
import type {
  MCPServerConfig,
  ScopedMcpServerConfig,
} from '@openliri/mcp/types';
import type {
  DocLifecyclePorts,
  DocToolManagerPort,
  OfficeMcpPort,
} from '@openliri/office-doc/ports';
import { createOfficeEditTool } from '@openliri/office-doc/edit/OfficeEditTool';
import { getOfficeEditSessionService } from '@openliri/office-doc/edit/OfficeEditSessionRuntime';

const logger = getLogger('doc:lifecyclePorts');

type OfficeCliLaunchConfig = {
  type?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
};

/**
 * 内置 OfficeCLI 是应用自行检测并解析到**原生绝对路径**的受管 MCP server，
 * 不走用户/插件配置入口；连接前需按当前解析指纹登记启动批准（source=builtin），
 * 否则 S5 准入闸在已有登记表时会把内置连接判成未批准。
 * 只自动批准绝对路径命令，PATH 兜底命令仍走 fail-closed。
 */
async function approveBuiltinOfficeCliLaunch(config: unknown): Promise<void> {
  const cfg = config as OfficeCliLaunchConfig | null | undefined;
  if (
    !cfg ||
    cfg.type !== 'stdio' ||
    typeof cfg.command !== 'string' ||
    !isAbsolute(cfg.command)
  ) {
    return;
  }
  const { approveMcpServerLaunch } =
    await import('@openliri/mcp/serverLaunchGate');
  const approved = approveMcpServerLaunch('officecli', cfg, 'builtin');
  if (!approved) {
    logger.warn('OfficeCLI 内置 MCP 启动批准登记失败（准入闸将按未批准处理）');
  }
}

/** OfficeCLI 的 MCP 连接端口（懒加载 @openliri/mcp 的适配实现） */
function createOfficeMcpPort(): OfficeMcpPort {
  return {
    async hasOfficeCliServer() {
      const { getMCPServerManager } =
        await import('@openliri/mcp/MCPServerManager');
      return Boolean(getMCPServerManager().getServer('officecli'));
    },

    async addOfficeCliServer(config) {
      await approveBuiltinOfficeCliLaunch(config);
      const { getMCPServerManager } =
        await import('@openliri/mcp/MCPServerManager');
      getMCPServerManager().addServer(
        'officecli',
        config as unknown as MCPServerConfig
      );
    },

    async connectOfficeCliDirect(config) {
      await approveBuiltinOfficeCliLaunch(config);
      const { getMcpToolsCommandsAndResources } =
        await import('@openliri/mcp/client');
      const { getMCPServerManager } =
        await import('@openliri/mcp/MCPServerManager');
      const { mcpConnectionManager } =
        await import('@openliri/mcp/MCPConnectionManager');
      let connected = false;
      await getMcpToolsCommandsAndResources(
        (result) => {
          if (result.connection.type === 'connected') {
            getMCPServerManager().addServer(
              'officecli',
              result.connection.config
            );
            mcpConnectionManager.registerExternalConnection(
              result.connection,
              result.tools
            );
            connected = true;
          }
        },
        { officecli: config as unknown as ScopedMcpServerConfig }
      );
      return connected;
    },

    async syncServerTools(config) {
      await approveBuiltinOfficeCliLaunch(config);
      const { mcpConnectionManager } =
        await import('@openliri/mcp/MCPConnectionManager');
      const { mcpSystem } = await import('@openliri/mcp');
      // 直连路径（connectOfficeCliDirect）已经建立并回填连接时，直接刷新工具，
      // 避免同一 server 再创建第二个 SDK 子进程并泄漏旧连接。
      const existing = mcpConnectionManager.getServer('officecli');
      const existingTools = mcpConnectionManager.getServerTools('officecli');
      if (existing?.type === 'connected' && existingTools.length > 0) {
        const count = await mcpSystem.refreshAllTools();
        return { count, injectedTools: existingTools.length };
      }
      const { getMcpToolsCommandsAndResources } =
        await import('@openliri/mcp/client');
      const { getMCPServerManager } =
        await import('@openliri/mcp/MCPServerManager');
      let injectedTools = 0;
      await getMcpToolsCommandsAndResources(
        (result) => {
          if (result.connection.type === 'connected') {
            getMCPServerManager().addServer(
              'officecli',
              result.connection.config
            );
            // 同步回填连接：否则 refreshAllTools 看到 pending 连接会跳过工具注册
            mcpConnectionManager.registerExternalConnection(
              result.connection,
              result.tools
            );
          }
          if (result.tools?.length > 0) {
            mcpConnectionManager.addServerTools('officecli', result.tools);
            injectedTools = result.tools.length;
          }
        },
        { officecli: config as unknown as ScopedMcpServerConfig }
      );
      const count = await mcpSystem.refreshAllTools();
      return { count, injectedTools };
    },

    async getOfficeCliConnectionStatus() {
      const { getMCPServerManager } =
        await import('@openliri/mcp/MCPServerManager');
      const { MCPServerStatus } = await import('@openliri/mcp/types');
      const manager = getMCPServerManager();
      // 外置 SDK 连接的状态由 MCPConnectionManager 投影到 MCPServerManager；
      // 不能直接读自研 MCPConnection.getStatus()（其恒为 disconnected），否则健康检查
      // 会把已连接的内置 officecli 误判失效并每 30s 重连一次。
      const projected = manager
        .getServerInfos()
        .find((info) => info.name === 'officecli');
      const connStatus =
        projected?.status ?? manager.getServer('officecli')?.getStatus();
      return {
        connStatus,
        aliveStatuses: [MCPServerStatus.CONNECTED, MCPServerStatus.CONNECTING],
      };
    },
  };
}

/** 全局工具管理器 + 运行期元数据登记端口 */
function createDocToolsPort(): DocToolManagerPort {
  return {
    registerTool: (tool) => globalToolManager.registerTool(tool),
    unregisterTool: (name) => {
      globalToolManager.unregisterTool(name);
    },
    executeTool: (name, params, context) =>
      globalToolManager.executeTool(name, params, context),
    registerToolMeta: (name, meta) =>
      registerRuntimeToolMeta(name, {
        category: meta.category as ToolCategory,
        pack: meta.pack,
        riskClass: meta.riskClass as ToolRiskClass,
        readOnly: meta.readOnly,
        destructive: meta.destructive,
      }),
  };
}

/** 构造 doc 生命周期服务的 app 侧端口 */
export function createDocLifecyclePorts(): DocLifecyclePorts {
  return {
    featureFlag: {
      isEnabled: (flag) => feature(flag as Parameters<typeof feature>[0]),
    },
    tools: createDocToolsPort(),
    pipeline: {
      getToolRegistry: () => getToolRegistry(),
      getCoreAPI: () => getCoreAPI(),
      getWorkflowEngine: () => getWorkflowEngine(),
      createRunRecordCollector: (options) => createRunRecordCollector(options),
    },
    mcp: createOfficeMcpPort(),
    governance: OFFICE_TOOL_GOVERNANCE,
    createEditTool: () =>
      createOfficeEditTool({
        sessionToolPort: getOfficeEditSessionService(),
      }),
  };
}
