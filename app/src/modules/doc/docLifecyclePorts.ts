/**
 * DocModule 生命周期端口装配（app 侧，A6-1-2c）
 *
 * 包内 `@openliri/office/doc/DocLifecycleService` 不 import `@modules/*`，
 * 此处把 app 全局单例与动态 `@openliri/mcp/**` 适配为 `DocLifecyclePorts`。
 * MCP 模块仍在每次调用时动态 import，保持既有懒加载时机与失败隔离语义。
 */
import { feature } from '@openliri/kernel';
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
} from '@openliri/office/ports';

/** OfficeCLI 的 MCP 连接端口（懒加载 @openliri/mcp 的适配实现） */
function createOfficeMcpPort(): OfficeMcpPort {
  return {
    async hasOfficeCliServer() {
      const { getMCPServerManager } =
        await import('@openliri/mcp/MCPServerManager');
      return Boolean(getMCPServerManager().getServer('officecli'));
    },

    async addOfficeCliServer(config) {
      const { getMCPServerManager } =
        await import('@openliri/mcp/MCPServerManager');
      getMCPServerManager().addServer(
        'officecli',
        config as unknown as MCPServerConfig
      );
    },

    async connectOfficeCliDirect(config) {
      const { getMcpToolsCommandsAndResources } =
        await import('@openliri/mcp/client');
      const { getMCPServerManager } =
        await import('@openliri/mcp/MCPServerManager');
      let connected = false;
      await getMcpToolsCommandsAndResources(
        (result) => {
          if (result.connection.type === 'connected') {
            getMCPServerManager().addServer(
              'officecli',
              result.connection.config
            );
            connected = true;
          }
        },
        { officecli: config as unknown as ScopedMcpServerConfig }
      );
      return connected;
    },

    async syncServerTools(config) {
      const { getMcpToolsCommandsAndResources } =
        await import('@openliri/mcp/client');
      const { mcpConnectionManager } =
        await import('@openliri/mcp/MCPConnectionManager');
      let injectedTools = 0;
      await getMcpToolsCommandsAndResources(
        (result) => {
          if (result.tools?.length > 0) {
            mcpConnectionManager.addServerTools('officecli', result.tools);
            injectedTools = result.tools.length;
          }
        },
        { officecli: config as unknown as ScopedMcpServerConfig }
      );
      const { mcpSystem } = await import('@openliri/mcp');
      const count = await mcpSystem.refreshAllTools();
      return { count, injectedTools };
    },

    async getOfficeCliConnectionStatus() {
      const { getMCPServerManager } =
        await import('@openliri/mcp/MCPServerManager');
      const { MCPServerStatus } = await import('@openliri/mcp/types');
      const connStatus = getMCPServerManager()
        .getServer('officecli')
        ?.getStatus();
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
  };
}
