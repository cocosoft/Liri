/**
 * 模块定义数据（扩展/延迟组；P3-3 批次1 #1824 自 ModuleDefinitions.ts 抽出，保持原 key 顺序）
 */
import { ModuleCategory, type ModuleDefinition } from './moduleTypes';
import {
  DynamicLoadMode,
  ModuleLoadPriority,
} from '@openliri/kernel/LazyModuleStrategy';
import { feature as buildFeature } from 'bun:bundle';
import { getLogger } from '@openliri/kernel/loggerFacade.js';

const logger = getLogger('modules:ModuleDefinitions');

export const MODULE_DEFINITIONS_EXTENDED: Record<string, ModuleDefinition> = {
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
      // T6：DROP_OFFICE 构建不包含 doc 模块实现（动态 import 必须位于三元分支才能 DCE）
      const docModule = buildFeature('DROP_OFFICE')
        ? null
        : import('./doc/DocModule');
      if (!docModule) return Promise.resolve();
      void docModule
        .then(({ DocModule }) => DocModule.getInstance().onReady())
        .catch((error) => {
          logger.warning('doc 模块后台 onReady 失败（已隔离，不阻断启动）', {
            error: error instanceof Error ? error.message : String(error),
          });
        });
      return Promise.resolve();
    },
    onDestroy: async () => {
      const docModule = buildFeature('DROP_OFFICE')
        ? null
        : await import('./doc/DocModule');
      if (!docModule) return;
      await docModule.DocModule.getInstance().onDestroy();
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
      const mailModule = buildFeature('DROP_OFFICE')
        ? null
        : await import('./mail/MailModule');
      if (!mailModule) return;
      await mailModule.MailModule.getInstance().onReady();
    },
    onDestroy: async () => {
      const mailModule = buildFeature('DROP_OFFICE')
        ? null
        : await import('./mail/MailModule');
      if (!mailModule) return;
      await mailModule.MailModule.getInstance().onDestroy();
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
      const calendarModule = buildFeature('DROP_OFFICE')
        ? null
        : await import('./calendar/CalendarModule');
      if (!calendarModule) return;
      await calendarModule.CalendarModule.getInstance().onReady();
    },
    onDestroy: async () => {
      const calendarModule = buildFeature('DROP_OFFICE')
        ? null
        : await import('./calendar/CalendarModule');
      if (!calendarModule) return;
      await calendarModule.CalendarModule.getInstance().onDestroy();
    },
  },
};
