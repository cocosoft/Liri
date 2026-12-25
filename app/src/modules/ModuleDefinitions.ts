/**
 * 模块定义文件
 * 统一定义所有模块的基本信息、依赖关系和生命周期
 */

import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
} from '@openliri/infra/error/types';
// 错误码表本体在内核（core 层）；这里经 `error` 模块桶转出 —— 单点出口，R03-002 口径
import { ErrorCodes } from '@openliri/infra/error';
import { ModuleCategory, type ModuleDefinition } from './moduleTypes';
import {
  DynamicLoadMode,
  ModuleLoadPriority,
} from '@openliri/kernel/LazyModuleStrategy';

import { getLogger } from '@openliri/kernel/loggerFacade.js';
const logger = getLogger('modules:ModuleDefinitions');

/**
 * 所有模块的定义
 */
export const MODULE_DEFINITIONS: Record<string, ModuleDefinition> = {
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

  plugins: {
    id: 'plugins',
    schedule: {
      priority: ModuleLoadPriority.CRITICAL,
      trigger: '可扩展性服务启动时初始化',
    },
    name: 'plugins',
    displayName: '插件模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description: '插件模块，提供插件管理和扩展功能',
    dependencies: ['core', 'infrastructure'],
    optionalDependencies: ['memory', 'monitoring'],
  },

  query: {
    id: 'query',
    schedule: { priority: ModuleLoadPriority.DEFERRED },
    name: 'query',
    displayName: '查询模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description: '查询模块，提供查询引擎和用户输入处理',
    dependencies: ['core', 'infrastructure'],
    optionalDependencies: ['monitoring'],
  },

  remote: {
    id: 'remote',
    schedule: {
      priority: ModuleLoadPriority.DEFERRED,
      loadMode: DynamicLoadMode.ON_DEMAND,
    },
    name: 'remote',
    displayName: '远程连接模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description:
      '远程连接模块，提供SSH连接管理、连接池、密钥管理和远程会话功能',
    dependencies: ['core', 'infrastructure', 'security'],
    optionalDependencies: ['monitoring'],
  },

  sandbox: {
    id: 'sandbox',
    schedule: {
      priority: ModuleLoadPriority.DEFERRED,
      loadMode: DynamicLoadMode.ON_DEMAND,
    },
    name: 'sandbox',
    displayName: '沙箱模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description: '沙箱模块，提供代码执行隔离环境',
    dependencies: ['core', 'security', 'featureflags'],
    optionalDependencies: ['monitoring'],
  },

  services: {
    id: 'services',
    schedule: { priority: ModuleLoadPriority.DEFERRED },
    name: 'services',
    displayName: '服务模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description:
      '服务模块，提供各种系统服务功能，包括API客户端、分析服务、通知服务、语音服务、技能搜索和工具摘要',
    dependencies: ['core', 'infrastructure'],
    optionalDependencies: ['monitoring', 'voice'],
  },

  voice: {
    id: 'voice',
    schedule: {
      priority: ModuleLoadPriority.DEFERRED,
      loadMode: DynamicLoadMode.ON_DEMAND,
    },
    pluginCapability: 'speech',
    name: 'voice',
    displayName: '实时语音模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description:
      '实时语音交互模块，提供 WebSocket 语音会话、Gemini Live API 适配、实时工具调用桥接和音频处理',
    dependencies: ['core', 'infrastructure', 'tools'],
    optionalDependencies: ['monitoring'],
  },

  streaming: {
    id: 'streaming',
    schedule: { priority: ModuleLoadPriority.DEFERRED },
    name: 'streaming',
    displayName: '流式处理模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description:
      '流式处理模块，提供流式API集成、流式错误处理、重试/断路器模式和背压控制',
    dependencies: ['core', 'infrastructure', 'services'],
    optionalDependencies: ['monitoring'],
  },

  utils: {
    id: 'utils',
    schedule: { priority: ModuleLoadPriority.DEFERRED },
    name: 'utils',
    displayName: '工具模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description:
      '工具模块，提供通用工具函数，包括Bash工具子目录、Git工具、认证工具、安全存储、遥测、会话存储、文件历史、AWS凭证和图片处理',
    dependencies: ['core', 'infrastructure'],
    optionalDependencies: ['monitoring'],
  },

  keybindings: {
    id: 'keybindings',
    schedule: {
      priority: ModuleLoadPriority.DEFERRED,
      loadMode: DynamicLoadMode.ON_DEMAND,
    },
    name: 'keybindings',
    displayName: '快捷键管理模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description:
      '快捷键管理模块，提供动作系统、键位绑定管理、Vim模式支持和19种上下文支持',
    dependencies: ['core', 'infrastructure'],
    optionalDependencies: ['cli', 'ui', 'monitoring'],
  },

  // ==================== 新注册模块（依赖图扫描后添加） ====================

  channels: {
    id: 'channels',
    schedule: {
      priority: ModuleLoadPriority.CRITICAL,
      trigger: '启动时自动注册通道',
    },
    name: 'channels',
    displayName: '渠道模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description: '渠道模块，提供多平台通信渠道（QQ等）的注册和管理',
    dependencies: ['core'],
    optionalDependencies: ['monitoring', 'error', 'ai', 'security'],
  },

  session: {
    id: 'session',
    schedule: { priority: ModuleLoadPriority.DEFERRED },
    name: 'session',
    displayName: '会话模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description: '会话模块，提供会话管理和持久化功能',
    dependencies: ['core'],
    optionalDependencies: ['error', 'monitoring'],
  },

  skills: {
    id: 'skills',
    schedule: { priority: ModuleLoadPriority.DEFERRED },
    pluginCapability: 'skill',
    name: 'skills',
    displayName: '技能模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description: '技能模块，提供技能注册、守卫和集线器功能',
    dependencies: ['core'],
    optionalDependencies: [
      'context',
      'monitoring',
      'error',
      'tools',
      'chronos',
      'services',
      'plugins',
      'utils',
    ],
  },

  runtime: {
    id: 'runtime',
    schedule: { priority: ModuleLoadPriority.DEFERRED },
    name: 'runtime',
    displayName: '运行时模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description: '运行时模块，提供 API 运行时服务',
    dependencies: ['core'],
    optionalDependencies: ['error', 'tools', 'chat', 'monitoring', 'utils'],
  },

  acp: {
    id: 'acp',
    schedule: {
      priority: ModuleLoadPriority.DEFERRED,
      loadMode: DynamicLoadMode.ON_DEMAND,
    },
    name: 'acp',
    displayName: 'ACP 协议模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description:
      'Agent Communication Protocol 模块，提供 Agent 间标准化通信和权限协商',
    dependencies: ['core'],
    optionalDependencies: ['error', 'tools', 'monitoring', 'utils'],
  },

  tasks: {
    id: 'tasks',
    schedule: { priority: ModuleLoadPriority.DEFERRED },
    name: 'tasks',
    displayName: '任务模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description: '任务模块，提供任务管理和执行功能',
    dependencies: ['core'],
    optionalDependencies: ['tools', 'chat', 'monitoring'],
  },

  vim: {
    id: 'vim',
    schedule: {
      priority: ModuleLoadPriority.DEFERRED,
      loadMode: DynamicLoadMode.ON_DEMAND,
    },
    name: 'vim',
    displayName: 'Vim 模式模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description: 'Vim 模式模块，提供 Vim 风格的编辑器模式支持',
    dependencies: ['core'],
    optionalDependencies: ['monitoring'],
  },

  media: {
    id: 'media',
    schedule: { priority: ModuleLoadPriority.DEFERRED },
    pluginCapability: 'image_generation',
    name: 'media',
    displayName: '媒体模块',
    version: '1.1.0',
    category: ModuleCategory.OTHER,
    description:
      '媒体模块，提供图片编辑、视频处理、二维码、PDF提取等 15 个 AI 工具',
    dependencies: ['core'],
    optionalDependencies: ['monitoring'],
    // A6-4-4 batch8：main.ts 直接驱动迁移为统一生命周期 onReady/onDestroy；
    // 内部经 MediaModule 单例 helper 保证重复调用幂等（deferred 调度与 main.ts 显式触发共用）。
    onReady: async () => {
      const { ensureMediaModuleReady } = await import('@modules/tools');
      await ensureMediaModuleReady();
    },
    onDestroy: async () => {
      const { destroyMediaModule } = await import('@modules/tools');
      await destroyMediaModule();
    },
  },

  flows: {
    id: 'flows',
    schedule: {
      priority: ModuleLoadPriority.DEFERRED,
      loadMode: DynamicLoadMode.ON_DEMAND,
    },
    name: 'flows',
    displayName: '流程引擎模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description: '流程引擎模块，提供工作流引擎和流程编排功能',
    dependencies: ['core'],
    optionalDependencies: [],
  },

  workflow: {
    id: 'workflow',
    schedule: { priority: ModuleLoadPriority.DEFERRED },
    name: 'workflow',
    displayName: '工作流模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description:
      '工作流能力 seam：统一编排契约（Provider 注册表）、封闭失败语义与依赖调度（复用图内核的拓扑序与成环检测）；具体编排由各领域模块以 Provider 注册',
    dependencies: ['core'],
    optionalDependencies: ['monitoring'],
  },

  governance: {
    id: 'governance',
    schedule: { priority: ModuleLoadPriority.DEFERRED },
    name: 'governance',
    displayName: '治理模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description: '治理模块，提供权限治理、钩子管理和沙箱监控功能',
    dependencies: ['core'],
    optionalDependencies: [
      'monitoring',
      'permission',
      'hooks',
      'sandbox',
      'tools',
      'error',
    ],
  },

  enterprise: {
    id: 'enterprise',
    schedule: {
      priority: ModuleLoadPriority.DEFERRED,
      loadMode: DynamicLoadMode.ON_DEMAND,
    },
    name: 'enterprise',
    displayName: '企业版模块',
    tier: 'enterprise',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description: '企业版模块，提供企业级功能支持',
    dependencies: ['core'],
    optionalDependencies: ['error', 'monitoring', 'sandbox'],
  },

  knowledge: {
    id: 'knowledge',
    schedule: { priority: ModuleLoadPriority.DEFERRED },
    name: 'knowledge',
    displayName: '知识库模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description: '知识库核心模块，提供混合搜索路由、知识编译和知识摘要服务',
    dependencies: ['core', 'ai'],
    optionalDependencies: ['monitoring', 'memory', 'docs'],
  },

  credentials: {
    id: 'credentials',
    schedule: {
      priority: ModuleLoadPriority.DEFERRED,
      loadMode: DynamicLoadMode.ON_DEMAND,
    },
    name: 'credentials',
    displayName: '凭据管理模块',
    version: '1.0.0',
    category: ModuleCategory.SECURITY,
    description: '凭据管理系统，提供安全凭据的加密存储、轮换和审计',
    dependencies: ['core'],
    optionalDependencies: ['monitoring'],
  },

  delivery: {
    id: 'delivery',
    schedule: {
      priority: ModuleLoadPriority.DEFERRED,
      loadMode: DynamicLoadMode.ON_DEMAND,
    },
    name: 'delivery',
    displayName: '投递模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description:
      '投递系统，提供转录归档、磁盘监控和多适配器投递（控制台/文件/Webhook）',
    dependencies: ['core'],
    optionalDependencies: ['monitoring'],
  },

  'auto-reply': {
    id: 'auto-reply',
    schedule: {
      priority: ModuleLoadPriority.DEFERRED,
      loadMode: DynamicLoadMode.ON_DEMAND,
    },
    name: 'auto-reply',
    displayName: '自动回复模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description: '自动回复系统，提供基于规则的自动回复引擎',
    dependencies: ['core'],
    optionalDependencies: ['error'],
  },

  diagnostics: {
    id: 'diagnostics',
    schedule: { priority: ModuleLoadPriority.DEFERRED },
    name: 'diagnostics',
    displayName: '诊断模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description: '诊断服务，提供系统健康检查、诊断报告和环境检测',
    dependencies: ['core'],
    optionalDependencies: ['monitoring'],
  },

  extensions: {
    id: 'extensions',
    schedule: {
      priority: ModuleLoadPriority.DEFERRED,
      loadMode: DynamicLoadMode.ON_DEMAND,
    },
    name: 'extensions',
    displayName: 'Provider 扩展模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description: 'Provider 扩展入口，提供第三方 AI 模型 Provider 的插件化注册',
    dependencies: ['core', 'plugin-sdk'],
    optionalDependencies: ['monitoring', 'error'],
  },

  insights: {
    id: 'insights',
    // A6-2c 评估（2026-12-15）：仅元数据占位，无独立实现目录/生命周期钩子；
    // 真实引擎在 @openliri/infra/analytics，CLI 薄壳在 commands/builtin/insights。
    // 裁定保留元数据（归并 analytics/命令层，不另建包），避免破坏模块投影与启停表。
    schedule: {
      priority: ModuleLoadPriority.DEFERRED,
      loadMode: DynamicLoadMode.ON_DEMAND,
    },
    name: 'insights',
    displayName: '洞察模块',
    version: '1.0.0',
    category: ModuleCategory.OTHER,
    description: '对话洞察引擎，提供对话内容分析和洞察提取功能',
    dependencies: ['core'],
    optionalDependencies: ['monitoring'],
  },

  // ==================== AppCore 核心模块（从 AppCore.initializeCoreModules 合并） ====================

  logger: {
    id: 'logger',
    schedule: {
      priority: ModuleLoadPriority.CRITICAL,
      trigger: '日志基础设施',
    },
    name: 'logger',
    displayName: '日志系统',
    version: '1.0.0',
    category: ModuleCategory.CORE,
    description: '日志系统，提供日志记录、级别过滤和输出管理',
    dependencies: ['core'],
    optionalDependencies: [],
  },

  terminal: {
    id: 'terminal',
    schedule: {
      priority: ModuleLoadPriority.DEFERRED,
      loadMode: DynamicLoadMode.ON_DEMAND,
    },
    name: 'terminal',
    displayName: '终端UI系统',
    version: '1.0.0',
    category: ModuleCategory.UI,
    description: '终端UI系统，提供终端界面组件和交互管理',
    dependencies: ['core', 'logger'],
    optionalDependencies: [],
  },

  ecosystem: {
    id: 'ecosystem',
    schedule: {
      priority: ModuleLoadPriority.CRITICAL,
      trigger: '生态基础设施',
    },
    name: 'ecosystem',
    displayName: '插件生态系统',
    version: '1.0.0',
    category: ModuleCategory.CORE,
    description: '插件生态系统，管理插件的注册、发现和生命周期',
    dependencies: ['core', 'logger'],
    optionalDependencies: [],
  },

  sdk: {
    id: 'sdk',
    schedule: {
      priority: ModuleLoadPriority.CRITICAL,
      trigger: 'SDK 基础设施',
    },
    name: 'sdk',
    displayName: '插件 SDK 开发接口',
    version: '1.0.0',
    category: ModuleCategory.CORE,
    description: '插件 SDK 开发接口模块，为第三方插件开发者提供开发工具和接口',
    dependencies: ['core', 'ecosystem'],
    optionalDependencies: [],
  },

  // ==================== 办公模块（Office） ====================

  doc: {
    id: 'doc',
    schedule: {
      priority: ModuleLoadPriority.CRITICAL,
      trigger: '启动必需（注册 MCP 工具）',
    },
    pluginCapability: 'office',
    name: 'doc',
    displayName: '办公文档模块',
    version: '1.0.0',
    category: ModuleCategory.OFFICE,
    description:
      '文档模块，基于 OfficeCLI MCP 提供 Word/Excel/PPT 的创建、读取、修改、渲染和模板化生成',
    dependencies: ['core', 'infrastructure', 'mcp', 'tools'],
    optionalDependencies: ['monitoring'],
    // A4-0（声明式生命周期）：由统一生命周期驱动 doc 的就绪。
    // 重型初始化（OfficeCLI 探测 / MCP 直连，最长数十秒）不阻塞启动：
    // 钩子只负责在后台触发，幂等/并发单飞由 DocLifecycleService.onReady 兜底；
    // HTTP 懒触发（officeHandlers）保留作访问兜底。
    onReady: () => {
      void import('./doc/DocModule')
        .then(({ DocModule }) => DocModule.getInstance().onReady())
        .catch((error) => {
          logger.warning('doc 模块后台 onReady 失败（已隔离，不阻断启动）', {
            error: error instanceof Error ? error.message : String(error),
          });
        });
      return Promise.resolve();
    },
    onDestroy: async () => {
      const { DocModule } = await import('./doc/DocModule');
      await DocModule.getInstance().onDestroy();
    },
  },

  mail: {
    id: 'mail',
    schedule: {
      priority: ModuleLoadPriority.DEFERRED,
      loadMode: DynamicLoadMode.ON_DEMAND,
    },
    pluginCapability: 'office',
    name: 'mail',
    displayName: '邮件模块',
    version: '1.0.0',
    category: ModuleCategory.OFFICE,
    description:
      '邮件模块，提供 SMTP/IMAP 收发、OAuth2 认证、附件管理和加密凭据存储',
    dependencies: ['core', 'infrastructure', 'tools'],
    optionalDependencies: ['monitoring', 'mcp', 'doc'],
    // A4-0（声明式生命周期）：由 ModuleRegistry 在初始化后统一驱动 onReady
    onReady: async () => {
      const { MailModule } = await import('./mail/MailModule');
      await MailModule.getInstance().onReady();
    },
    onDestroy: async () => {
      const { MailModule } = await import('./mail/MailModule');
      await MailModule.getInstance().onDestroy();
    },
  },

  calendar: {
    id: 'calendar',
    schedule: {
      priority: ModuleLoadPriority.DEFERRED,
      loadMode: DynamicLoadMode.ON_DEMAND,
    },
    pluginCapability: 'office',
    name: 'calendar',
    displayName: '日历模块',
    version: '1.0.0',
    category: ModuleCategory.OFFICE,
    description: '日历模块，提供日程管理、.ics 文件操作和事件提醒',
    dependencies: ['core', 'infrastructure', 'chronos'],
    optionalDependencies: ['monitoring', 'doc', 'mail'],
    // A4-0（声明式生命周期）：由 ModuleRegistry 在初始化后统一驱动 onReady
    onReady: async () => {
      const { CalendarModule } = await import('./calendar/CalendarModule');
      await CalendarModule.getInstance().onReady();
    },
    onDestroy: async () => {
      const { CalendarModule } = await import('./calendar/CalendarModule');
      await CalendarModule.getInstance().onDestroy();
    },
  },
};

/**
 * 模块初始化顺序（拓扑排序；A4-4 起为唯一顺序 manifest）
 *
 * 调度声明（priority/loadMode/trigger）位于各模块定义的 `schedule` 字段（定义层单一事实源），
 * 本清单只表达全局顺序：
 *   - Phase 1-4: CRITICAL 优先级模块，启动时 T1 阶段急切加载
 *   - Phase 5-8: DEFERRED 优先级模块，启动完成后延迟加载
 *   - Phase 4 中的 monitoring/plugins/channels/tools/commands 在 init.ts
 *     的 T1 并行加载阶段被急切初始化（含 try/catch 容错），其定义 schedule 均为 CRITICAL。
 *
 * 定义 schedule 与本顺序清单必须保持以下对齐规则：
 *   1. CRITICAL 模块必须集中在 Phase 1-4
 *   2. DEFERRED 模块必须在 Phase 5-8（含 ON_DEMAND 子模式）
 *   3. featureflags/memory 等 ON_DEMAND 模块放在 Phase 8
 *   4. 新增模块时在定义 `schedule` 中声明优先级（`lint:arch` R10-004 校验）
 *   5. 若在 init.ts 中急切加载某模块，须将其定义为 CRITICAL
 */
export const MODULE_INITIALIZATION_ORDER: string[] = [
  // ==================== CRITICAL 阶段 ====================
  // 第一阶段：核心基础设施
  'plugin-sdk',
  'core',
  'infrastructure',

  // 第二阶段：基础功能模块
  'logger',
  'ai',
  'bootstrap',
  'config',
  'context',
  'error',
  'performance',
  'hooks',
  'ecosystem',
  'sdk',

  // 第三阶段：数据存储模块（CRITICAL 部分）
  'modules',
  'cache',

  // 第四阶段（补充）：init.ts 急切加载的模块，实际在 T1 阶段初始化
  'monitoring',
  'gateway',
  'plugins',
  'channels',
  'tools',
  'commands',
  'mcp', // MCP 模块：doc 依赖 mcp（L825），须在 doc 之前 CRITICAL 初始化，兑现"启动即用"
  'doc', // 办公模块：需在 CRITICAL 阶段初始化以注册 MCP 工具

  // ==================== DEFERRED 阶段 ====================
  // 第五阶段：功能模块
  'session',
  'skills',
  'runtime',
  'acp',
  'tasks',
  'governance',
  'memory',
  'agent',
  'bridge',
  'chat',
  'chronos',
  'cost',
  'lsp',
  'query',
  'knowledge',

  // 第六阶段：界面模块
  'terminal',
  'ink',
  'ui',
  'cli',

  // 第七阶段：系统模块
  'security',
  'oauth',
  'permission',
  'sandbox',
  'daemon',
  'credentials',

  // 第八阶段：其他模块 + ON_DEMAND 模块
  'enterprise',
  'flows',
  'workflow',
  'media',
  'vim',
  'featureflags',
  'analytics',
  'buddy',
  'docs',
  'remote',
  'services',
  'streaming',
  'utils',
  'keybindings',
  'voice',
  'delivery',
  'auto-reply',
  'diagnostics',
  'extensions',
  'insights',
  // 办公模块（mail/calendar）—— 归 **DEFERRED** 阶段：启动后由 `scheduleDeferredModules` 后台批次加载
  // （2026-10-05 订正：原注释写「已在 eager 阶段加载」与本处 DEFERRED 段自相矛盾；
  //  与 `LazyModuleStrategy` 的 `ModulePriority.DEFERRED` 声明对齐。⚠️ 同族的 `doc` 属 **CRITICAL**（见 :941），勿混）
  'mail',
  'calendar',
];

/**
 * 获取模块定义
 */
export function getModuleDefinition(id: string): ModuleDefinition {
  const definition = MODULE_DEFINITIONS[id];
  if (!definition) {
    throw new AppError(
      ErrorCodes.ENTITY_NOT_FOUND.message,
      ErrorCategory.VALIDATION,
      ErrorSeverity.MEDIUM,
      'MODULE_NOT_DEFINED',
      { moduleId: id }
    );
  }
  return definition;
}

/**
 * 获取所有模块定义
 */
export function getAllModuleDefinitions(): ModuleDefinition[] {
  return Object.values(MODULE_DEFINITIONS);
}

/**
 * 按分类获取模块定义
 */
export function getModuleDefinitionsByCategory(
  category: ModuleCategory
): ModuleDefinition[] {
  return getAllModuleDefinitions().filter(
    (module) => module.category === category
  );
}

/**
 * 验证模块依赖关系
 */
export function validateModuleDependencies(): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];

  for (const [id, definition] of Object.entries(MODULE_DEFINITIONS)) {
    // 检查依赖是否存在
    for (const depId of definition.dependencies) {
      if (!MODULE_DEFINITIONS[depId]) {
        errors.push(`模块 ${id} 依赖的模块 ${depId} 不存在`);
      }
    }

    // 检查可选依赖是否存在
    for (const depId of definition.optionalDependencies) {
      if (!MODULE_DEFINITIONS[depId]) {
        errors.push(`模块 ${id} 的可选依赖模块 ${depId} 不存在`);
      }
    }

    // 检查循环依赖（简化检查）
    const visited = new Set<string>();
    const checkCycle = (currentId: string, path: string[]) => {
      if (visited.has(currentId)) return;
      visited.add(currentId);

      const currentPath = [...path, currentId];
      const currentModule = MODULE_DEFINITIONS[currentId];

      for (const depId of currentModule.dependencies) {
        if (path.includes(depId)) {
          errors.push(`检测到循环依赖: ${[...path, depId].join(' -> ')}`);
        } else {
          checkCycle(depId, currentPath);
        }
      }
    };

    checkCycle(id, []);
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}
