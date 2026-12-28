import typescriptParser from '@typescript-eslint/parser';
import typescriptPlugin from '@typescript-eslint/eslint-plugin';
import prettierPlugin from 'eslint-plugin-prettier';
import moduleRegistryPlugin from './tools/eslint-plugin-module-registry/index.js';

export default [
  {
    ignores: [
      '**/hooks/**/*.js',
      '**/config.d.ts',
      'src/analytics/AnalyticsService.d.ts',
      // 手工诊断脚本（非应用代码）：允许 console 输出，不参与产品 lint 口径
      'tests/manual/**'
    ]
  },
  {
    files: ['**/*.ts', '**/*.tsx'],
    languageOptions: {
      parser: typescriptParser,
      parserOptions: {
        ecmaVersion: 12,
        sourceType: 'module',
        project: './tsconfig.eslint.json'
      }
    },
    plugins: {
      '@typescript-eslint': typescriptPlugin,
      prettier: prettierPlugin,
      'module-registry': moduleRegistryPlugin,
    },
    rules: {
      'prettier/prettier': 'error',
      '@typescript-eslint/interface-name-prefix': 'off',
      '@typescript-eslint/explicit-function-return-type': 'off',
      '@typescript-eslint/explicit-module-boundary-types': 'off',
      '@typescript-eslint/no-explicit-any': 'warn',
      'no-empty': 'off',
      '@typescript-eslint/no-unused-vars': ['warn', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrorsIgnorePattern: '^_',
      }],
      '@typescript-eslint/no-empty-function': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
      'no-console': 'error',
      'no-debugger': 'error',
      // R10（2026-10-09）状态复杂度门禁 — **最小启用**（「勿全量开启」）：
      // 只启「圈复杂度」一项，且为 **warn（不阻断）**。阈值 40 取自实测分布
      // （`bun run scripts/state-complexity-audit.ts`：P99=26，≥40 仅 76 个函数）
      // ⇒ 高于 P99、只对**真离群**发信号，防止新代码继续堆复杂度。
      // 数据与可行性评估见 `dev_docs/20261009/复查任务计划.md §1.9`。
      complexity: ['warn', 40],
      // 2026-11-15（P3-2 附带）：重复 `case` 标签 ⇒ 后者**不可达**（静默死代码）。
      // 实证：`BaseAIProvider.parseAnthropicSSELine` 曾有两个 `case 'content_block_delta'`
      // ⇒ 工具参数 `input_json_delta` 累积分支永不执行（已修）。全仓当时仅此 1 处。
      'no-duplicate-case': 'error',
      'module-registry/no-direct-module-import': ['error', {
        // B2-3（2026-09-23）：`goalTemplates` 是**跨模块共享的纯常量模块**
        // （零依赖、无实例/无生命周期、不需 ModuleRegistry 管理）⇒ 显式豁免直连。
        // 动机：`query/TAORLoop` 与 `chat/ReActToolLoop` 的续接文案必须**同源**
        //（CS01：禁止逐字重复副本），而"续接指令"是文案常量、无法经
        // `moduleRegistry.resolve<T>()` 在模块初始化期同步取得。
        // 2026-10-21：该文件已由 `tasks/goal/goalTemplates.ts` 下沉为 `constants/goalTemplates.ts`
        //（消费方改走 `@openliri/infra/constants` 桶；此处正则按文件名后缀匹配，仍然生效）。
        // 见 `.trae/specs/goal-entity.md` §5.3.1 #1/#2。
        // 2026-10-21（多租户 P5）：`runtime` 模块**无 index.ts**（无统一出口），删除租户的
        // 清除入口只能按子路径取用；它是"管理维护入口"、不在任何模块的公开 API 面
        // ⇒ 与 goalTemplates 同属"按文件名精确豁免"。
        // 2026-10-21（审批单一实现）：`runtime/inboxApproval` 是三条审批入口（HTTP / IM /
        // 企业审批流）共用的解析实现，同样按子路径直连（runtime 无桶）。
        // 2026-10-21（多租户 P3）：`sandbox/scopedDefaultWorkspace` 由组合根按子路径
        // 动态 import（经沙箱桶再导出会把它拉进启动面）⇒ 与上面两项同属"按文件名精确豁免"。
        allowedPaths: [
          '\\/goalTemplates$',
          '\\/tenantPurge$',
          '\\/tenantPurgeContract$',
          '\\/inboxApproval$',
          '\\/execApprovalBridge$',
          '\\/scopedDefaultWorkspace$',
          // 2026-10-28（内核外移）：从 `packages/kernel` 下放的**纯叶子模块** ——
          // 零实例、零生命周期、纯函数/常量，`moduleRegistry.resolve()` 对其不适用
          // （规则文档本就把「常量 / 工具函数」列为允许导入类）。
          // `tasks/phases` 是状态词表、`tasks/successCriteria` 是解析纯函数、
          // `security/identity` 是作用域计算、`security/outputGuardRegistry` 是无状态注册表。
          '\\/tasks\\/phases$',
          '\\/tasks\\/successCriteria$',
          '\\/security\\/identity$',
          '\\/security\\/outputGuardRegistry$',
          // 编排模式目录（原 `packages/kernel/src/core/patterns`）：纯目录 + 选择器，
          // 无实例/无生命周期（`chat → query` 只取 featureFlag 与选择器纯函数）。
          '\\/query\\/patterns$',
          // P1（2026-11-13，channels 拆包）：`channels/binding` 是**纯叶子**
          // （只读会话 metadata 的纯函数，零依赖/零生命周期）；chat 每轮调用它，
          // 若改走 `@modules/channels` 桶会把整个通道面（26 通道实现）拉进对话热路径
          // ⇒ 与 `channels/ChannelCatalog` 的"规范子入口"同口径，按文件名精确豁免。
          '\\/channels\\/binding$',
          // P2（2026-12-01，channels 去 service 依赖）：`channels/servicePorts` 是**窄注入端口**
          // （只放结构契约 + 注册/取值，零实例、零生命周期）。组合根与测试 preload 需要直连注册；
          // 若走 `@modules/channels` 桶会把整个通道面拉进启动/测试面，与 `channels/binding` 同口径豁免。
          '\\/channels\\/servicePorts$',
          // P1（2026-11-13，session 并入 `packages/service`）：`session/yield` 是**产出/续跑注册表**
          // 的窄子入口（chat 的 ReAct 循环与恢复链每轮读写它）；走 `@modules/session` 桶会把
          // 整个会话面（网关 / FTS / EventLog）拉进对话热路径，与 `channels/binding` 同口径豁免。
          '\\/session\\/yield$',
          // P1（2026-11-13，query 拆包）：以下 8 个子路径是**窄功能入口**（预算闸门 / 预算挂起 /
          // 附件预算 / 定价适配 / 单轮预检 / 熵守卫 / 预算快照 / 工具任务挂起 SPI）。
          // 拆包前它们以**相对路径**被 chat / tasks / commands / workspace 直连（不经过桶），
          // 迁入 `packages/query` 后必须走别名 —— 若改走 `@modules/query` 桶，会把 TAORLoop /
          // QueryEngine / 全量检查点存储拉进这些热路径（与 `query/patterns`、`session/yield` 同口径）。
          '\\/query\\/dailyBudgetGate$',
          // P1（2026-12-29）：`query/evaluatorSeam` 是**零实例纯函数缝**（evaluator-optimizer
          // 目标评估），组合根 `alwaysOnEntry` 启动期直连；走 `@modules/query` 桶会把
          // TAORLoop / QueryEngine 整条查询面拉进启动面 ⇒ 与 `query/dailyBudgetGate` 同口径豁免。
          '\\/query\\/evaluatorSeam$',
          '\\/query\\/budgetSuspend$',
          '\\/query\\/attachmentBudget$',
          '\\/query\\/modelPricingAdapter$',
          '\\/query\\/turnUsdPreflight$',
          '\\/query\\/guardSuspend$',
          '\\/query\\/dailyBudgetSnapshot$',
          '\\/query\\/toolJobSuspend$',
          // 2026-11-16（用户可配门控）：`query/featureGate` 是**零实例、零生命周期**的纯叶子
          // （只依赖 kernel 的 `feature()` 与 infra 的 `configManager`），是"env > 用户设置 > 默认"
          // 的唯一解析入口；chat（恢复链）/ tasks（启动期续跑扫描与二次校验）每轮现读它。
          // 若改走 `@modules/query` 桶，会把 TAORLoop / QueryEngine 等整条查询面拉进启动与恢复热路径
          // ⇒ 与上面 8 个 query 窄入口、`query/patterns` 同口径，按文件名精确豁免。
          '\\/query\\/featureGate$',
          // 2026-12-06（Phase1，审批续跑模型错配修复）：`ai/models/resolveModelIdentifier` 是
          // **纯叶子工具**（UUID → model_id 解析；无实例/无生命周期），HTTP 边界与审批续跑共用。
          // 走 `@modules/ai` 桶会把整个 AI 面（providers / 路由器）拉进恢复热路径
          // ⇒ 与上面各窄入口同口径，按文件名精确豁免。
          '\\/models\\/resolveModelIdentifier$',
        ],
      }],
      'no-restricted-imports': ['warn', {
        paths: [
          {
            name: '@modules/utils/log',
            message: '请使用 @openliri/infra/monitoring/logs/Logger',
          },
          {
            name: '@modules/utils/log.js',
            message: '请使用 @openliri/infra/monitoring/logs/Logger',
          },
          {
            name: '@modules/utils/monitoring',
            message: '日志功能已迁移至 @openliri/infra/monitoring 系列模块，metrics 功能使用 monitoring/metrics',
          },
          {
            name: '@modules/utils/monitoring.js',
            message: '日志功能已迁移至 @openliri/infra/monitoring 系列模块，metrics 功能使用 monitoring/metrics',
          },
          {
            name: '@openliri/infra/environment',
            importNames: ['resolveSoulDir'],
            message: '[路径规范] resolveSoulDir() 指向 data/soul/（第二层），SOUL.md 应使用 resolveSoulPath()，USER.md 应使用 resolveUserProfilePath()',
          },
        ],
        patterns: [
          {
            group: ['@modules/security/*'],
            message: '禁止直接引用安全模块子路径，请通过 @modules/security 门面 API 访问',
          },
        ],
      }],
      'no-restricted-syntax': [
        'warn',
        {
          selector: 'TemplateLiteral[quasis.0.value.raw="~/.pyapp"]',
          message: '[路径规范] 禁止硬编码 ~/.pyapp 路径，请使用 resolvePyappHome() 或 LIRI_HOME 环境变量',
        },
        {
          selector: 'Literal[value="~/.pyapp"]',
          message: '[路径规范] 禁止硬编码 ~/.pyapp 路径，请使用 resolvePyappHome() 或 LIRI_HOME 环境变量',
        },
      ],
      'custom-rules/no-top-level-side-effects': 'off',
      'custom-rules/no-top-level-dynamic-import': 'off',
      'custom-rules/no-process-env-top-level': 'off',
      'custom-rules/no-sync-fs': 'off',
      'custom-rules/no-process-cwd': 'off',
      'react-hooks/exhaustive-deps': 'off'
    }
  },
  {
    files: ['**/*.test.ts', '**/*.spec.ts', '**/*.test.tsx', '**/*.spec.tsx'],
    rules: {
      'no-console': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
      // R10：测试常以长分支/表驱动铺陈用例，复杂度门禁只针对**生产代码** ⇒ 测试关闭。
      complexity: 'off',
      'module-registry/no-direct-module-import': 'off'
    }
  },
  {
    files: ['src/modules/**', 'src/tools/**', 'src/runtime/**'],
    rules: {
      'module-registry/no-direct-module-import': 'off'
    }
  },
  {
    // 终端 UI 和 CLI 输出文件：精确豁免（仅保留真正需要终端输出的文件）
    files: [
      // UI 组件
      'src/ui/**/*.ts',
      'src/ui/**/*.tsx',
      // CLI 入口
      'src/cli/**/*.ts',
      'src/entrypoints/repl.ts',
      'src/entrypoints/replCommands.ts',
      'src/entrypoints/api-handler.ts',
      // CLI 子命令
      'src/chronos/cli/**/*.ts',
      'src/hooks/cli/**/*.ts',
      'src/skills/cli/**/*.ts',
      'src/plugins/cli/**/*.ts',
      'src/bridge/cli/**/*.ts',
      'src/memory/cli/**/*.ts',
      'src/mcp/cli/**/*.ts',
      // 应用命令
      'src/commands/**/*.ts',
      // 文档工具
      'src/docs/**/*.ts',
      // 脚本工具
      'src/scripts/**/*.ts',
      // D-137（2026-09-30）：**顶层 `scripts/**`**（构建 / 运维 / 迁移脚本，~60 文件）此前不在
      // eslint 的 tsconfig project 内 ⇒ 根本无法 lint（补网后实测 631 处 `no-console`）。
      // 这些是 CLI 脚本，本就应允许终端打印 ⇒ 与 `src/scripts/**` 同口径豁免。
      'scripts/**/*.ts',
    ],
    rules: {
      'no-console': 'off'
    }
  },
  {
    files: [
      'src/monitoring/logs/Logger.ts',
      'src/monitoring/exporters/ConsoleExporter.ts',
      'src/services/api/logging.ts',
      'src/utils/log.ts',
      'src/utils/debug.ts',
      'src/utils/monitoring.ts',
      'src/utils/startupProfiler.ts',
      'src/error/safeLog.ts',
    ],
    rules: {
      'no-console': 'off'
    }
  },
  {
    // 模块测试文件：允许 console 输出
    files: [
      'src/chat/ChatModuleTest.ts',
      'src/config/ConfigModuleTest.ts',
    ],
    rules: {
      'no-console': 'off'
    }
  },
  {
    // 独立终端 UI 文件：与 CLI 目录分离的终端输出文件
    files: [
      'src/main.ts',
      'src/mainRuntimeGuard.ts',
      'src/mainModelConfig.ts',
      'src/mainRepl.ts',
      'src/mainLaunchModes.ts',
      'src/mainLaunchFlow.ts',
      // 大文件拆分（spec file-size-debt-partition-plan）：`main.ts` 的启动前检查/首次引导
      // 簇外迁至此 ⇒ 与宿主同口径（首启引导本就向终端打印用户可见提示）
      'src/bootstrap/preflight.ts',
      'src/healthcheck.ts',
      'src/monitor.ts',
      'src/performance/**/*.ts',
      'src/security/audit/**/*.ts',
      'src/channels/setupChannels.ts',
      'src/channels/wechat/cli-manager.ts',
      'src/channels/DeliveryRouter.ts',
      'src/infrastructure/http/**/*.ts',
      'src/oauth/flows/**/*.ts',
      'src/tools/DependencyGraphScanner.ts',
      'src/monitoring/performance/PerformanceAnalyzer.ts',
      'src/monitoring/MonitoringService.ts',
      'src/ui/buddy/useBuddyNotification.tsx',
      'src/query/queryProfiler.ts',
      'src/query/SlowQueryDetector.ts',
      // P8（2026-11-01）：`environment` 已迁入 `packages/infra/src`（本实例只 lint `src tests`
      // ⇒ 该文件不再属于本 override 的作用域，条目随迁包删除以免留下死路径）
      'src/utils/errorHintManager.ts',
      'src/analytics/AnalyticsService.ts',
      'src/analytics/IntelligentAnalysisService.ts',
      'src/analytics/PerformanceMonitoringService.ts',
    ],
    rules: {
      'no-console': 'off'
    }
  },
  {
    files: ['**/*.js', '**/*.jsx'],
    languageOptions: {
      ecmaVersion: 12,
      sourceType: 'module'
    },
    plugins: {
      prettier: prettierPlugin
    },
    rules: {
      'prettier/prettier': 'error',
      'no-console': 'error',
      'no-debugger': 'error'
    }
  },
  {
    files: [
      'src/governance/managers/**/*.js',
      'src/utils/*.js',
      'src/analytics/**/*.js',
      'src/context/**/*.js',
    ],
    rules: {
      'no-console': 'off'
    }
  },
  {
    files: [
      'src/tools/**',
      'src/commands/**',
      'src/services/**',
      'src/hooks/**',
      'src/utils/**',
      'src/ai/**',
      'src/ink/**',
      'src/skills/**',
      'src/subagent/**',
      'src/security/**',
      'src/config/**',
      'src/agent/**',
      'src/bridge/**',
      'src/plugins/**',
      'src/session/**',
      'src/chronos/**',
      'src/cli/**',
      'src/monitoring/**',
      '../packages/kernel/src/core/**',
      'src/ui/**',
      'src/context/**',
      'src/governance/**',
      'src/performance/**',
      'src/error/**',
      'src/memory/**',
      'src/chat/**',
      'src/mcp/**',
      'src/permission/**',
      'src/tasks/**',
      'src/sandbox/**',
      'src/types/**',
      'src/analytics/**',
      'src/components/**',
      'src/remote/**',
      'src/entrypoints/**',
      'src/modules/**',
      'src/keybindings/**',
      'src/query/**',
      'src/cost/**',
      'src/docs/**',
      'src/testing/**',
      'src/daemon/**',
      'src/oauth/**',
      'src/streaming/**',
      'src/cache/**',
      'src/scripts/**',
      'src/diagnostics/**',
      'src/media/**',
      'src/buddy/**',
      'src/subagents/**',
      'src/channels/**',
      'src/constants/**',
      'src/enterprise/**',
      'src/plugin-sdk/**',
      'src/promptSuggestion/**',
      'src/trace-recording/**',
      'src/vim/**',
      'src/healthcheck.ts',
      'src/main.ts',
    ],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': 'off'
    }
  }
];
