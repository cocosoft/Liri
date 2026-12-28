/**
 * 模块定义数据（核心/基础设施组；P3-3 批次1 #1824 自 ModuleDefinitions.ts 抽出，保持原 key 顺序）
 */
import { ModuleCategory, type ModuleDefinition } from './moduleTypes';
import {
  DynamicLoadMode,
  ModuleLoadPriority,
} from '@openliri/kernel/LazyModuleStrategy';
import { getLogger } from '@openliri/kernel/loggerFacade.js';

const logger = getLogger('modules:ModuleDefinitions');

export const MODULE_DEFINITIONS_CORE: Record<string, ModuleDefinition> = {
  // ==================== 核心模块 ====================

  core: {
    id: 'core',
    schedule: { priority: ModuleLoadPriority.CRITICAL, trigger: '启动必需' },
    name: 'core',
    displayName: '核心模块',
    version: '1.0.0',
    category: ModuleCategory.CORE,
    description: '应用核心功能模块，提供基础架构和生命周期管理',
    dependencies: [],
    optionalDependencies: [],
  },

  infrastructure: {
    id: 'infrastructure',
    schedule: { priority: ModuleLoadPriority.CRITICAL, trigger: '启动必需' },
    name: 'infrastructure',
    displayName: '基础设施模块',
    version: '1.0.0',
    category: ModuleCategory.INFRASTRUCTURE,
    description: '基础设施模块，提供系统级基础设施支持',
    dependencies: ['core'],
    optionalDependencies: ['monitoring'],
  },

  gateway: {
    id: 'gateway',
    schedule: {
      priority: ModuleLoadPriority.CRITICAL,
      trigger: 'Gateway 通道服务启动时初始化',
    },
    name: 'gateway',
    displayName: '网关模块',
    version: '1.0.0',
    category: ModuleCategory.INFRASTRUCTURE,
    description:
      '网关模块，提供通道管理和消息路由，支持多平台通信通道（Telegram、Discord、QQ等）的注册、连接和生命周期管理',
    dependencies: ['core', 'infrastructure'],
    optionalDependencies: ['monitoring', 'channels', 'session'],
  },

  bootstrap: {
    id: 'bootstrap',
    schedule: { priority: ModuleLoadPriority.CRITICAL, trigger: '启动引导' },
    name: 'bootstrap',
    displayName: '启动引导模块',
    version: '1.0.0',
    category: ModuleCategory.INFRASTRUCTURE,
    description: '启动引导模块，负责应用启动时的环境准备、状态初始化和引导流程',
    dependencies: ['core'],
    optionalDependencies: ['performance', 'monitoring', 'utils'],
  },

  modules: {
    id: 'modules',
    schedule: {
      priority: ModuleLoadPriority.CRITICAL,
      trigger: '模块系统自身',
    },
    name: 'modules',
    displayName: '模块系统自身',
    version: '1.0.0',
    category: ModuleCategory.INFRASTRUCTURE,
    description: '模块系统自身，管理模块注册、初始化和销毁生命周期',
    dependencies: ['core'],
    optionalDependencies: ['error', 'monitoring', 'performance'],
  },

  // ==================== 功能模块 ====================

  ai: {
    id: 'ai',
    schedule: {
      priority: ModuleLoadPriority.CRITICAL,
      trigger: '核心 AI 功能',
    },
    name: 'ai',
    displayName: 'AI模块',
    version: '1.0.0',
    category: ModuleCategory.AI,
    description: 'AI相关功能模块，提供模型管理和AI服务',
    dependencies: ['core', 'infrastructure', 'error'],
    optionalDependencies: ['monitoring'],
  },

  agent: {
    id: 'agent',
    schedule: { priority: ModuleLoadPriority.DEFERRED },
    name: 'agent',
    displayName: '代理模块',
    version: '1.0.0',
    category: ModuleCategory.AGENT,
    description:
      'AI代理功能模块，提供代理管理和执行（含子代理类型、后台运行、进度追踪、工作树隔离）',
    dependencies: ['core', 'ai', 'error'],
    optionalDependencies: ['memory', 'permission', 'monitoring'],
  },

  bridge: {
    id: 'bridge',
    schedule: { priority: ModuleLoadPriority.DEFERRED },
    name: 'bridge',
    displayName: '桥接模块',
    version: '1.0.0',
    category: ModuleCategory.BRIDGE,
    description: '桥接功能模块，提供会话管理和远程控制',
    dependencies: ['core', 'infrastructure', 'oauth', 'error'],
    optionalDependencies: ['memory', 'monitoring'],
  },

  // ==================== 界面模块 ====================

  ink: {
    id: 'ink',
    schedule: {
      priority: ModuleLoadPriority.DEFERRED,
      loadMode: DynamicLoadMode.ON_DEMAND,
    },
    name: 'ink',
    displayName: 'Ink UI渲染引擎',
    version: '1.0.0',
    category: ModuleCategory.UI,
    description:
      'Ink UI渲染引擎（React for CLI），提供Box、Text、Link等终端UI组件和useInput、useApp等Hooks',
    dependencies: ['core', 'infrastructure'],
    optionalDependencies: ['monitoring', 'utils'],
  },

  ui: {
    id: 'ui',
    schedule: {
      priority: ModuleLoadPriority.DEFERRED,
      loadMode: DynamicLoadMode.ON_DEMAND,
    },
    name: 'ui',
    displayName: '用户界面模块',
    version: '1.1.0',
    category: ModuleCategory.UI,
    description:
      '用户界面模块，提供React组件和界面交互，包括消息气泡组件、Markdown渲染组件、Ink组件系统（Box、Text、Link、Progress等）和自定义Hooks（useInput、useApp、useStdin）',
    dependencies: ['core', 'infrastructure', 'ink'],
    optionalDependencies: ['monitoring', 'utils'],
  },

  cli: {
    id: 'cli',
    schedule: { priority: ModuleLoadPriority.DEFERRED },
    name: 'cli',
    displayName: '命令行界面模块',
    version: '1.1.0',
    category: ModuleCategory.CLI,
    description:
      '命令行界面模块，提供命令行交互功能，包括远程IO、结构化IO、认证处理器、自动模式处理器、MCP处理器、插件处理器、Agent处理器、退出处理和自动更新功能',
    dependencies: ['core', 'infrastructure'],
    optionalDependencies: ['memory', 'monitoring'],
  },

  // ==================== 工具模块 ====================

  tools: {
    id: 'tools',
    schedule: {
      priority: ModuleLoadPriority.CRITICAL,
      trigger: '工具管理器启动时预创建',
    },
    name: 'tools',
    displayName: '工具管理模块',
    version: '1.0.0',
    category: ModuleCategory.TOOLS,
    description: '工具管理模块，提供工具注册和执行功能',
    dependencies: ['core', 'infrastructure', 'error'],
    optionalDependencies: ['memory', 'monitoring'],
  },

  commands: {
    id: 'commands',
    schedule: {
      priority: ModuleLoadPriority.CRITICAL,
      trigger: '命令系统启动时初始化',
    },
    name: 'commands',
    displayName: '命令模块',
    version: '1.0.0',
    category: ModuleCategory.COMMANDS,
    description: '命令模块，提供命令注册和执行功能',
    dependencies: ['core', 'cli'],
    optionalDependencies: ['tools', 'monitoring'],
  },

  // ==================== 数据模块 ====================

  memory: {
    id: 'memory',
    schedule: {
      priority: ModuleLoadPriority.DEFERRED,
      loadMode: DynamicLoadMode.ON_DEMAND,
    },
    name: 'memory',
    displayName: '记忆管理模块',
    version: '1.0.0',
    category: ModuleCategory.MEMORY,
    description: '记忆管理模块，提供记忆存储和检索功能',
    dependencies: ['core', 'infrastructure', 'error'],
    optionalDependencies: ['monitoring', 'utils'],
  },

  cache: {
    id: 'cache',
    schedule: { priority: ModuleLoadPriority.CRITICAL, trigger: '缓存系统' },
    name: 'cache',
    displayName: '缓存模块',
    version: '1.0.0',
    category: ModuleCategory.CACHE,
    description: '缓存模块，提供数据缓存和性能优化功能',
    dependencies: ['core', 'infrastructure'],
    optionalDependencies: ['monitoring'],
  },

  // ==================== 系统模块 ====================

  security: {
    id: 'security',
    schedule: {
      priority: ModuleLoadPriority.DEFERRED,
      loadMode: DynamicLoadMode.ON_DEMAND,
    },
    name: 'security',
    displayName: '安全模块',
    version: '1.0.0',
    category: ModuleCategory.SECURITY,
    description: '安全模块，提供安全防护和审计功能',
    dependencies: ['core', 'infrastructure', 'error'],
    optionalDependencies: ['monitoring'],
  },

  oauth: {
    id: 'oauth',
    schedule: { priority: ModuleLoadPriority.DEFERRED },
    name: 'oauth',
    displayName: 'OAuth认证模块',
    version: '2.0.0',
    category: ModuleCategory.SECURITY,
    description:
      'OAuth 2.0认证模块，提供完整的Token管理、Discovery和动态客户端注册功能',
    dependencies: ['core', 'infrastructure', 'config'],
    optionalDependencies: ['monitoring'],
  },

  permission: {
    id: 'permission',
    schedule: { priority: ModuleLoadPriority.DEFERRED },
    name: 'permission',
    displayName: '权限模块',
    version: '1.0.0',
    category: ModuleCategory.SECURITY,
    description: '权限模块，提供细粒度工具和文件系统权限控制',
    dependencies: ['core', 'security'],
    optionalDependencies: ['monitoring'],
  },

  performance: {
    id: 'performance',
    schedule: {
      priority: ModuleLoadPriority.CRITICAL,
      trigger: '性能追踪系统',
    },
    name: 'performance',
    displayName: '性能模块',
    version: '1.0.0',
    category: ModuleCategory.PERFORMANCE,
    description: '性能模块，提供性能监控和优化功能',
    dependencies: ['core', 'infrastructure', 'error'],
    optionalDependencies: ['monitoring'],
  },

  monitoring: {
    id: 'monitoring',
    schedule: {
      priority: ModuleLoadPriority.CRITICAL,
      trigger: '监控服务启动时启动',
    },
    name: 'monitoring',
    displayName: '监控模块',
    version: '1.0.0',
    category: ModuleCategory.MONITORING,
    description: '监控模块，提供系统监控和告警功能',
    dependencies: ['core', 'infrastructure', 'error'],
    optionalDependencies: ['performance'],
  },

  featureflags: {
    id: 'featureflags',
    schedule: {
      priority: ModuleLoadPriority.DEFERRED,
      loadMode: DynamicLoadMode.ON_DEMAND,
    },
    name: 'featureflags',
    displayName: '功能开关模块',
    version: '1.0.0',
    category: ModuleCategory.SECURITY,
    description: '功能开关模块，提供条件编译和加载功能',
    dependencies: ['core', 'infrastructure'],
    optionalDependencies: ['monitoring'],
  },

  // ==================== 其他模块 ====================

  analytics: {
    id: 'analytics',
    schedule: { priority: ModuleLoadPriority.DEFERRED },
    name: 'analytics',
    displayName: '分析模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description: '分析模块，提供数据分析和统计功能',
    dependencies: ['core', 'infrastructure'],
    optionalDependencies: ['monitoring'],
  },

  buddy: {
    id: 'buddy',
    schedule: {
      priority: ModuleLoadPriority.DEFERRED,
      loadMode: DynamicLoadMode.ON_DEMAND,
    },
    name: 'buddy',
    displayName: '伙伴模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description: '伙伴模块，提供虚拟伙伴生成和交互功能',
    dependencies: ['core', 'ui'],
    optionalDependencies: ['monitoring'],
  },

  chat: {
    id: 'chat',
    schedule: { priority: ModuleLoadPriority.DEFERRED },
    name: 'chat',
    displayName: '聊天模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description: '聊天模块，提供聊天会话管理功能',
    dependencies: ['core', 'ai', 'error'],
    optionalDependencies: ['memory', 'monitoring'],
  },

  chronos: {
    id: 'chronos',
    schedule: {
      priority: ModuleLoadPriority.DEFERRED,
      loadMode: DynamicLoadMode.ON_DEMAND,
    },
    name: 'chronos',
    displayName: '时间管理模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description: '时间管理模块，提供任务调度和定时功能',
    dependencies: ['core', 'infrastructure'],
    optionalDependencies: ['monitoring'],
  },

  config: {
    id: 'config',
    schedule: { priority: ModuleLoadPriority.CRITICAL, trigger: '配置管理' },
    name: 'config',
    displayName: '配置模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description: '配置模块，提供配置管理和验证功能',
    dependencies: ['core', 'infrastructure'],
    optionalDependencies: ['monitoring'],
  },

  context: {
    id: 'context',
    schedule: { priority: ModuleLoadPriority.CRITICAL, trigger: '上下文管理' },
    name: 'context',
    displayName: '上下文模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description: '上下文模块，提供上下文管理和注入功能',
    dependencies: ['core', 'infrastructure'],
    optionalDependencies: ['memory', 'monitoring'],
  },

  cost: {
    id: 'cost',
    schedule: { priority: ModuleLoadPriority.DEFERRED },
    name: 'cost',
    displayName: '成本模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description: '成本模块，提供成本监控和分析功能',
    dependencies: ['core', 'infrastructure'],
    optionalDependencies: ['memory', 'monitoring'],
    // A6-4-4 batch8：兼容 initialize 迁移为统一生命周期 onReady（经 PluginHost 适配器执行/隔离）
    // 初始化成本跟踪系统：注册 COST_RECORDED 事件订阅，将成本事件持久化到 cost_records 表
    onReady: async () => {
      const { initializeCostTrackingSystem } =
        await import('@openliri/infra/cost');
      await initializeCostTrackingSystem();
    },
  },

  docs: {
    id: 'docs',
    schedule: { priority: ModuleLoadPriority.DEFERRED },
    name: 'docs',
    displayName: '文档语料模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description: '文档语料模块，提供文档语料管理和帮助功能',
    dependencies: ['core', 'infrastructure'],
    optionalDependencies: ['memory', 'monitoring'],
  },

  daemon: {
    id: 'daemon',
    schedule: {
      priority: ModuleLoadPriority.DEFERRED,
      loadMode: DynamicLoadMode.ON_DEMAND,
    },
    name: 'daemon',
    displayName: '守护进程模块',
    version: '1.0.0',
    category: ModuleCategory.INFRASTRUCTURE,
    // T-③05（2026-10-03）：原描述含「任务队列（TaskQueue）」——该队列链已下线（无装配点/无消费者，见
    // `daemon/README.md` 与 `daemon/index.ts` 注释），描述随之更正（避免文档承诺不存在的能力）。
    description:
      '守护进程子系统，提供进程管理（ProcessManager）与进程间通信（IPCService）',
    dependencies: ['core', 'monitoring'],
    optionalDependencies: ['chronos'],
  },

  error: {
    id: 'error',
    schedule: {
      priority: ModuleLoadPriority.CRITICAL,
      trigger: '错误处理基础设施',
    },
    name: 'error',
    displayName: '错误处理模块',
    version: '2.0.0',
    category: ModuleCategory.INFRASTRUCTURE,
    description:
      '错误处理基础设施模块，提供错误分类、场景化 API 错误处理、增强重试机制、SSL 错误分析、双消息遥测安全和外部监控集成',
    dependencies: ['core'],
    optionalDependencies: ['infrastructure', 'memory'],
  },

  hooks: {
    id: 'hooks',
    schedule: { priority: ModuleLoadPriority.CRITICAL, trigger: '事件系统' },
    name: 'hooks',
    displayName: '钩子模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description: '钩子模块，提供事件处理和扩展点功能',
    dependencies: ['core', 'infrastructure'],
    optionalDependencies: ['monitoring'],
  },

  lsp: {
    id: 'lsp',
    schedule: {
      priority: ModuleLoadPriority.DEFERRED,
      loadMode: DynamicLoadMode.ON_DEMAND,
    },
    name: 'lsp',
    displayName: 'LSP模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description: 'LSP模块，提供语言服务器协议支持',
    dependencies: ['core', 'infrastructure'],
    optionalDependencies: ['memory', 'monitoring'],
  },

  mcp: {
    id: 'mcp',
    schedule: {
      priority: ModuleLoadPriority.CRITICAL,
      trigger: '启动必需（doc 模块依赖 mcp 注册 MCP 工具）',
    },
    name: 'mcp',
    displayName: 'MCP模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description: 'MCP模块，提供模型控制协议支持',
    dependencies: ['core', 'infrastructure', 'featureflags', 'oauth'],
    optionalDependencies: ['memory', 'monitoring'],
    // 2026-08-06 P0-1：补模块生命周期接线（原仅元数据、无 instance → 注册后 initialize 空操作，MCP 从未实际初始化）
    // A6-4-4 batch8：兼容 initialize/destroy 迁移为统一生命周期 onReady/onDestroy
    async onLoad(): Promise<void> {
      // 生命周期契约占位：MCP 初始化在 onReady 执行（避免同步阻塞启动）
    },
    async onReady() {
      const { mcpSystem } = await import('@openliri/mcp');
      // 2026-10-01 B18-a：**工具注册端口的组合根注入**。
      // `MCPToolBridge`(service) 已删除对 `@modules/tools`(app) 的静态依赖；本文件属 **app 层**
      // （见 `scripts/modules-to-layers.json`）⇒ `modules -> tools` **同层合法**。
      // 注入与初始化在**同一次调用**内完成 ⇒ 无启动时序窗口（规避 C1/C2 级问题）。
      // 端口类型用 `Parameters<typeof mcpSystem.initialize>[0]` 表达 ⇒ 无需新增类型导入。
      const { getToolManager } = await import('@modules/tools');
      const toolManager = getToolManager();
      const toolPort: Parameters<typeof mcpSystem.initialize>[0] = {
        registerTool: (tool) => toolManager.registerTool(tool),
        unregisterTool: (name) => toolManager.unregisterTool(name),
      };
      // 3 秒超时保护：MCP 初始化失败/超时仅 warn 不阻塞启动（参照 prefetchOfficialMcpUrls 风格）
      await Promise.race([
        mcpSystem.initialize(toolPort),
        new Promise<void>((_, reject) =>
          setTimeout(() => reject(new Error('mcp_init_timeout')), 3000)
        ),
      ]).catch((err) => {
        logger.warn(`MCP 系统初始化超时或失败（非阻塞）: ${String(err)}`);
      });
    },
    async onDestroy() {
      const { mcpSystem } = await import('@openliri/mcp');
      await mcpSystem.cleanup();
    },
  },

  'plugin-sdk': {
    id: 'plugin-sdk',
    schedule: { priority: ModuleLoadPriority.CRITICAL, trigger: '启动必需' },
    name: 'plugin-sdk',
    displayName: '插件 SDK 边界',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description:
      '插件 SDK 边界模块，为第三方插件开发者提供纯净的 SDK 边界，不含核心模块反向引用',
    dependencies: [],
    optionalDependencies: [],
  },
};
