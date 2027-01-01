/**
 * 架构规则检查器 (Architecture Compliance Linter)
 *
 * 在 CI 中运行：bun run scripts/lint-architecture.ts
 * AI 可在提交前手动调用检查架构合规性。
 *
 * 检查规则对应 .trae/rules/architecture-compliance.md 中的 R01-R06。
 */

import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve, relative, dirname } from 'node:path';
// R09-006（2026-10-12）：动态载入状态机**定义目录**（登记唯一事实源）需要 file:// URL
import { pathToFileURL } from 'node:url';
// R05-003（2026-10-14 双源收敛）：Console 基线的**唯一实现**（与 CI `check-console-baseline.ts` 共用）
import {
  CONSOLE_BASELINE_REL,
  type ConsoleBaseline,
  collectConsoleScanFiles,
  consoleLimit,
  countConsoleCalls,
  loadConsoleBaseline,
} from './lib/consoleCalls';
// 门禁可解释性（2026-11-01）：说明文案抽到 `lib/ruleWhy` 以便单测覆盖「每条 ruleId 都有解释」
import { explainRule } from './lib/ruleWhy';
// G1（2026-11-12）：源码扫描根单一事实源（app/src + 自动发现的 packages/*/src）
import { resolveSourceRoots } from './lib/sourceRoots';
// 2026-11-12：路径归一为 POSIX 后再匹配模块入口豁免（修 POSIX 下写死 `\` 导致的静默失焦）
import { matchesModuleEntryDir, toSrcRelativePosix } from './lib/srcRelPath';

/**
 * 测试文件排除集（2026-10-01 口径统一，用户裁定）。
 *
 * 沿革：原名 `knownSubdirExceptions`，此前**仅** R03-002（模块出口单一）使用 ⇒ 造成**同一门禁内口径不一致**：
 * R03-002 跳过测试文件，而 R00-001（分层）/ R00-003（动态跨层）**不跳**（实证：
 * `app/src/runtime/api/__tests__/CoreAPIImpl.chatStream.test.ts` 曾被计入 `runtime -> chat` 豁免）。
 * 现提升为模块级常量，并**统一**用于 R03-002 / R00-001 / R00-003。
 *
 * 口径依据（与仓内既有惯例一致）：测试文件**不属于出厂模块图**（不参与运行时装配 / 惰性加载），
 * 且 R05-012（env 门禁）· R06-009-1（碎片归集）· R07 系列**均已显式排除**测试文件。
 *
 * 注：`app/tests/**` **不在** `allFiles`（`loadFiles()` 仅收集 `app/src/**`）⇒ 天然不参与分层检查。
 */
const TEST_FILE_EXCLUSIONS = [
  '/__tests__/', // 测试文件可自由 import
  '.test.ts', // 测试文件
  '.spec.ts', // 测试文件
  '/node_modules/', // 跳过
];

// JS/TS 保留字，排除被误判为"方法名"的控制流语句
const RESERVED_WORDS = new Set([
  'if',
  'else',
  'for',
  'while',
  'switch',
  'catch',
  'return',
  'case',
  'default',
  'try',
  'finally',
  'do',
  'with',
  'class',
  'new',
  'typeof',
  'instanceof',
  'in',
  'of',
  'var',
  'let',
  'const',
  'import',
  'export',
  'throw',
  'yield',
  'await',
  'async',
  'delete',
  'void',
  'this',
  'super',
  'break',
  'continue',
  'extends',
  'function',
  'get',
  'set',
  'static',
  'private',
  'public',
  'protected',
  'interface',
  'type',
  'enum',
  'namespace',
  'declare',
  'implements',
  'abstract',
]);

/**
 * R04-001: 单文件行数上限
 * 默认 2000 行（2026-10-05 由 1000 上调）；可用环境变量 ARCH_MAX_LINES 覆盖
 * （如大型基础设施文件无需改代码即可放宽）。
 * 超限文件仍可通过 layer-exceptions.json 的 fileSizeExceptions / bulkExceptions(R04-001) 登记豁免。
 */
const MAX_FILE_LINES = Number(process.env.ARCH_MAX_LINES) || 2000;

/**
 * R01-002 的**规范错误定义文件**（显式清单，与 `canonicalEntryKeys` 同构）。
 *
 * 禁止用 `error/` 之类的**路径子串**做判据（台账 L-9563 / D-63）：子串会随"定义被下沉或搬家"失效
 * ——`AppError` 下沉到 `core/errors.ts` 后，规范文件自身曾被误判为「直接 extends Error」。
 * 新增规范位置必须在此登记（两类文件：内核基座 `core/errors.ts`、门面与子类 `error/types.ts`）。
 */
const CANONICAL_ERROR_FILES = ['core/errors.ts', 'error/types.ts'];

// ============ 类型定义 ============

interface RuleViolation {
  ruleId: string;
  severity: 'error' | 'warning';
  file: string;
  line?: number;
  message: string;
  suggestion: string;
}

interface DynamicCrossLayerRef {
  file: string;
  srcModule: string;
  srcLayer: string;
  tgtModule: string;
  tgtLayer: string;
  /** `import('…')` 或 `require('…')`（D-190② 2026-10-04 追加 require 可见化） */
  kind: 'import' | 'require';
}

interface DynamicCrossLayerBaseline {
  version: number;
  note: string;
  generatedAt: string;
  reason: string;
  expiresAt: string;
  total: number;
  combos: Record<string, { count: number }>;
}

/** `layer-exceptions.json` 条目（bulk / perModule 两类字段的并集，全部可选） */
interface LayerExceptionRecord {
  id?: string;
  ruleId?: string;
  pattern?: string;
  expiresAt?: string;
  sourceModule?: string;
  targetModule?: string;
}

// ============ 工具函数 ============

/** 递归收集目录下所有 .ts 文件（排除 node_modules） */
function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  try {
    const entries = readdirSyncFull(dir);
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        results.push(...collectTsFiles(fullPath));
      } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
        results.push(fullPath);
      }
    }
  } catch {
    // 目录不存在时忽略
  }
  return results;
}

function readdirSyncFull(
  dir: string
): Array<{ name: string; isDirectory: () => boolean }> {
  const fs = require('node:fs');
  return fs.readdirSync(dir, { withFileTypes: true });
}

// ============ 规则检查器 ============

class ArchitectureLinter {
  private violations: RuleViolation[] = [];
  private dynamicCrossLayerRefs: DynamicCrossLayerRef[] = [];
  private srcPath: string;
  /**
   * 项目根目录（解析后的绝对路径）。
   *
   * AR-2（2026-10-06）：本类中**需要定位仓库文件**的检查必须用它，❌ 不得用 `process.cwd()`
   * —— 后者随调用方 cwd 漂移（如从 `app/` 运行时解析到不存在的 `app/app/tsconfig.json`），
   * 命中 `existsSync` 判否后**静默 return**，检查形同关闭（实测 R05-007 从未真正执行）。
   * 仅用于**展示**的 `relative(process.cwd(), file)` 不在此列。
   */
  private projectDir: string;
  private allFiles: string[] = [];
  private moduleToLayer: Map<string, string> = new Map();
  private allowedDeps: Record<string, string[]> = {};
  private layerOrder: string[] = [];

  constructor(srcPath: string, projectDir: string) {
    this.srcPath = srcPath;
    this.projectDir = projectDir;
  }

  /** 加载所有源文件 */
  async loadFiles(): Promise<void> {
    this.allFiles = collectTsFiles(this.srcPath);
    console.log(`已扫描 ${this.allFiles.length} 个 TypeScript 文件`);
  }

  /** R00-003：返回本扫描根收集到的动态跨层引用（由 checkLayerCompliance 填充） */
  getDynamicCrossLayerRefs(): DynamicCrossLayerRef[] {
    return this.dynamicCrossLayerRefs;
  }

  /** 已扫描文件数（2026-12-10：供 main 做空转断言，AR-3） */
  getScannedFileCount(): number {
    return this.allFiles.length;
  }

  // ============ R01 基础设施复用 ============

  /** R01-001: 检查自建事件总线（extends EventEmitter） */
  async checkSelfBuiltEventBus(): Promise<void> {
    const skipPatterns = [
      'node:http',
      'node:net',
      'node:events',
      'Socket',
      'Server',
      'Stream',
      'Readable',
      'Writable',
      'ChildProcess',
    ];

    // 已知事件总线例外的文件路径片段（均为 P2/P3 改造计划中的真正事件总线）
    const knownEventBusExceptions = [
      'core\\gateway\\events\\GatewayEventBus.ts',
      'core/gateway/events/GatewayEventBus.ts',
      'channels\\events\\ChannelEventBus.ts',
      'channels/events/ChannelEventBus.ts',
      'session\\events\\SessionLifecycleEventBus.ts',
      'session/events/SessionLifecycleEventBus.ts',
      'voice\\VoiceEventBus.ts',
      'agent\\events\\index.ts',
      'plugins\\core\\PluginEventSystem.ts',
      'plugins/core/PluginEventSystem.ts',
    ];

    for (const file of this.allFiles) {
      // 跳过标准事件总线本身
      if (
        file.includes('core\\events\\EventBus') ||
        file.includes('core/events\\EventBus') ||
        file.includes('core/events/EventBus')
      )
        continue;

      // 跳过已知事件总线例外
      if (knownEventBusExceptions.some((e) => file.includes(e))) continue;

      const content = readFileSync(file, 'utf-8');

      // 跳过合法场景
      if (skipPatterns.some((p) => content.includes(p))) continue;

      // 判断是否是真正的事件总线（有独立事件分发基础设施）
      const eventBusInfo = this.detectCompetingEventBus(content);

      if (!eventBusInfo) continue;

      // extends EventEmitter 作为事件总线
      if (eventBusInfo.hasEventEmitter) {
        this.violations.push({
          ruleId: 'R01-001',
          severity: 'error',
          file: relative(process.cwd(), file),
          message: `${eventBusInfo.className} 使用 extends EventEmitter 作为事件总线`,
          suggestion: '替换为 core/events/EventBus.ts 的 EventBusImpl',
        });
      }

      // 自建事件分发（无 extends EventEmitter）
      if (eventBusInfo.hasSelfBuiltDispatch) {
        this.violations.push({
          ruleId: 'R01-001',
          severity: 'warning',
          file: relative(process.cwd(), file),
          message: '可能存在自建事件分发（Map<string, Handler> 模式）',
          suggestion: '替换为 core/events/EventBus.ts 的 EventBusImpl',
        });
      }
    }
  }

  /**
   * 检测文件是否包含真正的事件总线模式
   * 特征：有独立的事件分发基础设施（Handler 注册表 + 事件分发方法）
   * 非事件总线的标准 EventEmitter 使用（如通道类、服务类）不会被误报
   */
  private detectCompetingEventBus(content: string): {
    isEventBus: boolean;
    hasEventEmitter: boolean;
    hasSelfBuiltDispatch: boolean;
    className: string;
  } | null {
    const result = {
      isEventBus: false,
      hasEventEmitter: false,
      hasSelfBuiltDispatch: false,
      className: '',
    };

    // 模式1：类名包含 EventBus（自建事件总线）
    const eventBusClassMatch = content.match(
      /\bclass\s+(\w*EventBus\w*)\s*[\{<]/
    );
    if (eventBusClassMatch) {
      // KB-LINT-EVENTBUS-WRAPPER（2026-08-29）：类名含 EventBus 但内部委托
      // globalEventBus（标准总线）的"类型安全包装"（如 UiEventBus）不是竞争
      // 事件总线——纯启发式按类名误报。检测到委托标准总线则跳过。
      if (/globalEventBus\.(publish|subscribe)/.test(content)) {
        return null;
      }
      result.isEventBus = true;
      result.className = eventBusClassMatch[1];
      result.hasSelfBuiltDispatch = true;
      return result;
    }

    // 检查是否 extends EventEmitter
    const emitterMatch = content.match(
      /class\s+(\w+)\s+extends\s+EventEmitter/
    );

    // 检查是否有 Map<string, *Handler*> 模式（事件注册表）
    const hasHandlerMap = /Map\s*<\s*string\s*,\s*[^>]*[Hh]andler/.test(
      content
    );

    // 检查是否有事件分发方法
    const hasEventMethods = /\b(emit|subscribe|publish|dispatch)\s*\(/.test(
      content
    );

    // 模式2：extends EventEmitter + Handler 注册表 + 事件分发方法
    if (emitterMatch && hasHandlerMap && hasEventMethods) {
      result.isEventBus = true;
      result.hasEventEmitter = true;
      result.className = emitterMatch[1];
      return result;
    }

    // 模式3：自建 Map<string, Handler> 分发 + 事件方法（无 extends EventEmitter）
    if (hasHandlerMap && hasEventMethods) {
      result.isEventBus = true;
      result.hasSelfBuiltDispatch = true;
      // 尝试提取类名
      const genericClassMatch = content.match(/\bclass\s+(\w+)\s*[\{<]/);
      if (genericClassMatch) {
        result.className = genericClassMatch[1];
      }
      return result;
    }

    return null;
  }

  /** R01-002: 检查错误类是否继承 AppError */
  async checkErrorHierarchy(): Promise<void> {
    const stdErrors = [
      'AppError',
      'NetworkError',
      'PermissionError',
      'ValidationError',
      'ConfigParseError',
      'ShellError',
      'PluginError',
      'ToolError',
      'SecurityError',
      'DatabaseError',
      'AbortError',
      'ModuleError',
      'FallbackTriggeredError',
      'SafeTelemetryError',
      'MalformedCommandError',
      'LightweightNetworkError',
      'LightweightFileError',
      'LightweightAPIError',
      'LightweightConfigError',
    ];

    for (const file of this.allFiles) {
      // 跳过**规范错误定义文件**（显式清单，禁止路径子串 —— 见下方 CANONICAL_ERROR_FILES 注释）
      const normalizedFile = file.replace(/\\/g, '/');
      if (CANONICAL_ERROR_FILES.some((p) => normalizedFile.endsWith(p)))
        continue;

      const content = readFileSync(file, 'utf-8');

      // 检查1: 与标准错误类同名
      for (const errName of stdErrors) {
        if (errName === 'AppError') continue; // AppError 是基类
        const regex = new RegExp(
          `export\\s+(class|interface|type)\\s+${errName}\\b`
        );
        if (regex.test(content)) {
          this.violations.push({
            ruleId: 'R01-002',
            severity: 'error',
            file: relative(process.cwd(), file),
            message: `错误类 ${errName} 已在规范错误文件（core/errors.ts / error/types.ts）中定义，禁止重复定义`,
            suggestion: `删除此定义，改为从 @openliri/infra/error 导入 ${errName}`,
          });
        }
      }

      // 检查2: 直接 extends Error（非 AppError）
      const errorMatches = content.matchAll(
        /export\s+class\s+(\w+)\s+extends\s+Error\b/g
      );
      for (const match of errorMatches) {
        const className = match[1];

        // 规范错误定义文件已在循环开头按 CANONICAL_ERROR_FILES 跳过
        // 跳过压缩/打包后的文件
        if (file.includes('.min.') || file.includes('.bundle.')) continue;
        // 跳过已知的标准 Error 继承
        if (['PYAppError'].includes(className)) {
          // PYAppError 是已知的违规，已标记
          this.violations.push({
            ruleId: 'R01-002',
            severity: 'error',
            file: relative(process.cwd(), file),
            message: `${className} 直接 extends Error（应继承 AppError）`,
            suggestion: `改为 extends AppError（从 @openliri/infra/error 导入），或删除此文件合并到规范错误文件`,
          });
          continue;
        }

        this.violations.push({
          ruleId: 'R01-002',
          severity: 'warning',
          file: relative(process.cwd(), file),
          message: `${className} 直接 extends Error，应继承 AppError`,
          suggestion: `改为 extends AppError（从 @openliri/infra/error 导入）`,
        });
      }
    }
  }

  /** R01-003: 检查自建重试逻辑 */
  async checkSelfBuiltRetry(): Promise<void> {
    for (const file of this.allFiles) {
      // 跳过标准重试实现
      if (
        file.includes('query\\withRetry.ts') ||
        file.includes('query/withRetry.ts')
      )
        continue;
      if (
        file.includes('utils\\withRetry.ts') ||
        file.includes('utils/withRetry.ts')
      )
        continue;

      // 跳过测试文件
      if (file.endsWith('.test.ts') || file.endsWith('.spec.ts')) continue;

      // R01-003 已知例外：领域内建重试（记录在 architecture-compliance.md 已知例外表中）
      const skipExceptions = [
        'services\\api\\client.ts',
        'services/api/client.ts',
        'bridge\\api\\BridgeApi.ts',
        'bridge/api/BridgeApi.ts',
        'mcp\\reconnect.ts',
        'mcp/reconnect.ts',
        'chat\\tool\\SmartToolIntegrator.ts',
        'chat/tool/SmartToolIntegrator.ts',
        'session\\platform\\WebhookPlatform.ts',
        'session/platform/WebhookPlatform.ts',
        'streaming\\IncrementalRetry.ts',
        'streaming/IncrementalRetry.ts',
        // R01-003 AC-1 治理落地：channel-handlers 出站消息重试（2026-08-21 复核登记）
        // → 属于"跨 N 条独立 onOutbound 失败消息的 15s 批处理延迟调度状态机"，
        //   不是 R01-003 要禁止的"单请求线性重试"语义；硬套 withRetry 反而引入更复杂的 timer/drain 管理
        //   （详见 architecture-compliance.md 已知例外 R01-003 channel-handlers 条目）
        'infrastructure\\http\\handlers\\channel-handlers.ts',
        'infrastructure/http/handlers/channel-handlers.ts',
        // 大文件拆分（spec file-size-debt-partition-plan，2026-10-06）：`main.ts` 的启动前检查/首次引导
        // 簇外迁至本文件 ⇒ 命中的是**首启引导重试计数**（`.onboard_retry` 持久化计数 + `MAX_ONBOARD_RETRIES`
        // 判定），语义是"引导未完成则下次启动再试"，**非** R01-003 所禁的"对单个请求做线性重试"
        // ⇒ 套 `withRetry` 不适用（无被重试的操作，只有计数落盘）。
        'bootstrap\\preflight.ts',
        'bootstrap/preflight.ts',
        // 第二组：2026-Q3 前计划迁移
        'core\\utils\\ErrorHandler.ts',
        'core/utils/ErrorHandler.ts',
        'ai\\providers\\BaseAIProvider.ts',
        'ai/providers/BaseAIProvider.ts',
        // 2026-12-28 P3-3：BaseAIProvider 按行数拆分出的同域 HTTP/流式辅助文件（沿用原文件例外）
        'ai\\providers\\baseProviderHttpBase.ts',
        'ai/providers/baseProviderHttpBase.ts',
        'ai\\providers\\baseProviderSupport.ts',
        'ai/providers/baseProviderSupport.ts',
        'agent\\cli-runner\\index.ts',
        'agent/cli-runner/index.ts',
        'performance\\CodeOptimizer.ts',
        'performance/CodeOptimizer.ts',
        'mcp\\MCPCompatibilityTester.ts',
        'mcp/MCPCompatibilityTester.ts',
        'remote\\RemoteTaskScheduler.ts',
        'remote/RemoteTaskScheduler.ts',
        // 第三组：误报或领域重试，2026-Q3 前清理
        'chronos\\CronSubprocessExecutor.ts',
        'chronos/CronSubprocessExecutor.ts',
        'agent\\remote\\RemoteAgentProtocol.ts',
        'agent/remote/RemoteAgentProtocol.ts',
        'bridge\\utils\\jwtUtils.ts',
        'bridge/utils/jwtUtils.ts',
        'chronos\\engine\\ExecutionEngine.ts',
        'chronos/engine/ExecutionEngine.ts',
        'ai\\router\\SmartRouter.ts',
        'ai/router/SmartRouter.ts',
        'oauth\\services\\TokenManager.ts',
        'oauth/services/TokenManager.ts',
        'chronos\\EnhancedCronTask.ts',
        'chronos/EnhancedCronTask.ts',
        'chronos\\CronScheduler.ts',
        'chronos/CronScheduler.ts',
        'main.ts',
        'main.ts',
        'ai\\router\\RetryPolicy.ts',
        'ai/router/RetryPolicy.ts',
        'tasks\\LongRunningTaskOrchestrator.ts',
        'tasks/LongRunningTaskOrchestrator.ts',
        // 2026-08-29 R01-003 治理：领域语义重试/变量名误报
        //   - MaxOutputRetryHandler：max_output 截断扩容重试（finishReason=length 加倍 maxTokens，上限 64000），
        //     领域特定状态机，withRetry 线性重试无法表达"加倍扩容"语义（与 channel-handlers 同类）
        //   - aiService：retryResolved/retryProviderId 是"重新解析 provider 结果"变量，非重试循环（误报）
        'ai\\MaxOutputRetryHandler.ts',
        'ai/MaxOutputRetryHandler.ts',
        'ai\\services\\aiService.ts',
        'ai/services/aiService.ts',
        // 2026-11-23 R01-003 治理：字段名/函数名含 retry 的**误报**（无任何重试循环）
        //   - ToolExecutionService：`_resolveNonIdempotentRetryReason()` 是"非幂等重试需审批"的
        //     判定器；实际重试由 ErrorHandler/withToolTimeout 承担，`retryBudget.maxRetries` 只是入参
        //   - sopPlanSource：`step.retryCount` 是**读取已落盘数据字段**（LLM 可读的计划步骤快照）
        //   - executeRoundGuards：`hasRetry` 是"存在待决策步骤"的领域变量名 + `Pick<… 'retryCount'>` 类型投影
        //   - toolEffects：`shouldBlindRetryTool()` / `ToolRetryBudget` 是**重试策略输入**（纯函数），
        //     没有任何循环；重试本体同样在 ErrorHandler
        'chat\\services\\ToolExecutionService.ts',
        'chat/services/ToolExecutionService.ts',
        'tasks\\evolution\\sopPlanSource.ts',
        'tasks/evolution/sopPlanSource.ts',
        'tasks\\lro\\executeRoundGuards.ts',
        'tasks/lro/executeRoundGuards.ts',
        'tool-base\\toolEffects.ts',
        'tool-base/toolEffects.ts',
        // 2026-11-23 R01-003 治理：领域内建重试（锁内 SQLITE_BUSY）
        //   QueryLogStore 在**互斥锁内**对单条 INSERT 做有限重试（3 次、50/100ms 线性退避），
        //   判据是大小写不敏感的 `/SQLITE_BUSY|database is locked/i`；而 `withRetry` 的
        //   `isRetryableError()` 是**大小写敏感**的子串匹配 ⇒ 硬套会改变"是否重试"的判定（保守换绿不可取）。
        //   退避与次数也与 withRetry 的指数+抖动语义不同（此处刻意保持线性，避免锁竞争期拉长）。
        'query\\QueryLogStore.ts',
        'query/QueryLogStore.ts',
        // 2026-12-27 R01-003 治理：纯截断重试判定（无重试循环/无执行动作）
        //   `planRetryStep` 只依据 stopReason/正文/重试预算计算下一步动作与消息，真正的重试由调用方
        //   循环驱动，不涉及单请求线性重试；函数名含 Retry + maxRetries 字段导致误报。
        'chat\\orchestrator\\streamMessageRetryDecision.ts',
        'chat/orchestrator/streamMessageRetryDecision.ts',
        // 2026-12-30 R01-003 治理：预取队列的延迟重排（可取消 timer + 优先级队列 + epoch
        // 防复活），不是单请求线性重试；套 withRetry 会失去取消/优先级语义。
        'memory\\services\\MemoryPrefetchQueue.ts',
        'memory/services/MemoryPrefetchQueue.ts',
      ];
      if (skipExceptions.some((e) => file.includes(e))) continue;

      const content = readFileSync(file, 'utf-8');

      // 检测手写重试模式
      const hasRetryFunction =
        /(function|const|async)\s+\w*[Rr]etry\w*\s*[=(<]/.test(content);
      const hasRetryLoop =
        /for\s*\(\s*(let|const|var)\s+\w+\s*=\s*0\s*;\s*\w+\s*<\s*\w*[Rr]etry/.test(
          content
        );
      const hasRetryLoopBroad =
        /for\s*\([^)]*maxRetries|while\s*\([^)]*maxRetries/.test(content);
      const hasRetryCount =
        /\bretryCount\b|\bmaxRetries\b|\bMAX_RETRIES\b/.test(content);

      // 只有同时存在重试变量名 且 有实际循环/函数时才标记（避免配置字段误报）
      const hasActualRetryConstruct =
        hasRetryFunction || hasRetryLoop || hasRetryLoopBroad;
      if (hasActualRetryConstruct && hasRetryCount) {
        // 检查是否已经有 import withRetry
        if (content.includes("from '") && content.includes('withRetry'))
          continue;

        // 跳过已知的仅类型定义/配置文件的误报
        if (this.isR01_003FalsePositive(file, content)) continue;

        this.violations.push({
          ruleId: 'R01-003',
          severity: 'warning',
          file: relative(process.cwd(), file),
          message: '可能包含自建重试逻辑',
          suggestion:
            '请使用 utils/withRetry.ts 的 withRetry()（标准重试实现）',
        });
      }
    }
  }

  /** R01-003 误报排除：仅包含 maxRetries 字段声明的类型定义/配置文件 */
  private isR01_003FalsePositive(file: string, content: string): boolean {
    // 跳过仅定义 retry 配置的 types 文件（interface/type 中的 maxRetries 字段不是自建重试逻辑）
    const retryTermPattern = /\bretryCount\b|\bmaxRetries\b|\bMAX_RETRIES\b/;
    if (!retryTermPattern.test(content)) return false;

    // 如果还定义了 retry 函数，不是误报
    if (/(function|const|async)\s+\w*[Rr]etry\w*\s*[=(<]/.test(content))
      return false;

    // 如果存在 for/while 循环中用到 retryCount/maxRetries，是真违规
    if (/for\s*\([^)]*retryCount|while\s*\([^)]*maxRetries/.test(content))
      return false;

    // 检查是否所有 retry 术语都仅出现在类型/接口/配置声明中
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (retryTermPattern.test(lines[i])) {
        const line = lines[i].trim();
        // 类型定义字段: "maxRetries?: number"
        if (
          /^(readonly\s+|private\s+|protected\s+|public\s+)?(static\s+)?maxRetries(\?)?\s*:\s*/.test(
            line
          )
        )
          continue;
        if (
          /^(readonly\s+|private\s+|protected\s+|public\s+)?(static\s+)?retryCount(\?)?\s*:\s*/.test(
            line
          )
        )
          continue;
        if (/^MAX_RETRIES\s*[=:]/.test(line)) continue;
        // 配置字面量: "maxRetries: 3," (在对象字面量或构造函数赋值中)
        if (/^\s*maxRetries\s*[:=]/.test(line) && /[:=]\s*\d/.test(line))
          continue;
        // this.maxRetries = config.maxRetries (字段赋值)
        if (/^\s*(this\.)?maxRetries\s*=/.test(line)) continue;
        // 不是类型/配置声明，是真违规
        return false;
      }
    }
    return true;
  }

  /** R01-004: 检查自建缓存 */
  async checkSelfBuiltCache(): Promise<void> {
    for (const file of this.allFiles) {
      // 跳过已知的缓存实现
      if (file.includes('cache\\') || file.includes('cache/')) continue;

      // R01-004 治理（2026-08-29）：领域映射缓存/基础设施 SPI，非通用缓存语义
      //   - ai/credentials/CredentialStore：凭证文件的内存映射（read-through + 落盘 persist），无 TTL 语义
      //   - core/spi/CacheService：core 层 TTL 缓存 SPI（基础设施，不可依赖 infra 层 cache/CacheSystem）
      //   - tools/TTSTool：人设配置映射缓存（配置变更主动失效，无需 TTL）
      if (
        file.includes('ai\\credentials\\CredentialStore.ts') ||
        file.includes('ai/credentials/CredentialStore.ts')
      )
        continue;
      if (
        file.includes('core\\spi\\CacheService.ts') ||
        file.includes('core/spi/CacheService.ts')
      )
        continue;
      if (
        file.includes('tools\\TTSTool\\TTSTool.ts') ||
        file.includes('tools/TTSTool/TTSTool.ts') ||
        // A 档（2026-11-22）：TTSTool 下沉 `@openliri/tool-media` 后同口径豁免
        file.includes('tool-media\\src\\tool-media\\TTSTool.ts') ||
        file.includes('tool-media/src/tool-media/TTSTool.ts')
      )
        continue;

      const content = readFileSync(file, 'utf-8');

      // 检测 private cache = new Map 模式
      const cachePattern =
        /(private|protected|public)\s+(\w*[Cc]ache\w*)\s*[=:]\s*new\s+Map\b/g;
      const matches = content.matchAll(cachePattern);
      for (const match of matches) {
        const varName = match[2];
        // 跳过非业务缓存的合理场景
        if (content.includes('CacheSystem') || content.includes('ICache'))
          continue;

        // 跳过已知合法的渲染 memoization 和状态追踪
        if (
          file.includes('ink\\ink\\screen.ts') ||
          file.includes('ink/ink/screen.ts')
        )
          continue;
        if (file.includes('MCPConnectionManager.ts')) continue;

        this.violations.push({
          ruleId: 'R01-004',
          severity: 'warning',
          file: relative(process.cwd(), file),
          message: `检测到自建缓存 \`${varName}\`（new Map 模式）`,
          suggestion: '请改用 cache/CacheSystem.ts',
        });
      }
    }
  }

  // ============ R02 数据模型统一 ============

  /** R02-002: 检查同名导出冲突（interface / type / class / function / const） */
  async checkDuplicateTypeNames(): Promise<void> {
    const typeMap = new Map<
      string,
      Array<{ file: string; name: string; kind: string }>
    >();

    // 已知合法的同名类型（通道模板文件、模块入口、子模块 index 等）
    const knownSafePatterns = [
      /channels[/\\][^/\\]+[/\\](config-schema|accounts|doctor|monitor|probe|runtime|channel\.runtime)\.ts$/,
      /[/\\]index\.ts$/,
      // 2026-08-29 治理：.d.ts 的 declare module 块是模块类型声明，非真实导出
      /\.d\.ts$/,
    ];

    // 常见非冲突名称（各模块自身的局部配置类型）
    const commonNames = new Set([
      'Props',
      'State',
      'Config',
      'Options',
      'Params',
      'Result',
      'Context',
      'Handler',
      'Listener',
      'Callback',
      'Input',
      'Output',
      'Args',
      'Entry',
      'Data',
      'Info',
      'Stats',
      'Summary',
      'Payload',
      'Response',
      'Request',
      'Status',
      'Mode',
      'Role',
      'Event',
      'Meta',
      'Metadata',
      'Header',
      'Item',
      'Row',
      'Record',
      // Tool UI 渲染函数 — 各 Tool 模块约定的同名导出，非冲突
      'renderToolUseMessage',
      'renderToolResultMessage',
      'getToolUseSummary',
      'renderToolUseErrorMessage',
      'renderToolUseProgressMessage',
      // 领域特定类型 — 同名但不同结构，各模块独立定义，无法统一
      'Message',
      'ToolResult',
      'ToolCall',
      'RetryConfig',
      'PerformanceMetrics',
      'TokenUsage',
      'Task',
      'CompletionItem',
      'PluginManifest',
      'SearchResult',
      'CleanupResult',
      'PluginLoader',
      'AgentDefinition',
      'PermissionContext',
      'Tool',
      'SessionMetadata',
      'SessionInfo',
      'SecurityConfig',
      'HistoryEntry',
      'AuditEvent',
      'SessionContext',
      'ToolPermissionContext',
      'AgentProgress',
      'PermissionRule',
      'TeamMember',
      'ProviderConfig',
      'ToolContext',
      'ToolDefinition',
      'CacheEntry',
      'CacheStats',
      'ChatResponse',
      'RetryResult',
      'TrendAnalysis',
      'SDKMessage',
      'DeliveryResult',
      'WebhookConfig',
      'EventListener',
      'PermissionMode',
      'ToolInfo',
      'TaskStatus',
      'HealthStatus',
      'ShellType',
      'PluginMetadata',
      'Plugin',
      'PluginValidationResult',
      'SessionState',
      'Theme',
      'MemoryManager',
      'SandboxConfig',
      'MigrationResult',
      'SandboxManager',
      'AppState',
      'CompressionResult',
      'EventHandler',
      'AgentConfig',
      'ConversationMessage',
      'HealthCheckConfig',
      'StreamEvent',
      'SkillContext',
      'ChatMessage',
      'StorageConfig',
      'PerformanceEvent',
      'CostSummary',
      'PluginSource',
      'StartupReport',
      'RetryState',
      'HeartbeatManager',
      'SessionStats',
      'SessionManager',
      'SessionConfig',
      'NotificationType',
      'CacheItem',
      'ChannelConfig',
      'ChannelCapabilities',
      'ChannelStatus',
      'IChannelPlugin',
      'SessionCheckpointService',
      'StreamChunk',
      'ToolExecutionResult',
      'ContentBlock',
      'SessionStorage',
      'ScheduledTask',
      'UpdateInfo',
      'ValidationRule',
      'HealthCheck',
      // 通用工具函数 — 各模块独立实现，非冲突
      'recursivelySanitizeUnicode',
      'jsonStringify',
      'normalizeMessage',
      'createToolUseSummaryMessage',
      'throttle',
      'debounce',
      'memoize',
      'DEFAULT_RETRY_CONFIG',
      // G1 分析确认无法统一的类型 — 同名但不同结构，各模块独立定义
      'AuthConfig',
      'SessionMessage',
      // ValidationResult — 已统一到 common/types.ts，其余模块结构各异无法统一
      'ValidationResult',
      // G1 session 模块双轨制 — TranscriptEntry/TranscriptConfig 定义在活跃和孤儿文件中
      'TranscriptEntry',
      'TranscriptConfig',
      // G1 TaskState — 三种不同概念：状态枚举(types/task.ts)、任务对象(tasks/types.ts)、系统状态(system/state/types.ts)
      'TaskState',
      // G1 SessionId — branded type 模式，acp/types.ts 是规范定义，另外两个是纯 string 别名
      // R02-003 独立规则仍会追踪此违规
      'SessionId',
      // G2 通用工具函数 — 各模块独立实现，非冲突
      'sleep',
      // G2 config 模块 — 不同层级的 ConfigSource 结构各异
      'ConfigSource',
      // G2 领域特定类型 — 同名但不同模块中结构各异，无法实质统一
      'ConfigValidationRule',
      'SettingSource',
      'ContextEngine',
      'CompactResult',
      'ArchiveResult',
      'DiskInfo',
      'ResourceUsage',
      'ChannelPlugin',
      'PluginConfig',
      'RenderOptions',
      'ThemeManager',
      'AlertRule',
      'PerformanceAnalysis',
      'ToolExecutionContext',
      'LSPClient',
      'ImageFormat',
      'PerformanceReport',
      'PerformanceAnalyzer',
      'MemorySnapshot',
      'PermissionDecision',
      'createAllowDecision',
      'PermissionUpdate',
      'PluginContext',
      'OAuthTokens',
      // G2 遗漏 + G3 领域特定类型 — 同名但不同模块中结构各异
      'CompactConfig',
      'TokenBudgetConfig',
      'SecurityCheckResult',
      'AgentMemoryScope',
      'AgentColorName',
      'AuditQuery',
      'SkillDefinition',
      'PluginSkillManifest',
      'PluginSkillParameter',
      'PluginHookManifest',
      'PlanStep',
      'ConfigValidationError',
      'RiskLevel',
      'SimpleCommand',
      'PermissionBehavior',
      'ToolSchema',
      // R02-002 阈值治理（2026-08-29）：UI 组件名——多套 UI 库并存
      //（components/ui、ink/ink/components、ui/design-system、ui/types、ui/UIComponents），
      // 组件名/Props 同名是既定架构事实（各套独立实现），非可统一类型
      'ProgressBar',
      'TreeNode',
      'DialogProps',
      'Dialog',
      'Divider',
      'Select',
      'SelectOption',
      'SelectProps',
      'InputProps',
      'Progress',
      'TextProps',
      'Notification',
      // R02-002 阈值治理（2026-08-29）：纯领域变体——同名但各模块结构/语义独立，
      // 无统一收益（子代理 18 组核查确认）
      'MemoryItem',
      'BatchResult',
      'PipelineContext',
      'RestoreResult',
      'SyncResult',
      // 'WRITE_TOOLS'（2026-09-26 移除本豁免）：原为**三处同名不同值**（`promptSuggestion` /
      // `tools/orchestration` / `query/tool-constants`）而豁免；裁定①改为「共享取值 + 各自命名」
      // 后仅剩 `query/tool-constants` 一处导出，同名冲突已不存在 ⇒ 豁免项删除。
      'VoiceState',
      'TaskQueue',
      'LanguagePack',
      // R02-002 阈值治理（2026-08-29）：PdcaPhase 纯领域变体——ai(modelRouter) 4 值
      // 模型路由阶段、tasks(LongRunningTaskOrchestrator) 7 值任务编排阶段、
      // workspace(ProjectItemStore) 数据字段阶段，值域/语义各自独立，无统一收益
      'PdcaPhase',
      // R02-002 治理（2026-08-30）：同名不同结构的领域变体（逐一核验，无法实质统一）
      //   - CompactionResult：压缩统计（tier/afterTokens/savingPercent）vs 压缩产物
      //     （boundaryMarker/summaryMessages/attachments）结构各异
      //   - MemoryType：记忆来源 4 值（user/feedback/project/reference）vs 抽取记忆
      //     5 值（user_fact/user_preference/code_pattern/decision）值域独立
      //   - TokenBudgetState：核心 TokenBudgetController 声明统一（Phase 2.9），
      //     query 旧版结构一致待迁移、services 层 @deprecated 简化版，收敛中
      //   - PathCheckResult：query {allowed,reason} / sandbox {allowed,pathType,matchedPattern}
      //     / media {valid,path,error} 结构各异
      //   - ToolCategory：toolCategories 字符串联合类型 vs ToolCatalog const 常量表
      //     + typeof 派生类型，用途不同
      'CompactionResult',
      'MemoryType',
      'TokenBudgetState',
      'PathCheckResult',
      'ToolCategory',
    ]);

    for (const file of this.allFiles) {
      // 跳过通道模板（同名类型是合法的接口实现）
      if (knownSafePatterns.some((p) => p.test(file))) continue;

      const content = readFileSync(file, 'utf-8');

      // 提取 export interface / type / class / function / const
      const patterns = [
        { regex: /export\s+interface\s+(\w+)/g, kind: 'interface' },
        { regex: /export\s+type\s+(\w+)\s*=/g, kind: 'type' },
        {
          regex: /export\s+(abstract\s+)?class\s+(\w+)/g,
          kind: 'class',
          nameGroup: 2,
        },
        { regex: /export\s+function\s+(\w+)/g, kind: 'function' },
        { regex: /export\s+const\s+(\w+)\s*[=:]/g, kind: 'const' },
      ];

      for (const { regex, kind, nameGroup } of patterns) {
        const matches = [...content.matchAll(regex)];
        for (const match of matches) {
          const name = match[nameGroup ?? 1];
          if (commonNames.has(name)) continue;

          if (!typeMap.has(name)) typeMap.set(name, []);
          typeMap.get(name)!.push({ file, name, kind });
        }
      }
    }

    // 报告同名导出
    for (const [name, locations] of typeMap) {
      // 2026-08-29 治理：阈值 ≥3 个模块子树——583 条中 553 条（95%）仅在 2 个模块定义，
      // 属领域局部变体/巧合（各模块自身领域类型），仅 ≥3 个模块重复才值得关注统一
      if (locations.length < 3) continue;

      // 排除所有都在同一目录下或同一模块子树中的情况
      const dirs = new Set(
        locations.map((l) => {
          const rel = relative(this.srcPath, l.file);
          // 取前两级目录作为模块标识（如 "config/" vs "core/extensibility"）
          const parts = rel.split(/[/\\]/);
          return parts.slice(0, 2).join('/');
        })
      );
      if (dirs.size < 2) continue;

      const kinds = [...new Set(locations.map((l) => l.kind))].join('/');
      const fileList = locations
        .map((l) => `${relative(this.srcPath, l.file)} (${l.kind})`)
        .join(', ');

      this.violations.push({
        ruleId: 'R02-002',
        severity: 'warning',
        file: fileList,
        message: `导出 "${name}" (${kinds}) 在 ${locations.length} 个不同模块中定义`,
        suggestion:
          '请检查这些定义是否应统一为核心数据契约（如 core/data-models.ts）或归并到单一模块',
      });
    }
  }

  /** R03-001: 检查自建基础设施 */
  async checkSelfBuiltInfrastructure(): Promise<void> {
    const infraKeywords = [
      { pattern: /class\s+(\w*EventBus\w*)/, desc: '自建 EventBus' },
      { pattern: /class\s+(\w*Cache\w*)\s*\{/, desc: '自建 Cache' },
      { pattern: /class\s+(\w*Retry\w*)/, desc: '自建 Retry' },
      {
        pattern: /class\s+(\w*Config\w*Manager\w*)/,
        desc: '自建 ConfigManager',
      },
      {
        pattern: /class\s+(\w*Health\w*Checker\w*)/,
        desc: '自建 HealthChecker',
      },
    ];

    // 已知例外的文件路径片段（已通过架构 review 或已在其他治理规则中标记）
    const knownExceptions = [
      // R01-001 EventBus 治理例外
      'agent\\events\\index.ts',
      'voice\\VoiceEventBus.ts',
      'session\\lifecycle\\SessionLifecycleEventBus.ts',
      // R01-003 重试治理例外
      'streaming\\IncrementalRetry.ts',
      'bridge\\error\\BridgeErrorHandler.ts',
      'query\\withRetry.ts',
      // R01-004 缓存治理例外
      'tokenBudget\\ModelContextCache.ts',
      'core\\utils\\Performance.ts',
      'performance\\CacheAndLazyLoading.ts',
      'context\\ContextCacheService.ts',
      // 标准实现（utils/ 工具类）
      'utils\\cache.ts',
      'utils\\withRetry.ts',
      'utils\\fileStateCache.ts',
      // core/ 层标准基础设施
      'core\\health\\DependencyHealthChecker.ts',
      // P1（2026-10-28）：同一实现随内核去 I/O 迁至 `runtimeHost/health/`（infra · runtime-host）
      'runtimeHost\\health\\DependencyHealthChecker.ts',
      // 标准健康检查基础设施
      'diagnostics\\SystemHealthChecker.ts',
      'monitoring\\health\\HealthChecker.ts',
      // 非基础设施的误报（私有内联类）
      'channels\\line\\LineChannel.ts',
      // 2026-08-29 R03-001 治理：领域特定配置/缓存/健康检查类（20 个 A 类）
      // 类名含 Cache/ConfigManager/HealthChecker 关键词，但语义是管理本领域配置/缓存
      // （schema 校验、版本回滚、音频指纹、prompt 归一化、breakpoint 决策等），非全局基础设施重复
      'acp\\control-plane\\runtime-cache.ts',
      'ai\\prompts\\PromptCacheManager.ts',
      'cost\\DailyCostCache.ts',
      'governance\\managers\\GovernanceConfigManager.ts',
      'hooks\\managers\\HookConfigManager.ts',
      'oauth\\services\\OAuthDiscovery.ts',
      'performance\\PerformanceConfig.ts',
      'plugins\\management\\PluginConfigManager.ts',
      'query\\config.ts',
      'security\\redact\\RedactConfig.ts',
      'services\\mcp\\config.ts',
      'services/mcp/config.ts',
      'services\\mcp\\EnhancedMCPConfigManager.ts',
      'services/mcp/EnhancedMCPConfigManager.ts',
      // 2026-12-27 R03-001 治理：mcp 包迁移后旧路径失效，补齐新路径（领域 MCP 配置管理，非全局 ConfigManager）
      'mcp\\src\\mcp\\config.ts',
      'mcp/src/mcp/config.ts',
      'mcp\\src\\mcp\\EnhancedMCPConfigManager.ts',
      'mcp/src/mcp/EnhancedMCPConfigManager.ts',
      // 2026-12-27 R03-001 治理：领域内状态容器（类名含 Cache，非全局基础设施缓存）
      //   - ReadReuseCache：单次 run 内按 callId + mtime/size 指纹复用读取结果，每 run 复位
      //   - SessionProjectionCache：会话事件投影快照容器（load/append/invalidate，可丢弃重建）
      'chat\\readReuseCache.ts',
      'chat/readReuseCache.ts',
      'session\\kernel\\SessionProjectionCache.ts',
      'session/kernel/SessionProjectionCache.ts',
      'services\\voice\\services\\sttRegistry.ts',
      'services\\voice\\services\\ttsProvider.ts',
      'tools\\ImageGenerateTool\\ImageGenerationCache.ts',
      // A 档（2026-11-22）：ImageGenerateTool 下沉 `@openliri/tool-media` 后同口径豁免
      'tool-media\\src\\tool-media\\ImageGenerateTool\\ImageGenerationCache.ts',
      'tools\\utils\\OptimizedToolManagerUtils.ts',
      'workspace\\LiriConfigManager.ts',
      // 2026-08-29 R03-001 治理（B 类）：已 @deprecated 的 ConfigManager 变体，待移除
      //（lint 报告准确，但文件头已声明"请使用 @modules/config/ConfigManager 替代"，按计划清理）
      'cli\\config.ts',
    ];

    for (const file of this.allFiles) {
      // 跳过标准实现目录
      if (file.includes('core\\events\\') || file.includes('core/events/'))
        continue;
      if (file.includes('cache\\') || file.includes('cache/')) continue;
      if (
        file.includes('ai\\clients\\retry') ||
        file.includes('ai/clients/retry')
      )
        continue;
      if (file.includes('config\\') || file.includes('config/')) continue;

      // 跳过已知例外文件
      if (knownExceptions.some((e) => file.includes(e))) continue;

      const content = readFileSync(file, 'utf-8');

      for (const kw of infraKeywords) {
        if (kw.pattern.test(content)) {
          this.violations.push({
            ruleId: 'R03-001',
            severity: 'warning',
            file: relative(process.cwd(), file),
            message: `可能包含${kw.desc}`,
            suggestion: '如确为基础设施，请确保已获架构 review 批准',
          });
          break; // 每个文件只报告一次
        }
      }
    }
  }

  // ============ R04 文件组织 ============

  /** R04-001: 检查文件行数 */
  async checkFileSize(): Promise<void> {
    for (const file of this.allFiles) {
      const content = readFileSync(file, 'utf-8');
      const lines = content.split('\n').length;

      if (lines > MAX_FILE_LINES) {
        const relPath = relative(process.cwd(), file);
        // R04-001 豁免：判定路径必须相对**仓库根**（AR-2），`relPath` 仅用于展示。
        // 修因（2026-11-24）：此前用 cwd 相对路径判定 ⇒ 从 `app/` 运行时得到
        // `../packages/service/...`，已登记例外（如 FSZ-006 `InboxManager.ts`）查不中，
        // 同一文件在仓库根运行却通过（口径随 cwd 漂移）。
        if (this.isFileSizeExempt(relative(this.projectDir, file))) continue;
        this.violations.push({
          ruleId: 'R04-001',
          severity: 'error',
          file: relPath,
          message: `文件 ${lines} 行，超过 ${MAX_FILE_LINES} 行限制`,
          suggestion: '必须拆分为子目录下的多个文件，或在例外表中登记',
        });
      }
    }
  }

  /** R05-004: 检查 src/ 目录下的 .js 文件 */
  async checkJsFilesInSrc(): Promise<void> {
    const jsFiles: string[] = [];
    try {
      const queue = [this.srcPath];
      while (queue.length > 0) {
        const dir = queue.pop()!;
        try {
          const items = readdirSyncFull(dir);
          for (const item of items) {
            const fullPath = join(dir, item.name);
            if (item.isDirectory()) {
              if (item.name === 'node_modules' || item.name === '.git')
                continue;
              queue.push(fullPath);
            } else if (
              item.name.endsWith('.js') &&
              !item.name.endsWith('.test.js')
            ) {
              jsFiles.push(fullPath);
            }
          }
        } catch {
          // 跳过无法读取的目录
        }
      }
    } catch {
      return;
    }

    if (jsFiles.length === 0) return;

    this.violations.push({
      ruleId: 'R05-004',
      severity: 'error',
      file: jsFiles[0],
      message: `src/ 目录下存在 ${jsFiles.length} 个 .js 文件，应改为 .ts`,
      suggestion: `将 .js 文件迁移为 .ts 文件\n  受影响文件:\n${jsFiles.map((f) => `    - ${relative(process.cwd(), f)}`).join('\n')}`,
    });
  }

  /** 例外过期检查（G2 门禁） */
  async checkExceptionExpiry(): Promise<void> {
    const now = new Date();
    const warningDays = 7;
    type ExpiryEntry = { id?: string; expiresAt?: string };
    const allExceptions: ExpiryEntry[] = [
      ...this.exceptionData.bulk,
      ...this.exceptionData.perModule,
    ];
    try {
      const data = JSON.parse(
        readFileSync(resolve(__dirname, 'layer-exceptions.json'), 'utf-8')
      ) as {
        fileSizeExceptions?: ExpiryEntry[];
        barrelExceptions?: ExpiryEntry[];
        tinyFileExceptions?: ExpiryEntry[];
      };
      allExceptions.push(
        ...(data.fileSizeExceptions ?? []),
        ...(data.barrelExceptions ?? []),
        ...(data.tinyFileExceptions ?? [])
      );
    } catch {
      // 读取失败沿用已加载的 bulk/perModule；异常细节由 loadLayerExceptions 暴露
    }

    for (const ex of allExceptions) {
      if (!ex.expiresAt) continue;
      const expiresDate = new Date(ex.expiresAt);
      const label = ex.id ?? '未命名例外';

      if (expiresDate < now) {
        this.violations.push({
          ruleId: 'EXC-EXPIRED',
          severity: 'error',
          file: 'scripts/layer-exceptions.json',
          message: `例外 ${label} 已过期（${ex.expiresAt}），请及时修复或申请续期`,
          suggestion: `修复对应违规代码后从 layer-exceptions.json 移除，或联系 Arch Lead 续期`,
        });
      } else {
        const daysLeft = Math.ceil(
          (expiresDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)
        );
        if (daysLeft <= warningDays) {
          this.violations.push({
            ruleId: 'EXC-EXPIRING',
            severity: 'warning',
            file: 'scripts/layer-exceptions.json',
            message: `例外 ${label} 将在 ${daysLeft} 天后过期（${ex.expiresAt}），请安排修复`,
            suggestion: `修复对应违规代码后从 layer-exceptions.json 移除，或联系 Arch Lead 续期`,
          });
        }
      }
    }
  }

  /** 例外数量上限检查（G2 门禁，上限 30 条） */
  async checkExceptionCount(): Promise<void> {
    const MAX_EXCEPTIONS = 30;
    const total =
      this.exceptionData.bulk.length + this.exceptionData.perModule.length;

    if (total > MAX_EXCEPTIONS) {
      this.violations.push({
        ruleId: 'EXC-COUNT-LIMIT',
        severity: 'error',
        file: 'scripts/layer-exceptions.json',
        message: `例外总数 ${total} 超过上限 ${MAX_EXCEPTIONS}`,
        suggestion: '减少例外数量，修复对应违规代码',
      });
    }
  }

  /**
   * R05-003: Console 调用基线（**单一实现 + 单一真源**：`scripts/lib/consoleCalls.ts`）。
   *
   * **双源收敛（2026-10-14）**：本检查原自带计数与阈值读取 —— 计数 `log|warn|error|debug`（4 名）
   * **按出现次数**、阈值 `count 2045 + 10%`（上限 2250），且用 `resolve(process.cwd(), 'scripts', …)`
   * 定位基线 ⇒ 从 `app/` 运行时落到不存在的 `app/scripts/…`，**静默回退硬编码 2045**（`AR-2` 同型）。
   * 与此同时 CI 内联 `grep` 用 6 名 / 按行 / 写死 2034 ⇒ 两套实现、两个阈值。
   * 现：计数实现统一到 `lib/consoleCalls.ts`（6 名 · **按行**）、阈值统一到
   * `scripts/console-baseline.json`（`count 2034` / `threshold 0` ⇒ 上限 2034，与 CI 既有严格度**逐字一致**）。
   *
   * **fail-closed**：基线缺失/非法 ⇒ 报 **error** 并 return（**不得**静默回退硬编码默认值 —— 那会重新引入第二真源；对照 `AR-3`）。
   */
  async checkConsoleBaseline(): Promise<void> {
    let baseline: ConsoleBaseline;
    try {
      baseline = loadConsoleBaseline(this.projectDir);
    } catch (err) {
      this.violations.push({
        ruleId: 'R05-003',
        severity: 'error',
        file: CONSOLE_BASELINE_REL,
        message: `Console 基线不可用（fail-closed）：${String(err)}`,
        suggestion:
          '恢复 scripts/console-baseline.json（R05-003 的单一事实源）。基线缺失时**不得**静默放行（对照 AR-3）。',
      });
      return;
    }

    const files = collectConsoleScanFiles(this.srcPath).map((abs) => ({
      rel: relative(this.projectDir, abs),
      content: readFileSync(abs, 'utf-8'),
    }));
    const { total, perFile } = countConsoleCalls(files);
    const limit = consoleLimit(baseline);

    if (total > limit) {
      this.violations.push({
        ruleId: 'R05-003',
        severity: 'warning',
        file: 'src/ (全局)',
        message: `console 调用行数 ${total} 超过基线上限 ${limit}（基线: ${baseline.count}，容差: ${Math.round(baseline.threshold * 100)}%）`,
        suggestion:
          '请把新日志迁移到 Logger；确需裸 console 时应说明，而非直接抬高基线',
      });
    }

    // 输出统计信息
    console.log(
      `\n[Console 基线 R05-003] 当前 ${total} 行（基线: ${baseline.count}，上限: ${limit}）`
    );
    if (perFile.length > 0) {
      // 按调用数降序，输出 top 5
      perFile.sort((a, b) => b.count - a.count);
      console.log(`  调用最多的文件:`);
      for (const fc of perFile.slice(0, 5)) {
        console.log(`    ${fc.file}: ${fc.count} 行`);
      }
    }
  }

  /** R05-005: Barrel 文件检查 — 检测仅做 re-export 的 index.ts */
  async checkBarrelFiles(): Promise<void> {
    let barrelCount = 0;
    const barrelFiles: string[] = [];

    // 公认的模块入口目录前缀（这些目录下的 barrel 文件属于模块公共 API 边界，允许保留）
    const allowedModuleDirs = [
      'src\\agent\\',
      'src\\ai\\',
      'src\\bridge\\',
      'src\\channels\\',
      'src\\cli\\',
      'src\\commands\\',
      'src\\common\\',
      'src\\components\\',
      'src\\config\\',
      'src\\constants\\',
      'src\\context\\',
      'src\\core\\',
      'src\\diagnostics\\',
      // P1（2026-10-28）：内核去 I/O 的落点（infra · zone: runtime-host），模块公共 API 边界
      'src\\runtimeHost\\',
      // P1（2026-10-28）：外部技术适配层（infra · zone: storage），模块公共 API 边界
      'src\\external\\',
      // P1（2026-10-28）：环境解析层（infra · zone: environment），模块公共 API 边界
      'src\\environment\\',
      // P2（2026-10-28）：任务模式语义（app/query 内聚子目录，P2 从内核迁入）
      'src\\query\\patterns\\',
      // P2（2026-10-28）：身份化存储策略（infra/security 内聚子目录，P2 从内核迁入）
      'src\\security\\identity\\',
      'src\\error\\',
      'src\\hooks\\',
      'src\\infrastructure\\',
      'src\\ink\\',
      'src\\knowledge\\',
      'src\\media\\',
      'src\\memory\\',
      'src\\monitoring\\',
      'src\\oauth\\',
      'src\\plugin-sdk\\',
      'src\\plugins\\',
      'src\\promptSuggestion\\',
      'src\\sandbox\\',
      'src\\services\\',
      'src\\session\\',
      'src\\skills\\',
      'src\\state\\',
      'src\\tasks\\',
      'src\\testing\\',
      'src\\tools\\',
      'src\\tokenBudget\\',
      'src\\trace-recording\\',
      'src\\ui\\',
      'src\\utils\\',
      // 2026-08-29 治理：modules/workspaces 是模块入口（calendar/workspace 模块公共 API 边界）
      'src\\modules\\',
      'src\\workspaces\\',
      // 2026-10-08：vfs 为新增顶层模块（AI-VFS 只读试点）⇒ 其 index.ts 是模块公共 API 边界
      'src\\vfs\\',
      // 2026-11-23（P4 工具包拆分后的补录）：`packages/tool-*` 的**包根 barrel** 是包公共 API
      // 边界（各包 `package.json#exports` 的 "." 就指向 `<pkg>/index.ts`，与 `src\\vfs\\` 同口径）。
      // 此前它们被 R05-005 误报为"不必要的 barrel"——因为白名单只登记了 app 侧模块目录。
      'src\\tool-base\\',
      'src\\tool-browser\\',
      'src\\tool-desktop\\',
      'src\\tool-office\\',
      'src\\tool-runtime\\',
      // 包内**子域** barrel（同域 2–4 个实现文件 + 一个子域入口，供包根与消费方按子域导入）：
      // 只放行这三个既有子域目录，不放宽到整个包（更深层目录仍受 R05-005 约束）。
      'src\\tool-agent\\memory\\',
      'src\\tool-code\\notebook\\',
      'src\\tool-code\\repl\\',
      // 2026-12-27 R05-005 治理：包根 / 子域公共 API barrel（不在整个包目录范围放宽）
      'src\\office\\index.ts',
      'src/office/index.ts',
      'src\\notebook\\index.ts',
      'src/notebook/index.ts',
      'src\\office-calendar\\index.ts',
      'src/office-calendar/index.ts',
      'src\\office-doc\\index.ts',
      'src/office-doc/index.ts',
      'src\\office-mail\\index.ts',
      'src/office-mail/index.ts',
      // 各物理包包根入口（package.json#exports "."）的公共 API barrel
      'src\\index.ts',
      'src/index.ts',
      'src\\mcp\\marketplace\\adapters\\index.ts',
      'src/mcp/marketplace/adapters/index.ts',
      'src\\tool\\orchestration\\index.ts',
      'src/tool/orchestration/index.ts',
    ];

    for (const file of this.allFiles) {
      const basename = file.split(/[/\\]/).pop() || '';
      if (basename !== 'index.ts' && basename !== 'index.tsx') continue;

      const content = readFileSync(file, 'utf-8');
      const lines = content
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0);

      // 检查是否仅有 re-export 语句（export ... from ...）+ 空行/注释
      const nonReExportLines = lines.filter((l) => {
        const trimmed = l.replace(/\/\/.*$/, '').trim(); // 去掉行内注释
        if (trimmed.length === 0) return false; // 空行
        if (
          trimmed.startsWith('//') ||
          trimmed.startsWith('/*') ||
          trimmed.startsWith('*')
        )
          return false; // 注释
        if (/^export\s+(type\s+)?\{\s*\}/.test(trimmed)) return false; // export {} 空导出
        // 判断是否为 re-export
        if (/^export\s+(type\s+)?\*?\s*\{.*\}\s*from\s/.test(trimmed))
          return false;
        if (/^export\s+\*\s+from\s/.test(trimmed)) return false;
        return true; // 非 re-export 行
      });

      if (nonReExportLines.length > 0) continue; // 不是 barrel 文件

      // 跳过公认的模块入口 barrel 文件
      // KB-LINT-RELPATH（2026-08-29）：relFile 归一化为 src 相对路径——
      // lint 在仓库根运行时 relative(cwd, file) 带 'app\\' 前缀，导致
      // allowedModuleDirs（'src\\...'）豁免失效，把合法的模块入口 barrel
      // 误报为薄桶/barrel（R07-003 的 18 个薄桶全是此类误报）。
      // 2026-11-12：归一与匹配统一走 `lib/srcRelPath` —— 原实现写死 `\`，
      // POSIX 上 `indexOf('src\\')` 恒 -1 ⇒ 豁免全失效（静默失焦，AR-3 同类）。
      const relFile = toSrcRelativePosix(relative(process.cwd(), file));
      if (matchesModuleEntryDir(relFile, allowedModuleDirs)) {
        continue;
      }

      barrelCount++;
      barrelFiles.push(relFile);
    }

    if (barrelCount > 0) {
      this.violations.push({
        ruleId: 'R05-005',
        severity: 'warning',
        file: barrelFiles[0],
        message: `存在 ${barrelCount} 个仅做 re-export 的 barrel 文件（index.ts）`,
        suggestion: `Barrel 文件不利于 tree-shaking，请考虑是否必要\n  受影响文件:\n${barrelFiles
          .slice(0, 10)
          .map((f) => `    - ${f}`)
          .join(
            '\n'
          )}${barrelFiles.length > 10 ? `\n    ... 及其他 ${barrelFiles.length - 10} 个` : ''}`,
      });
    }

    console.log(
      `\n[Barrel 文件] 发现 ${barrelCount} 个 barrel 文件（仅 re-export）`
    );
  }

  /** R05-011: Message 模型引用检查 — 检查 Message 类型的混乱引用 */
  async checkMessageModelImports(): Promise<void> {
    // 定义规范的 Message 类型来源
    const canonicalPaths = [
      'session/types/message',
      'session/types/message.ts',
      '@modules/session/types/message',
    ];

    // 已知例外的文件（域级私有 Message 类型，非规范类型冲突）
    const knownExceptions = [
      'agent/TitleGenerator.ts',
      'session/types/ToolUseBlock.ts',
      'compaction/ContextEngine.ts',
      'ui/components/Messages.tsx',
      // 2026-08-29 治理：core/types.ts 是 LLM 协议层 Message（snake_case 工具字段），领域变体
      'core/types.ts',
    ];

    // 收集所有导出 Message 类型的文件
    const messageDefs: Array<{ file: string; kind: string }> = [];

    for (const file of this.allFiles) {
      const relPath = relative(this.srcPath, file).replace(/\\/g, '/');

      // 跳过规范路径
      if (canonicalPaths.some((p) => relPath.includes(p))) continue;
      // 跳过类型中心目录自身（src/types/ 是类型定义来源，其 Message 非"自定"违规）
      if (relPath.startsWith('types/')) continue;

      // 跳过已知例外
      if (knownExceptions.some((e) => relPath.includes(e))) continue;

      const content = readFileSync(file, 'utf-8');

      // 仅检查精确名为 Message 的导出（排除 Message* 子类型如 AIMessage、ChatMessage 等）
      if (/export\s+(interface|type)\s+Message\b/.test(content)) {
        messageDefs.push({ file: relPath, kind: 'Message' });
      }
    }

    if (messageDefs.length > 0) {
      this.violations.push({
        ruleId: 'R05-011',
        severity: 'warning',
        file: messageDefs[0].file,
        message: `存在 ${messageDefs.length} 个文件自行定义了 Message 类型，未使用 session/types/message.ts 的规范定义`,
        suggestion: `请统一引用 session/types/message.ts 的 Message 类型\n  受影响文件:\n${messageDefs
          .slice(0, 10)
          .map((d) => `    - ${d.file} (${d.kind})`)
          .join(
            '\n'
          )}${messageDefs.length > 10 ? `\n    ... 及其他 ${messageDefs.length - 10} 个` : ''}`,
      });
    }

    console.log(
      `\n[Message 模型] ${messageDefs.length} 个文件自定 Message 类型（规范来源: session/types/message.ts）`
    );
  }

  /**
   * R05-013: 类型中心重复定义检测 —— 检查模块本地类型是否已在 `src/types/` 中定义。
   *
   * ── 处置口径（2026-10-01 台账 D-222，用户裁定）──
   * **冲突判据**：`src/types/**` 中的**定义**（`export interface|type|class`，见下方 Step 1）
   * 与**任一模块本地定义**同名 ⇒ 冲突。
   * ⚠️ **再导出（shim / 桶转发）不计入** —— 本函数只扫**定义**、不扫 `export … from` ⇒
   * `export * from '@modules/…'` 形式的**原址转出**是合法手法（与 D-207 `EffectScope`、
   * D-212 `TiktokenEstimator` 一致）。
   *
   * **故任何"改归 / 下沉"动作遵守三条**：
   * ① **往 `types/` 新增或迁移类型前必须核同名**：
   *    `grep -E "export (interface|type|class) (新名1|新名2|…)" app/src`
   * ② 命中同名 ⇒ **不得落 `types/`**：改落**非类型中心目录**（如 `utils/`，infra），
   *    或按 `knownExceptions` 登记并注明语义差异 —— **优先前者**（避免例外清单膨胀，与"清空例外"方向一致）。
   * ③ **值（类/函数/常量）与类型都可原址转出**（shim 不定义 ⇒ 不触发本规则）；
   *    真正受限的只有"**往类型中心塞同名定义**"这一件事。
   *
   * **反面案例（D-222 B14，已回滚）**：`context/types/Context.ts`（定义 `Context` / `SessionContext` 等
   * 5 个 interface）下沉 `types/` ⇒ 与 `docs/HelpSystem.ts#Context`、`memory/types/SessionContext.ts#SessionContext`、
   * `security/SecurityAudit.ts#SessionContext` 同名 ⇒ `[类型中心冲突] 3 处（2 名）`。
   * **该文件应落 `utils/`（非类型中心）而非 `types/`。**
   */
  async checkTypeCenterDuplicates(): Promise<void> {
    // Step 1: 收集类型中心已定义的所有公开类型名
    const typeCenterTypes = new Set<string>();
    const typeCenterDir = resolve(this.srcPath, 'types');
    const typeCenterFiles = collectTsFiles(typeCenterDir);

    for (const file of typeCenterFiles) {
      const content = readFileSync(file, 'utf-8');
      const patterns = [
        /export\s+interface\s+(\w+)/g,
        /export\s+type\s+(\w+)\s*=/g,
        /export\s+class\s+(\w+)/g,
      ];
      for (const regex of patterns) {
        const matches = [...content.matchAll(regex)];
        for (const match of matches) {
          typeCenterTypes.add(match[1]);
        }
      }
    }

    if (typeCenterTypes.size === 0) {
      console.log('\n[类型中心] src/types/ 为空，跳过 R05-013 检查');
      return;
    }

    console.log(`\n[类型中心] 已收录 ${typeCenterTypes.size} 个公开类型`);

    // 已知合法的同名类型（模块入口、子模块 index 等）
    const knownSafePatterns = [
      /channels[/\\][^/\\]+[/\\](config-schema|accounts|doctor|monitor|probe|runtime|channel\.runtime)\.ts$/,
      /[/\\]index\.ts$/,
    ];

    // 已知例外：文件路径中包含这些片段的跳过（模块内私有类型，允许与类型中心同名）
    const knownExceptions = [
      // 工具模块内部的类型定义（不同类型的 ToolResult，各有差异）
      'tools/types/ToolResult.ts',
      'tools/types/ToolTypes.ts',
      'session/types/tool.ts',
      'session/types/ToolUseBlock.ts',
      // 权限模块内部类型
      'permission/types/PermissionContext.ts',
      'permission/Permission.ts',
      'permission/PermissionChecker.ts',
      // AI 层工具接口
      'ai/interfaces/ToolExecutor.ts',
      // 运行时 API 类型
      'runtime/api/CoreAPI.ts',
      // 核心内部类型（与类型中心概念不同）
      'core/types.ts',
      // 代理内部消息类型
      'agent/TitleGenerator.ts',
      // 压缩域上下文引擎消息（2026-10-01 D-217：由 services/compact 改归独立 app 模块 compaction）
      'compaction/ContextEngine.ts',
      // UI 组件消息
      'ui/components/Messages.tsx',
      // 2026-08-29 R05-013 治理：领域变体（class 实现 vs interface 契约 / 协议类型 / 语义不同），
      // 与类型中心同名但结构/语义各异，各自为领域事实源
      //   - PluginLoader/PluginRegistry/PluginManager/ToolManager/SessionManager/Session：class 实现 vs 类型中心 interface 契约
      //   - ToolContext/ConversationMessage/PluginSource/Task/Command/PermissionContext/ToolResult/Tool/TaskState：语义不同的领域模型
      //   - ToolPermissionContext：核心字段一致但精度不同，事实源为 tools/types/PermissionContext.ts
      'agent/managers/PluginLoader.ts',
      'plugins/core/PluginLoader.ts',
      'plugins/core/PluginRegistry.ts',
      'plugins/managers/PluginManager.ts',
      'analytics/InsightsEngine.ts',
      'ai/interfaces/QueryInterfaces.ts',
      'chat/tool/SmartToolIntegrator.ts',
      'tools/types/Tool.ts',
      'tools/core/ToolManager.ts',
      'tools/ToolManager.ts',
      'tools/extensions/ExtendedToolOptions.ts',
      'tools/extensions/WorkerPool.ts',
      'tools/TaskTool/types.ts',
      'bootstrap/StartupConfig.ts',
      'plugins/categories/PluginCategories.ts',
      'bridge/managers/SessionManager.ts',
      'session/types/session.ts',
      'session/SessionManager.ts',
      'session/models/Session.ts',
      'chronos/service/TaskExpirationService.ts',
      'daemon/types.ts',
      'tasks/types.ts',
      'lsp/types.ts',
      'permission/permissions.ts',
      'permission/utils/RuleMatcher.ts',
      'system/state/types.ts',
      'tools/types/PermissionContext.ts',
      // 2026-08-29 R05-013 治理（二）：模块事实源 vs 类型中心死类型——冲突根源在类型中心
      //   - session/types/message.ts 是会话消息事实规范（@deprecated 迁 DataMessage 中），不应被报
      //   - utils/config.d.ts 是 AppConfig 配置事实源（同目录 config.ts 已于 2026-11-01 B4 删除：零引用）；utils/settings/types.ts 是 HooksSettings 事实源（类型中心版为空壳/同构副本）
      //   - plugin-sdk/types.ts|plugins/types/Plugin.ts|plugins/utils/schemas.ts：PluginManifest/CommandMetadata 插件清单，schemas 为 zod 校验事实源
      //   - session/types/UnifiedMessage.ts：会话存储消息模型
      //   待专项：清理类型中心零消费死类型（Message/ContentBlock/Tool/Session/Command/AppConfig/HooksSettings 等），使 @modules/types 收缩
      'session/types/message.ts',
      'session/types/UnifiedMessage.ts',
      'plugin-sdk/types.ts',
      'plugins/types/Plugin.ts',
      'plugins/utils/schemas.ts',
      'utils/config.d.ts',
      'utils/settings/types.ts',
    ];

    let conflictCount = 0;
    const conflicts: Array<{ file: string; name: string }> = [];

    for (const file of this.allFiles) {
      // 跳过类型中心文件本身
      if (file.startsWith(typeCenterDir)) continue;
      // 跳过已知安全模式
      if (knownSafePatterns.some((p) => p.test(file))) continue;
      // 跳过已知例外
      const relFile = relative(this.srcPath, file).replace(/\\/g, '/');
      if (knownExceptions.some((e) => relFile.includes(e))) continue;

      const content = readFileSync(file, 'utf-8');

      // 检查 export interface / type / class 是否与类型中心冲突
      const exportRegex = /export\s+(interface|type|class)\s+(\w+)/g;
      const matches = [...content.matchAll(exportRegex)];
      for (const match of matches) {
        const name = match[2];
        if (typeCenterTypes.has(name)) {
          conflictCount++;
          conflicts.push({ file: relFile, name });
        }
      }
    }

    if (conflictCount > 0) {
      // 按类型名分组展示
      const byType = new Map<string, string[]>();
      for (const c of conflicts) {
        if (!byType.has(c.name)) byType.set(c.name, []);
        byType.get(c.name)!.push(c.file);
      }

      const details = [...byType.entries()]
        .slice(0, 10)
        .map(
          ([name, files]) =>
            `    ${name}: ${files.length} 处 — ${files.slice(0, 3).join(', ')}${files.length > 3 ? `... (共 ${files.length} 处)` : ''}`
        )
        .join('\n');

      this.violations.push({
        ruleId: 'R05-013',
        severity: 'warning',
        file: conflicts[0].file,
        message: `存在 ${conflictCount} 处类型定义与类型中心 src/types/ 冲突（${byType.size} 个类型名）`,
        suggestion: `请考虑从 @modules/types 导入已有类型，而非重新定义:\n${details}\n  如需保留独立定义，请将文件加入 knownExceptions`,
      });
    }

    console.log(
      `\n[类型中心冲突] ${conflictCount} 处冲突（${[...new Set(conflicts.map((c) => c.name))].length} 个类型名）`
    );
  }

  /** R05-012: config/env 门禁 — 检测 process.env 直接访问 */
  async checkConfigEnvAccess(): Promise<void> {
    // 白名单：允许直接访问的 process.env 变量
    const whitelist = new Set([
      'NODE_ENV',
      'PYAPP_PROJECT_DIR',
      'PYAPP_LOG_LEVEL',
      'PYAPP_CONFIG_DIR',
      'PYAPP_DATA_DIR',
      'HOME',
      'USERPROFILE',
      'PATH',
      'TEMP',
      'TMP',
      'OS',
      'COMPUTERNAME',
      'XDG_SESSION_TYPE', // Linux 桌面会话类型（系统信息，非配置变量）
      // 2026-08-29 治理：合法环境配置读取点
      'APP_VERSION', // 构建版本号（CI 注入）
      'OTEL_TRACES_EXPORTER', // 标准 OpenTelemetry 环境变量（与 monitoring/instrumentation 同类）
      'REACT_LOOP_MAX_DURATION_MS', // ReAct 循环最大时长配置 env
      'LANDLOCK_RUN_HELPER', // Linux 沙箱辅助工具路径（系统检测类）
      'PDCA_RUN_MAX_TOKENS', // PDCA 运行 token 上限（core/loop/PlanDrivenLoop 直读，理由见下方前缀说明）
    ]);

    // 2026-09-30（台账 D-71，用户裁定「A：`LIRI_*` 前缀入白名单」）：
    // `LIRI_*` 是本项目**自有**环境变量命名空间（见 `.trae/rules/project_rules.md` §1.4 前缀分类），
    // 与既有 `PYAPP_*` / `OTEL_*` 同类。core 层**不得** import ConfigManager（分层约束 R00-001），
    // 而 `configManager.env()` 的实现本就是 `process.env[name] ?? defaultValue`
    // （`config/ConfigManager.ts:1420`）⇒ core 侧读取本命名空间只能直读 env。
    // 故**按前缀放行**（白名单仅 `LIRI_`，不放宽到任意前缀 / 任意变量）。
    const whitelistPrefixes = ['LIRI_'];

    // 已知例外的文件路径片段（边界场景，合理的 process.env 直接访问）
    const knownExceptions = [
      // 测试文件（通过 __tests__ 目录和 .test.ts 文件跳过）
      // 入口点文件（启动阶段 ConfigManager 尚未就绪）
      // 2026-10-02 D-229：移除 `'entrypoints/cli.tsx'`（该文件经取证为死代码，已删除）
      'main.ts',
      'mainRuntimeGuard.ts',
      'mainModelConfig.ts',
      'mainRepl.ts',
      'mainLaunchModes.ts',
      'mainLaunchFlow.ts',
      'pyapp.ts',
      // CLI 命令和环境变量交互
      'cli/handlers/utilHandler.ts',
      'commands/login/login.ts',
      'commands/logout/logout.ts',
      // 特性开关（Feature Flag）
      'core/AppCore.ts',
      // 诊断/系统检测
      'diagnostics/DiagnosticsService.ts',
      // 标准 OpenTelemetry 环境变量
      'monitoring/instrumentation.ts',
      // 路径/目录配置
      'infrastructure/http/handlers/files-handlers.ts',
      // AI 模型配置覆盖
      'ai/models/ModelManager.ts',
      // 提示建议配置
      'promptSuggestion/PromptSuggestionConfig.ts',
      // 日志配置（标准配置文件级 env 读取）
      'monitoring/logs/config/LogConfig.ts',
    ];

    let totalAccess = 0;
    const violatingFiles: Array<{ file: string; vars: string[] }> = [];

    for (const file of this.allFiles) {
      // 跳过白名单文件（managedEnv.ts 等配置管理文件）
      if (file.includes('managedEnv') || file.includes('config/')) continue;

      // 跳过测试文件（__tests__ 目录或 .test.ts 文件）
      if (file.includes('__tests__') || file.includes('.test.ts')) continue;

      // 跳过已知例外
      if (knownExceptions.some((e) => file.replace(/\\/g, '/').includes(e)))
        continue;

      const content = readFileSync(file, 'utf-8');
      const envPattern = /process\.env\.(\w+)/g;
      let match: RegExpExecArray | null;

      const foundVars: string[] = [];
      while ((match = envPattern.exec(content)) !== null) {
        const varName = match[1];
        const allowed =
          whitelist.has(varName) ||
          whitelistPrefixes.some((p) => varName.startsWith(p));
        if (!allowed) {
          foundVars.push(varName);
        }
      }

      if (foundVars.length > 0) {
        const uniqueVars = [...new Set(foundVars)];
        totalAccess += foundVars.length;
        violatingFiles.push({
          file: relative(process.cwd(), file),
          vars: uniqueVars,
        });
      }
    }

    if (totalAccess > 0) {
      this.violations.push({
        ruleId: 'R05-012',
        severity: 'warning',
        file: violatingFiles[0].file,
        message: `存在 ${totalAccess} 处 process.env 直接访问（白名单除外），分布在 ${violatingFiles.length} 个文件`,
        suggestion: `请通过 ConfigManager 统一访问环境变量\n  违规文件 (top 5):\n${violatingFiles
          .slice(0, 5)
          .map((f) => `    - ${f.file}: ${f.vars.join(', ')}`)
          .join(
            '\n'
          )}${violatingFiles.length > 5 ? `\n    ... 及其他 ${violatingFiles.length - 5} 个文件` : ''}`,
      });
    }

    console.log(
      `\n[Config/Env] ${totalAccess} 处 process.env 直接访问（${violatingFiles.length} 个文件）`
    );
  }

  /** R05-008: 重复依赖检查 — 扫描 package.json 中功能重叠的依赖 */
  async checkDuplicateDependencies(): Promise<void> {
    const packageJsonPath = resolve(this.projectDir, 'app', 'package.json');
    if (!existsSync(packageJsonPath)) return;

    const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf-8'));
    const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };

    // 定义已知功能重叠的依赖组
    const overlappingGroups: Array<{
      name: string;
      packages: string[];
      suggestion: string;
    }> = [
      {
        name: 'Schema 校验',
        packages: ['ajv', 'zod', '@sinclair/typebox'],
        suggestion: '请统一使用一种 schema 校验库，推荐 Zod',
      },
    ];

    const violations: Array<{
      group: string;
      found: string[];
      suggestion: string;
    }> = [];

    for (const group of overlappingGroups) {
      const found = group.packages.filter((p) => p in allDeps);
      if (found.length >= 2) {
        violations.push({
          group: group.name,
          found,
          suggestion: group.suggestion,
        });
      }
    }

    for (const v of violations) {
      this.violations.push({
        ruleId: 'R05-008',
        severity: 'warning',
        file: 'app/package.json',
        message: `依赖重复: [${v.group}] 同时使用了 ${v.found.join('、')}`,
        suggestion: v.suggestion,
      });
    }

    console.log(`\n[重复依赖] 发现 ${violations.length} 组功能重叠依赖`);
  }

  /** R05-007: tsconfig/ESLint 一致性检查 — 比较两者的 include/exclude 列表 */
  async checkTsconfigEslintConsistency(): Promise<void> {
    const tsconfigPath = resolve(this.projectDir, 'app', 'tsconfig.json');
    if (!existsSync(tsconfigPath)) return;

    // D-138 收网（2026-09-30）：显式声明读取到的配置形状 —— 原先 `JSON.parse` 结果为 `any`，
    // 经 `new Set(...)` 后元素退化为 `unknown`，故 `ex.replace` 报 TS18046。
    const tsconfig: { exclude?: string[] } = JSON.parse(
      readFileSync(tsconfigPath, 'utf-8')
    );
    const excluded = new Set(
      (tsconfig.exclude ?? []).map((e) => e.replace(/\/\*\*$/, ''))
    );

    // 检查被 tsconfig 排除但应纳入类型检查的目录
    const blindSpotDirs = [
      'src/hooks',
      'src/chat',
      'src/governance',
      'src/memory',
      'src/plugins',
      'src/session',
      'src/permission',
      'src/mcp',
      'src/llm',
      'src/subagents',
      'src/subagent',
    ];

    const actualBlindSpots = blindSpotDirs.filter((dir) => {
      for (const ex of excluded) {
        const exPrefix = ex.replace(/\/\*$/, '');
        if (dir.startsWith(exPrefix)) return true;
      }
      return false;
    });

    // 检查 tsconfig.eslint.json 是否覆盖更广
    const eslintTsconfigPath = resolve(
      this.projectDir,
      'app',
      'tsconfig.eslint.json'
    );
    let eslintExcludesMore = false;
    if (existsSync(eslintTsconfigPath)) {
      const eslintTsconfig = JSON.parse(
        readFileSync(eslintTsconfigPath, 'utf-8')
      );
      const eslintExcluded = new Set(
        (eslintTsconfig.exclude || []).map((e: string) =>
          e.replace(/\/\*$/, '')
        )
      );
      // tsconfig.eslint.json 的 exclude 应该比 tsconfig.json 小（检查范围更大）
      if (eslintExcluded.size < excluded.size) {
        eslintExcludesMore = true;
      }
    }

    if (actualBlindSpots.length > 0) {
      this.violations.push({
        ruleId: 'R05-007',
        severity: 'error',
        file: 'app/tsconfig.json',
        message: `${actualBlindSpots.length} 个核心模块目录被 tsconfig exclude，导致类型检查盲区`,
        suggestion: `以下目录被 tsconfig.json 排除，tsc 不进行类型检查，属于盲区:\n${actualBlindSpots.map((d) => `    - ${d}`).join('\n')}\n请逐步缩小 exclude 列表，将这些目录纳入类型检查`,
      });
    }

    if (!eslintExcludesMore) {
      this.violations.push({
        ruleId: 'R05-007',
        severity: 'warning',
        file: 'app/tsconfig.eslint.json',
        message:
          'tsconfig.eslint.json 的 exclude 列表与 tsconfig.json 相同，未扩大类型检查范围',
        suggestion:
          'tsconfig.eslint.json 应缩小 exclude 列表，让 ESLint 检查更多文件以弥补类型检查盲区',
      });
    }

    console.log(
      `\n[tsconfig/ESLint] ${actualBlindSpots.length} 个目录存在类型检查盲区`
    );
  }

  // ============ P1a-T1-S1: R01-005 健康检查统一注册 ============

  /** R01-005: 检查健康检查是否统一注册到 HealthChecker */
  async checkHealthCheckRegistration(): Promise<void> {
    const canonicalPath = 'monitoring/health/HealthChecker';
    // KB-LINT-HEALTH-ENDPOINT（2026-08-29）：/health 对外 HTTP 端点（daemon 健康
    // 服务器、健康数据路由）是"消费方"而非"自建检查逻辑"，豁免
    const knownHealthEndpointFiles = [
      'daemon\\HealthServer.ts',
      'auth-access-routes.ts',
    ];
    let healthCheckCount = 0;
    const violatingFiles: Array<{ file: string; line: number }> = [];

    for (const file of this.allFiles) {
      // 跳过 HealthChecker 自身
      if (
        file.includes(canonicalPath.replace(/\//g, '\\')) ||
        file.includes(canonicalPath.replace(/\\/g, '/'))
      )
        continue;
      // 跳过测试文件
      if (file.endsWith('.test.ts') || file.endsWith('.spec.ts')) continue;

      const content = readFileSync(file, 'utf-8');
      const lines = content.split('\n');

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const lineNum = i + 1;

        // 检测自建健康检查模式: registerHealthCheck / addHealthCheck / healthCheck()
        const selfBuilt = /(register|add|create)HealthCheck\s*\(/.test(line);
        if (selfBuilt) {
          // KB-LINT-HEALTHCHECK-ADAPTER（2026-08-29）：已 import 标准
          // HealthChecker 的适配层（如 doctor-health 代理 registerCheck 到
          // monitoring）不算自建——统一视图已建立
          if (content.includes('monitoring/health/HealthChecker')) {
            continue;
          }
          violatingFiles.push({
            file: relative(process.cwd(), file),
            line: lineNum,
          });
          healthCheckCount++;
          continue;
        }

        // 检测自建 /health 端点
        if (
          /['"`]\/health['"`]/.test(line) &&
          !content.includes(canonicalPath)
        ) {
          if (knownHealthEndpointFiles.some((e) => file.includes(e))) {
            continue;
          }
          violatingFiles.push({
            file: relative(process.cwd(), file),
            line: lineNum,
          });
          healthCheckCount++;
          continue;
        }
      }
    }

    if (healthCheckCount > 0) {
      this.violations.push({
        ruleId: 'R01-005',
        severity: 'warning',
        file: violatingFiles[0].file,
        message: `检测到 ${healthCheckCount} 处自建健康检查（应统一通过 HealthChecker 注册）`,
        suggestion: `请将所有健康检查逻辑统一到 monitoring/health/HealthChecker.ts 注册\n  ${violatingFiles
          .slice(0, 10)
          .map((f) => `- ${f.file}:${f.line}`)
          .join(
            '\n  '
          )}${violatingFiles.length > 10 ? `\n  ... 及其他 ${violatingFiles.length - 10} 处` : ''}`,
      });
    }

    console.log(`\n[R01-005 健康检查] ${healthCheckCount} 处自建健康检查`);
  }

  // ============ P1a-T1-S2: R02-003 Session 模型统一 ============

  /** R02-003: 检查 Session ID 是否使用 acp/types.ts 的统一 SessionId */
  async checkSessionModel(): Promise<void> {
    const canonicalPaths = ['acp/types', 'acp/types.ts', '@modules/acp/types'];

    const knownExceptions = [
      'session/Session.ts', // Session 类自身的 ID 字段
      'session/SessionManager.ts', // SessionManager 中的 ID 管理
      // 2026-08-29 治理：system/state 是应用状态会话 ID（sess_ 格式），
      // acp 是 ACP 协议会话 ID（acp- 前缀 branded），格式不同不可统一
      'system/state/types.ts',
    ];

    const sessionIdDefs: Array<{ file: string; typeName: string }> = [];

    for (const file of this.allFiles) {
      const relPath = relative(this.srcPath, file).replace(/\\/g, '/');

      // 跳过规范路径
      if (canonicalPaths.some((p) => relPath.includes(p))) continue;
      // 跳过已知例外
      if (knownExceptions.some((e) => relPath.includes(e))) continue;

      const content = readFileSync(file, 'utf-8');

      // 检测自定 SessionId 或 SessionID 类型（非 import 重新导出）
      const sessionIdPattern =
        /export\s+(interface|type)\s+(SessionId|SessionID)\b/g;
      let match: RegExpExecArray | null;
      while ((match = sessionIdPattern.exec(content)) !== null) {
        // 排除从规范路径 re-export 的场景
        const beforeMatch = content.substring(0, match.index);
        if (beforeMatch.includes("from '") || beforeMatch.includes('from "')) {
          // 检查 export { ... } from 语法
          const lastExport = beforeMatch.lastIndexOf('export');
          if (lastExport >= 0) {
            const exportLine = content
              .substring(lastExport, match.index)
              .trim();
            if (exportLine.includes('from')) continue; // re-export，跳过
          }
        }
        sessionIdDefs.push({ file: relPath, typeName: match[1] });
      }
    }

    if (sessionIdDefs.length > 0) {
      this.violations.push({
        ruleId: 'R02-003',
        severity: 'warning',
        file: sessionIdDefs[0].file,
        message: `存在 ${sessionIdDefs.length} 个文件自行定义了 SessionId/SessionID 类型，未使用 acp/types.ts 的规范定义`,
        suggestion: `请统一引用 acp/types.ts 的 SessionId（branded type）\n  受影响文件:\n${sessionIdDefs
          .slice(0, 10)
          .map((d) => `    - ${d.file} (${d.typeName})`)
          .join(
            '\n'
          )}${sessionIdDefs.length > 10 ? `\n    ... 及其他 ${sessionIdDefs.length - 10} 个` : ''}`,
      });
    }

    console.log(
      `\n[R02-003 Session 模型] ${sessionIdDefs.length} 个文件自定 SessionId/SessionID 类型`
    );
  }

  // ============ P1a-T1-S3: R03-002 模块出口单一 ============

  /** R03-002: 检查模块是否从子目录直接 import（应通过 index.ts 出口） */
  async checkModuleSingleExport(): Promise<void> {
    // R03-002 moduleRoots **单一事实源**（2026-10-04，P0-6 D-3-c；spec `r03-002-module-roots-single-source`）：
    // 从 `modules-to-layers.json` 派生，取代此前 45 项硬编码 Set（已漂移）。
    // ⚠️ **必须直接读文件**：`loadLayerMapping()`（填充 `this.moduleToLayer`）在 R 检查**之后**执行，
    //   依赖它会得**空集**、**静默关闭本规则**（实测白名单 786→0 的假绿）。
    const r03002MappingPath = resolve(__dirname, 'modules-to-layers.json');
    const r03002Mapping = JSON.parse(
      readFileSync(r03002MappingPath, 'utf-8')
    ) as { modules: Record<string, unknown> };
    const moduleRoots = new Set(Object.keys(r03002Mapping.modules));

    // 测试文件排除集已提升为**模块级**常量 `TEST_FILE_EXCLUSIONS`（2026-10-01 口径统一，见其 JSDoc）

    // 规范子入口豁免（2026-08-29）：项目规则/架构文档指定的唯一入口子路径，非违规
    //   - core/paths：路径注册表唯一入口（project_rules §1.13）
    //   - error/handleError：错误处理唯一入口（§1.9）；error/types：AppError 标准错误类
    //   - monitoring/logs：Logger 唯一入口（§1.8）
    //   - core/events：全局事件总线；monitoring/otel：可观测性
    //   - */types：类型子路径（TS 生态普遍模式，类型导出通常不并入 index）
    // 循环安全子入口（2026-08-30）：桶精确化打破 ESM 循环依赖（BaseAIProvider TDZ）所需的
    // 精确子路径。这些子路径是避免门面桶（barrel）加载整个模块面、触发运行时循环的唯一入口，
    // 与 core/paths 等唯一入口同属"规范子路径"豁免（见 dev_docs 第六十七次修复记录）。
    const canonicalEntryKeys = new Set([
      'core/paths',
      'core/events',
      'core/external',
      'error/handleError',
      'error/types',
      'monitoring/logs',
      'monitoring/otel',
      'monitoring/health',
      'config/ConfigManager',
      'context/DependencyRegistry',
      'error/utils',
      'ai/tokenizer',
      'ai/router',
      'ai/providers',
      'ai/models',
      'query/TAORLoop',
      // 循环安全子入口（2026-09-24）：`tasks/goal` 下的 `TaskGoalStore` / `GoalEvents` 由
      // `runtime/api/domainSnapshotOps` 按需动态 import（走 `@modules/tasks` 桶会连带拉入
      // tools/AgentTool 等重面）⇒ 与 `ai/router`、`error/types` 同属"桶精确化"的规范子路径。
      // 注：`goalTemplates` 已于 2026-10-21 下沉 `constants/goalTemplates`，本项不再服务于它。
      'tasks/goal',
      // P2（2026-10-28，v3 §6.1）：任务语义从内核迁入 app 后，三者都是**零静态出向依赖的纯函数/常量**
      // （`tasks/phaseVocabulary` 无 import、`tasks/successCriteria` 无 import、`query/patterns` 只依赖
      // kernel 的 loggerFacade / featureFlags 类型）。若改走 `@modules/tasks` / `@modules/query` 桶，
      // 会把 PlanDrivenLoop、TAORLoop 等整条任务/查询链路拉进调用点（且 tasks↔query 存在静态互指）
      // ⇒ 与 `tasks/goal`、`query/tool-constants` 同属「桶精确化」子入口。
      'tasks/phases',
      'tasks/successCriteria',
      'query/patterns',
      // P1（2026-11-14）：`project` 迁包后按需加载 `workspace` 的三个仓储（`ProjectStore` 在迁移路径、
      // `ProjectItemStore`/`WorkItemStore` 在需求证据与迁移路径）；走 `@modules/workspace` 桶会把工作区
      // 注册/扫描整面拉进这些按需路径 ⇒ 与 `tasks/goal` 同属「桶精确化」子入口。
      'workspace/ProjectItemStore',
      'workspace/ProjectStore',
      'workspace/WorkItemStore',
      // P1（2026-11-14）：`subagent` 迁包后 `TeammateManager` 读取并发上限（`tasks/limits` 零 I/O）。
      // 走 `@modules/tasks` 桶会把 PlanDrivenLoop 等整条任务链拉进子代理管理器。
      'tasks/limits',
      // P1（2026-11-14）：`buddy` 迁包后 3 个**按需**子入口（梦境日志 / 成长持久化 / 梦境接线）由
      // `domainSnapshotOps` 与 `init.ts` 动态加载；走 `@modules/buddy` 桶会把 sprites/notifications 等
      // 渲染与通知面一并拉进启动链路 ⇒ 与 `tasks/goal` 同属「桶精确化」子入口。
      'buddy/dreamLogStore',
      'buddy/growthPersistence',
      'buddy/dreamIntegration',
      // P2（2026-10-28）：身份化存储作用域 / 会话归属 / 输出护栏注册表从内核迁入 infra/security；
      // 三者都是**零 I/O 的纯策略实现**（无出向依赖，仅用 kernel 的 principal/requestScope 契约），
      // 走 `@modules/security` 桶会连带拉入鉴权/审计等重面 ⇒ 目录级/文件级规范子入口
      // （与内核侧 `core/identity` 同一手法）。
      'security/identity',
      'security/outputGuardRegistry',
      // 循环安全子入口（2026-09-24）：`core/systemgraph` 只依赖 `@modules/error`（叶子级），
      // 而 `@modules/core` 桶会拉入 `core/loop/PlanDrivenLoop`（其依赖 `@modules/tasks`）；
      // 工作流 seam（现 `packages/workflow`）若改走 core 桶将把整条 core 链路引入工作流路径、
      // 增加求值闭环风险。图内核是独立纯模块 ⇒ 子入口直连更精确。
      'core/systemgraph',
      // 桶精确化（2026-10-21，多租户 P0 阶段 1）：`core/identity/principal` 是**零依赖叶子**
      // （纯类型 + 纯函数，不 import 任何模块）；`permission/PermissionManager` 只消费其中
      // `resolveEffectiveRole` 一个纯函数，若改走 `@modules/core` 桶会一并拉入
      // paths / featureFlags / DI 等启动面 ⇒ 与 `core/systemgraph`、`tasks/goal` 同属"桶精确化"的规范子路径。
      'core/identity',
      // 桶精确化（2026-10-21，W2 根治）：`constants/goalTemplates` 是**零依赖叶子**（纯文案 + 纯函数），
      // 但其 ~9KB 提示词正文**只在对话/查询路径**使用，若从 `@openliri/infra/constants` 桶再导出，
      // 会被启动面（`src/pyapp.ts` 的 eager 图）静态拉入 ⇒ `lint:startup-graph` 棘轮 +1 文件 / +9KB。
      // 故刻意**不进常量桶**，由 `query/TAORLoop`、`tools/AgentTool/ResumeAgent` 按子路径直连。
      'constants/goalTemplates',
      // 桶精确化（2026-10-21，多租户 P3）：`sandbox/scopedDefaultWorkspace` 只在
      // **已认证请求**的权限判定/状态查询里用到；经沙箱桶再导出会让它进启动面
      //（`entrypoints/spiWiring` 是 eager 图里的装配点）⇒ 组合根按子路径动态 import。
      // 该文件是"按身份解析默认工作区"的**唯一实现**，与 `core/identity` 同属零依赖叶子。
      'sandbox/scopedDefaultWorkspace',
      // 桶精确化（2026-10-21，企业审批接线）：`config/index.ts` 未聚合 `enterprise/**`（企业面
      // 按需启用，不该进入配置桶的常驻面）；`runtime/execApprovalBridge` 只需其中的
      // `ExecApprovalManager`（纯内存审批队列，无 IO）⇒ 按子目录入口直连。
      'config/enterprise',
      // 循环安全子入口（2026-09-26）：`query/tool-constants` 是**零跨模块 import 的叶子**
      // （只导出工具名 `Set` 字面量），而 `promptSuggestion/types.ts` 与
      // `tools/orchestration/types.ts` 需要其"文件读写工具真实名"取值（裁定①：共享取值 + 各自命名）。
      // 若改走 `@modules/query` 桶，会把 TAORLoop / PathGuard / FileIOLoopDetector 整条 query 模块面
      // 拉进推测执行与工具编排路径，徒增求值闭环（TDZ）风险 ⇒ 与 `tasks/goal`、`ai/router` 同理。
      'query/tool-constants',
      // 循环安全子入口（2026-09-29；**2026-10-01 D-152 随生成物下沉 `constants/` 迁移键名**）：
      // `constants/toolNames.generated` 是 **codegen 产物、零 import 的叶子**
      // （仅导出 `TOOL_NAMES` 字面量数组 + `ToolName` 联合类型），由 6 个文件直接引用
      // （`constants/tools`（同模块）· `query/tool-constants` · `context/compaction/MicroCompactionEngine` ·
      // `chat/services/ToolExecutionService` · `promptSuggestion/types` · `tasks/dream/DreamPhases`）
      // —— 后 5 者处于 tools 的**上游**（context/query/chat/promptSuggestion/tasks）。
      // 该叶子**必须**以子路径直连（与 `query/tool-constants`、`tasks/goal`、`ai/router` 同属"桶精确化"手法）：
      // 若改走 `@openliri/infra/constants` 桶，会把整个常量面拉进这些核心路径。
      'constants/toolNames.generated',
      // 循环安全子入口（2026-09-30，台账 D-120）：`core/LazyModuleStrategy` 是**叶子级**懒加载策略
      // （仅依赖 `core/profilerFacade` + `core/loggerFacade`），被 `modules`(app) 与其**上游**的
      // `performance`(infra) / `tools`(app) 直接消费（原位于 `modules/`；因 `modules` 由 core 改归
      // app，为避免 `performance`(infra) → modules(app) 静态倒挂而**下沉 core**）。若改走 `@modules/core`
      // 桶，会把 `core/loop/PlanDrivenLoop`（依赖 `@modules/tasks`）等整条 core 链路拉入 `performance`
      // 与模块加载路径 ⇒ 求值闭环 / TDZ 风险 ⇒ 与 `core/systemgraph` 同属"循环安全子入口"。
      'core/LazyModuleStrategy',
      // SPI 端口目录（2026-09-30，台账 D-121）：`core/spi/**` 是 core 定义的**抽象契约**
      // （Logger/OTel/Profiler/Broadcast），由上层实现并注入。**infra / core 层**消费方必须
      // **按端口精确导入**（`@modules/core/spi`）—— 若改走 `@modules/core` 桶，会被迫拉入
      // `core/loop/PlanDrivenLoop`（→ tasks）等整条 core 链路，增大求值闭环（TDZ）风险。
      // 与 `core/events`、`core/systemgraph` 同属规范子入口。
      'core/spi',
      // 单一事实源子入口（2026-09-30，台账 D-134）：`channels/ChannelCatalog` 是**零静态依赖的叶子**
      // （仅导出 26 条「type/name/exportKey/loader」，其 thunk 目标同属 channels ⇒ 同模块不产生跨层）。
      // `infrastructure/http` 的 `LocalHTTPServiceHelpers` 与 `handlers/channel-handlers` 必须直连它；
      // **禁止改走 `@modules/channels` 桶** —— 该桶**静态再导出全部 26 个通道实现**，会把整个通道面
      // 拉进 HTTP 启动路径（同 spec §3.7 记录的懒加载动机）⇒ 与 `core/spi`、`tasks/goal` 同属规范子入口。
      // 命名保持 PascalCase，以复用 eslint `module-registry/no-direct-module-import` 的 PascalCase 兜底。
      'channels/ChannelCatalog',
      // P1（2026-11-13，session 并入 `packages/service`）：`runtime/api` 的取用面按**精确子路径**
      // 直连 —— `storage`（EventLog / 消息投影）与 `ExecutionPhaseTracker`（标题/阶段）都是
      // 窄接口。改走 `@modules/session` 桶会把整个会话面（网关 / FTS / 全量事件类型）拉进
      // runtime 的启动面。搬包前这两条边在 `packages/service` 扫描根下不可见（session 不在该根内），
      // 迁入后由本白名单显式登记（与 `channels/ChannelCatalog`、`core/taskStatus` 同口径）。
      'session/storage',
      'session/ExecutionPhaseTracker',
      // 零依赖叶子子入口（2026-10-01，台账 D-163）：`core/taskStatus` 只含 `TaskStatus`
      // 枚举 + `isTerminalTaskStatus`（**无任何 import**），但消费方横跨 core/infra/app
      // （`state/task/TaskStateMachine` 构造状态转移表、`core/Coordinator`、`tasks/*`）。
      // `tasks/types` 已改为原样转出该子路径 ⇒ 若不让 infra 层按此**精确子路径**导入，
      // 就只能走 `@modules/core` 桶（会把 core 面拉进 infra），或退回 `@modules/tasks`
      // （即原 `state`(infra) -> `tasks`(app) 倒挂）⇒ 与 `core/paths`、`core/spi` 同属规范子入口。
      'core/taskStatus',
      // 零依赖叶子子入口（2026-10-01，台账 D-167）：`core/knowledge-types` 是**纯类型、零 import**
      // （`KnowledgeRoute` / `KnowledgeRouterOptions` / `IKnowledgeSearch`），消费方横跨 app
      // （`docs` / `knowledge` 域）与 infra（`memory/services/UnifiedSearchService`）。
      // 若不让 infra 按此**精确子路径**导入，就只能退回 `@modules/docs`（即原 infra -> app 倒挂）。
      // 与 `core/taskStatus`、`core/paths` 同属规范子入口。
      'core/knowledge-types',
      // ── D-3-c 存量登记（2026-10-04，P0-6 / spec `r03-002-module-roots-single-source` 裁定 D1(b)）──
      // `moduleRoots` 改为从 `modules-to-layers.json` 派生后，以下子入口**首次被计入** R03-002。
      // 按 D1(b)：**显式登记为存量例外**并**分批收口**（不是静默放宽 —— 这些模块此前**根本不在**
      // moduleRoots 内、同为零检查；本批把「隐式盲区」变为「显式债」，并把新增直连纳入拦截）。
      // D-3-c 收口（✅ 批次 ①–⑦ 已完成，2026-10-17）：逐项判定 barrel 是否已导出 → 改走桶；
      //   未导出者为其增补 barrel 导出。16 键中 **11 键已收口**（批次④⑤⑥⑦见下），
      //   **5 键保留**（均有环/空壳理由，见文件末尾；复核日 2027-01-31 或触发条件变化）。
      //   ✅ 收口批次①已完成（提交见 git log）：tokenBudget{BudgetPolicy,PriceManager,CacheAwareBudget} ·
      //     streaming/scrubbers · constants{common,systemPromptSections} · security/injection ·
      //     skills/SkillRegistry —— 对应子路径导入已改走各模块 barrel，登记键已移除。
      //   ✅ 收口批次②已完成（安全子集 A/B/C 三组）：
      //     A `security/policy`：为 `security/policy` barrel 增补 `imageSanitizationPolicy` 值导出，
      //       为 `security` barrel 的 policy 再导出块增补 `channelPermissions`/`imageSanitizationPolicy`
      //       ⇒ `services/mcp/channelPermissions.ts` 与 3 个 ImageTool 改走 `@modules/security`。
      //     B `workspaces/WorkspaceScanner`：barrel 已 `export * from './WorkspaceScanner'`
      //       ⇒ `context/promptSections/{index,builtinSections}.ts` 改走 `@modules/workspaces`。
      //     C `workspaces/commands`：为 `workspaces` barrel 增补 `export * from './commands/session'`
      //       （session.ts 仅 **type** 导入 `@modules/commands`，无运行期环）
      //       ⇒ `EnterWorktreeTool`/`ExitWorktreeTool` 改走 `@modules/workspaces`。
      //   保留项（批次②明确不收口 + 原因）：
      //     - `workspace/CouncilOrchestrator`：`chat/ChatManager.ts` **静态**引用其叶子
      //       `containsComplexKeywords`（workspace barrel 未聚合该子路径），且另有 `CouncilOrchestrator`
      //       的动态导入（打破环）；静态改走 `@modules/workspace` 桶会把重依赖/环风险引入 chat 静态图
      //       ⇒ 保留为「唯一入口」。
      //     - `components/TaskListV2`、`components/ui`：`components/index.ts` 当前几乎为空壳
      //       （仅转出 ink 的 Text/Box），聚合 UI 面待评估 ⇒ 保留。
      //     - `skills/loaders`、`skills/services`、`skills/cli`：barrel 无对应聚合出口 ⇒ 保留。
      //   ✅ 收口批次③已完成（2026-10-04）：docs / analytics / knowledge / bootstrap / common / modules /
      //     governance 共 17 键逐一判定，15 键改走各模块 barrel（对应登记键已移除），2 键保留（见下）：
      //       - `docs/FileDocsProvider`、`docs/DocumentVersionService`、`docs/TemplateService`、
      //         `docs/knowledge-types`：为 `docs` barrel 增补 `knowledgeDocsProvider` / `FileDocEntry`
      //         / `IKnowledgeSearch` 轻量导出 ⇒ `commands/builtin/{knowledge,docs}`、
      //         `knowledge/KnowledgeRouter`、`knowledge/search/UnifiedSearchService` 改走 `@modules/docs`。
      //       - `analytics/{PassesService,AnalyticsService,PerformanceMonitorService}`：为 `analytics`
      //         barrel 增补 `PerformanceMonitorService` 导出 ⇒
      //         `infrastructure/http/LocalHTTPService` 改走 `@modules/analytics`。
      //       - `knowledge/KnowledgeDigestInjector`、`knowledge/KnowledgeBaseWriter`：barrel 已导出
      //         `generateDigestContext` / `createKnowledgeBaseWriter` ⇒
      //         `context/promptSections/builtinSections`、`tools/KnowledgeSaveTool` 改走 `@modules/knowledge`。
      //       - `knowledge/graph`：判定范围内**零跨模块静态导入**（同模块内部引用不计入）⇒ 直接移除键。
      //       - `bootstrap/{StartupChainProfiler,StartupYamlLoader,StartupConfig}`：barrel 已全量导出
      //         ⇒ `entrypoints/init` 改走 `@modules/bootstrap`。
      //       - `common/utils`、`modules/ModuleDefinitions`：barrel 已聚合 ⇒
      //         `services/teamMemorySync/SecretScanner`、`tools/DependencyGraphScanner` 改走
      //         `@modules/common` / `@modules/modules`。
      //   保留项（批次③明确不收口 + 原因）：
      //     - `knowledge/frontmatter`：唯一判定消费方 `docs/FileDocsProvider` 若改走 `@modules/knowledge`
      //       桶，会经 `knowledge/tools/KnowledgeWriteTool → ../../docs/FileDocsProvider` 回到自身，
      //       构成**模块自环**（求值期 TDZ 风险）⇒ 保留子路径直连。
      //     - `governance/managers`：唯一判定消费方 `tools/ToolExecutor` 若改走 `@modules/governance`
      //       桶，该桶经 `GovernanceManager → @modules/tools` 桶回指 `tools/ToolExecutor`，构成
      //       tools ↔ governance **双向环**；`GovernanceManager` 精确文件导入正是打破该环的入口
      //       ⇒ 保留子路径直连。
      //   ✅ 收口批次④已完成（2026-10-17，U-21）：tokenBudget 两键收口 ——
      //     `tokenBudget/{TokenBudgetController,UnifiedTokenTracker}` 的跨模块导入全部改走
      //     `@modules/tokenBudget`（桶增补 Status/Params/State/getDefaultTokenBudget + 叶子再导出；
      //     `SubAgentTokenBridge` 一并入桶）⇒ 登记键已移除。
      //   ✅ 收口批次⑤已完成（2026-10-17，U-21）：security 两键收口 ——
      //     `security/{patterns,redact}` 的跨模块导入改走 `@modules/security`
      //     （patterns barrel 补 DELETION_RULES/ALL_UNIFIED_RULES/UnifiedRulePlatform；
      //      security barrel 补 getRedactMiddleware）⇒ 登记键已移除。
      //   其余未收口键（批次②保留 + 后续批：security / skills / workspace / components）：
      //   ✅ 收口批次⑦已完成（2026-10-17，U-21）：security 四键收口 ——
      //     `security/{scanners,validators,bash,files}` 改走 `@modules/security`
      //     （桶补 createSecurityScanner / inputValidator / parseForSecurity / isDangerousCommand /
      //      getReadProtectionService）⇒ 登记键已移除。
      //   保留键（5，复核日 2027-01-31 或触发条件变化）：
      'workspace/CouncilOrchestrator', // 保留：ChatManager 静态引用叶子 containsComplexKeywords（barrel 未聚合）+ CouncilOrchestrator 动态导入打破环
      'components/TaskListV2', // 保留：components/index.ts 近乎空壳（仅 ink Text/Box），聚合 UI 面待评估
      'components/ui', // 保留：同上
      'knowledge/frontmatter', // 保留：改走 @modules/knowledge 桶会经 knowledge/tools 回到 docs/FileDocsProvider 自身（自环）——见上
      'governance/managers', // 保留：改走 @modules/governance 桶构成 tools ↔ governance 双向环——见上
      // 2026-11-14（dream 迁入 packages/dream）：4 个**叶子**入口 —— 消费点均为**动态/按需**加载
      // （`ep/init` 预加载、`runtime/api/domainSnapshotOps` HTTP 按需、测试），走 `@modules/dream` 桶会把
      // engine / scheduler / unified cycle 整条面拉进处理器路径与启动图。
      'dream/DreamEngine',
      'dream/DreamPersistence',
      'dream/DreamCycleDb',
      'dream/DreamMetrics',
    ]);

    // 目标模块无 index.ts（无统一出口）→ 子路径导入是唯一方式，非违规（2026-08-29）
    // 现状：services/utils/runtime/gateway/llm/remote/subagent/skillCode 均无 index.ts
    const moduleHasIndex = new Map<string, boolean>();
    for (const m of moduleRoots) {
      moduleHasIndex.set(m, existsSync(join(this.srcPath, m, 'index.ts')));
    }

    const violations: Array<{
      importer: string;
      targetModule: string;
      subDir: string;
    }> = [];

    /**
     * 落在「规范子入口白名单」（`canonicalEntryKeys` 与「types 段」子路径）而被豁免的子路径导入数。
     *
     * 为什么要单独计数（2026-10-01）：本数此前不出现在任何输出里，导致「0 处违规」与
     * 「裸 grep 到 N 处 `@modules/x/y` 导入」被混为一谈 —— 会话据此产出了「215 处绕过统一
     * 出口」的误判任务项（实际全部在白名单内、真实违规 0，见 `pending-tasks-consolidated-20261001.md`
     * T-①09/T-③01 与 `dc5137cd5`）。打印该数即可让读者一眼区分「无子路径导入」与
     * 「子路径导入均为规范子入口」。
     */
    let exemptedCount = 0;

    for (const file of this.allFiles) {
      // 跳过测试文件
      // 跨平台修复（2026-10-04）：entries 用**正斜杠**（如 '/__tests__/'），而 Windows 下 file 为反斜杠
      // ⇒ 直接 includes 永不命中（测试文件被误判为生产文件，实测 knowledge/__tests__/benchmark-baseline.ts
      // 曾因此成为 R03-002 判定对象）。此处统一把路径归一为正斜杠再匹配。
      if (
        TEST_FILE_EXCLUSIONS.some((e) => file.replace(/\\/g, '/').includes(e))
      )
        continue;

      // B4（2026-10-07，`.trae/specs/arch-gate-watchdog-assessment.md` §3）：本路径此前扫**原始
      // 文本** ⇒ 注释里复写旧 import 会被当作真实依赖（R00-001 路径早已套用 `stripComments`；
      // D-190 实证曾把 6 个"豁免"订正为注释假阳性）。此处对齐 ⇒ 消除该类假阳性的复发通道。
      const content = this.stripComments(readFileSync(file, 'utf-8'));
      const relPath = relative(this.srcPath, file).replace(/\\/g, '/');
      const importerModule = relPath.split('/')[0];

      // 匹配 @modules/xxx/yyy 形式的 import（xxx 是模块名，yyy > 1 层深度即子目录）
      const importRegex = /from\s+['"]@modules\/([^'"/]+)\/([^'"]+)['"]/g;
      let match: RegExpExecArray | null;
      while ((match = importRegex.exec(content)) !== null) {
        const targetModule = match[1];
        const subPath = match[2];
        // 跳过跨模块类型导入（从 types/ 目录导入属于类型出口，允许）
        if (targetModule === 'types') continue;
        // 跳过模块自身的子目录 import（同模块内不算违规）
        if (targetModule === importerModule) continue;
        // 如果目标不在已知模块根中，跳过（可能是第三方包）
        if (!moduleRoots.has(targetModule)) continue;
        // state 别名豁免：`state` 模块无可用 `@modules` 别名（历史别名 `@modules/state`
        // 指向已不存在的 app/src/system/state，已于 2026-11-20 删除），跨模块相对路径是唯一导入方式
        if (targetModule === 'state') continue;
        // 目标模块无 index.ts（无统一出口）→ 子路径导入是唯一方式，合法
        if (!moduleHasIndex.get(targetModule)) continue;
        // 如果 subPath 是 index 或 index.js，不算违规
        if (subPath === 'index' || subPath === 'index.js') continue;
        // 规范子入口豁免：类型子路径（*/types，支持任意深度如 ai/models/types.js）
        // 与唯一入口白名单（core/paths 等，剥离 .js 后缀匹配 @modules/core/paths.js）
        const subSegments = subPath.replace(/\.js$/, '').split('/');
        if (subSegments.some((s) => s === 'types')) {
          exemptedCount++;
          continue;
        }
        if (canonicalEntryKeys.has(`${targetModule}/${subSegments[0]}`)) {
          exemptedCount++;
          continue;
        }

        violations.push({
          importer: relPath,
          targetModule,
          subDir: subPath.split('/')[0],
        });
      }

      // 匹配相对路径 import，检测是否跨模块子目录 import
      const relImportRegex = /from\s+['"](\.[^'"]+)['"]/g;
      while ((match = relImportRegex.exec(content)) !== null) {
        const relImport = match[1];
        // 将相对路径解析到 src 目录
        const resolved = resolve(dirname(file), relImport);
        if (!resolved.startsWith(this.srcPath)) continue;

        const resolvedRel = relative(this.srcPath, resolved).replace(
          /\\/g,
          '/'
        );
        const parts = resolvedRel.split('/');
        if (parts.length < 3) continue; // 同一模块内或根目录，跳过

        const targetModule = parts[0];
        const subDir = parts[1];

        // 如果目标是不同类型模块或非模块根，跳过
        if (!moduleRoots.has(targetModule)) continue;
        if (targetModule === importerModule) continue; // 同模块，跳过
        // state 别名豁免：`state` 模块无 `@modules` 别名（历史上的 `@modules/state` 已于 2026-11-20 删除）
        if (targetModule === 'state') continue;
        // 目标模块无 index.ts（无统一出口）→ 子路径导入是唯一方式，合法
        if (!moduleHasIndex.get(targetModule)) continue;
        // 规范子入口豁免：类型子路径（任意深度含 types 段）与唯一入口白名单
        //（剥离 .js 后缀匹配，与 @modules/ 分支一致）
        if (parts.slice(1).some((p) => p.replace(/\.js$/, '') === 'types')) {
          exemptedCount++;
          continue;
        }
        const relSubKey = subDir.replace(/\.js$/, '');
        if (canonicalEntryKeys.has(`${targetModule}/${relSubKey}`)) {
          exemptedCount++;
          continue;
        }

        // 跳过 index 入口
        const fileName = parts[parts.length - 1];
        if (
          fileName === 'index.ts' ||
          fileName === 'index.tsx' ||
          fileName === 'index.js'
        )
          continue;

        violations.push({
          importer: relPath,
          targetModule,
          subDir,
        });
      }
    }

    if (violations.length > 0) {
      this.violations.push({
        ruleId: 'R03-002',
        // T-③01（2026-10-03 用户裁定）：由 warning 提升为 **error** —— 与 R00-001（分层）同级阻断
        // （`errors>0 ⇒ exit 1`）。提升时实测本规则违规 **0**（783 处落在"规范子入口白名单"，
        // 非违规）⇒ 零回归；目的是**防未来回流**（新增子目录直连即提交被拒）。
        severity: 'error',
        file: violations[0].importer,
        message: `存在 ${violations.length} 处从模块子目录直接 import 的行为（应通过模块 index.ts 出口导入）；另有 ${exemptedCount} 处落在规范子入口白名单，不在此列`,
        suggestion: `请改为从模块 index.ts 出口导入\n  示例 (top 5):\n${violations
          .slice(0, 5)
          .map(
            (v) =>
              `    - ${v.importer} → @modules/${v.targetModule}/${v.subDir}`
          )
          .join(
            '\n'
          )}${violations.length > 5 ? `\n    ... 及其他 ${violations.length - 5} 处` : ''}`,
      });
    }

    console.log(
      `\n[R03-002 模块出口单一] ${violations.length} 处子目录 import 违规` +
        `（另有 ${exemptedCount} 处落在规范子入口白名单 —— canonicalEntryKeys 与 types 段，非违规）`
    );
  }

  // ============ P1a-T1-S4: R03-004 消息路由管线统一 ============

  /** R03-004: 检查消息路由是否统一通过 routeChannelMessage() */
  async checkMessageRouting(): Promise<void> {
    const canonicalPath = 'channels/routing/messageRouter';
    let directChatCalls = 0;
    const violatingFiles: Array<{
      file: string;
      line: number;
      detail: string;
    }> = [];

    for (const file of this.allFiles) {
      // 跳过自身和测试文件
      if (
        file.includes(canonicalPath.replace(/\//g, '\\')) ||
        file.includes(canonicalPath.replace(/\\/g, '/'))
      )
        continue;
      if (file.endsWith('.test.ts') || file.endsWith('.spec.ts')) continue;

      const content = readFileSync(file, 'utf-8');
      const lines = content.split('\n');

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const lineNum = i + 1;

        // 检测绕过 routeChannelMessage() 直接调用 CoreAPI.chat()
        const directChat = /CoreAPI\s*\.\s*chat\s*\(/.test(line);
        if (directChat) {
          // 检查是否在 messageRouter 相关文件中
          if (!file.includes('messageRouter')) {
            violatingFiles.push({
              file: relative(process.cwd(), file),
              line: lineNum,
              detail: '直接调用 CoreAPI.chat()，应通过 routeChannelMessage()',
            });
            directChatCalls++;
          }
        }
      }
    }

    if (directChatCalls > 0) {
      this.violations.push({
        ruleId: 'R03-004',
        severity: 'warning',
        file: violatingFiles[0].file,
        message: `检测到 ${directChatCalls} 处绕过 routeChannelMessage() 直接调用 CoreAPI.chat()`,
        suggestion: `所有入站消息必须通过 channels/routing/messageRouter.ts 的 routeChannelMessage() 统一处理\n  ${violatingFiles
          .slice(0, 10)
          .map((f) => `- ${f.file}:${f.line} — ${f.detail}`)
          .join(
            '\n  '
          )}${violatingFiles.length > 10 ? `\n  ... 及其他 ${violatingFiles.length - 10} 处` : ''}`,
      });
    }

    console.log(
      `\n[R03-004 消息路由] ${directChatCalls} 处直接 CoreAPI.chat() 调用`
    );
  }

  // ============ R00 分层合规 ============

  private layerExceptions: Set<string> = new Set();
  private exceptionData: {
    bulk: LayerExceptionRecord[];
    perModule: LayerExceptionRecord[];
  } = {
    bulk: [],
    perModule: [],
  };
  /** 文件大小例外（R04-001 豁免，路径统一为小写正斜杠） */
  private fileSizeExceptions: Set<string> = new Set();
  /** 文件大小 pattern 例外（R04-001，来自 bulkExceptions 中 ruleId=R04-001 的条目） */
  private fileSizePatterns: RegExp[] = [];
  /** 桶文件例外（R06-010 豁免，路径统一为小写正斜杠） */
  private barrelExceptions: Set<string> = new Set();
  /** 微小文件例外（R07-001 豁免，路径统一为小写正斜杠） */
  private tinyFileExceptions: Set<string> = new Set();

  /** 加载分层例外清单 */
  async loadLayerExceptions(): Promise<void> {
    const exPath = resolve(__dirname, 'layer-exceptions.json');
    if (!existsSync(exPath)) return;

    const data = JSON.parse(readFileSync(exPath, 'utf-8'));
    this.exceptionData = {
      bulk: data.bulkExceptions || [],
      perModule: data.perModuleExceptions || [],
    };

    // 加载批量例外
    const bulk = data.bulkExceptions || [];
    for (const ex of bulk) {
      // 检查是否已过期
      if (ex.expiresAt && new Date(ex.expiresAt) < new Date()) continue;
      this.layerExceptions.add(`${ex.ruleId}:${ex.pattern}`);
      // R04-001 的文件大小 pattern 例外单独收集（glob 简化：* → [^/]*）
      if (ex.ruleId === 'R04-001' && typeof ex.pattern === 'string') {
        const regexSrc = ex.pattern
          .replace(/[.+^${}()|[\]\\]/g, '\\$&')
          .replace(/\*/g, '[^/]*');
        this.fileSizePatterns.push(new RegExp(`^${regexSrc}$`, 'i'));
      }
    }

    // 加载按模块例外
    const perModule = data.perModuleExceptions || [];
    for (const ex of perModule) {
      if (ex.expiresAt && new Date(ex.expiresAt) < new Date()) continue;
      this.layerExceptions.add(
        `${ex.ruleId}:${ex.sourceModule}:${ex.targetModule}`
      );
    }

    // 加载文件大小例外（R04-001 豁免）
    const fileSize = data.fileSizeExceptions || [];
    for (const ex of fileSize) {
      if (ex.expiresAt && new Date(ex.expiresAt) < new Date()) continue;
      this.fileSizeExceptions.add(ex.file.replace(/\\/g, '/').toLowerCase());
    }

    // 加载桶文件例外（R06-010 豁免）
    const barrels = data.barrelExceptions || [];
    for (const ex of barrels) {
      if (ex.expiresAt && new Date(ex.expiresAt) < new Date()) continue;
      this.barrelExceptions.add(ex.file.replace(/\\/g, '/').toLowerCase());
    }

    // 加载微小文件例外（R07-001 豁免）
    const tiny = data.tinyFileExceptions || [];
    for (const ex of tiny) {
      if (ex.expiresAt && new Date(ex.expiresAt) < new Date()) continue;
      this.tinyFileExceptions.add(ex.file.replace(/\\/g, '/').toLowerCase());
    }

    console.log(
      `已加载 ${this.layerExceptions.size} 条有效分层例外 + ${this.fileSizeExceptions.size} 条文件大小例外 + ${this.barrelExceptions.size} 条桶文件例外 + ${this.tinyFileExceptions.size} 条微小文件例外`
    );
  }

  /** 判断文件是否在 R04-001 豁免清单中 */
  isFileSizeExempt(relPath: string): boolean {
    const normalized = relPath.replace(/\\/g, '/').toLowerCase();
    // 适配两种 cwd：项目根（app/src/...）或 app 目录（src/...）
    const withAppPrefix = normalized.startsWith('app/')
      ? normalized
      : `app/${normalized}`;
    if (
      this.fileSizeExceptions.has(normalized) ||
      this.fileSizeExceptions.has(withAppPrefix)
    ) {
      return true;
    }
    // pattern 例外匹配（BULK R04-001）
    return this.fileSizePatterns.some(
      (p) => p.test(normalized) || p.test(withAppPrefix)
    );
  }

  /** 判断文件是否在 R06-010 桶文件豁免清单中 */
  isBarrelExempt(relPath: string): boolean {
    const normalized = relPath.replace(/\\/g, '/').toLowerCase();
    const withAppPrefix = normalized.startsWith('app/')
      ? normalized
      : `app/${normalized}`;
    return (
      this.barrelExceptions.has(normalized) ||
      this.barrelExceptions.has(withAppPrefix)
    );
  }

  /** 判断跨层依赖是否已被豁免 */
  isException(ruleId: string, srcModule: string, tgtModule: string): boolean {
    const srcLayer = this.moduleToLayer.get(srcModule) || '';
    const tgtLayer = this.moduleToLayer.get(tgtModule) || '';

    // 检查按模块精确例外
    if (this.layerExceptions.has(`${ruleId}:${srcModule}:${tgtModule}`))
      return true;

    // 检查批量例外（按 layer 模式匹配）
    const pattern = `${srcLayer} -> ${tgtLayer}`;
    if (this.layerExceptions.has(`${ruleId}:${pattern}`)) return true;

    return false;
  }

  /** 加载分层映射配置 */
  async loadLayerMapping(): Promise<void> {
    const mappingPath = resolve(__dirname, 'modules-to-layers.json');
    if (!existsSync(mappingPath)) {
      console.warn(
        '⚠ 警告: scripts/modules-to-layers.json 不存在，跳过分层检查'
      );
      return;
    }
    const data = JSON.parse(readFileSync(mappingPath, 'utf-8'));
    for (const [mod, info] of Object.entries(data.modules) as [
      string,
      { layer: string },
    ][]) {
      this.moduleToLayer.set(mod, info.layer);
    }
    this.allowedDeps = data.allowedDependencies;
    this.layerOrder = data.layerOrder;
    console.log(`已加载 ${this.moduleToLayer.size} 个模块的分层映射`);
  }

  /** 从文件路径解析所属模块名 */
  resolveModuleName(filePath: string): string {
    const rel = relative(this.srcPath, filePath).replace(/\\/g, '/');
    const parts = rel.split('/');
    if (parts.length === 0) return '__root__';
    const first = parts[0];
    // 根目录文件（如 main.ts, index.ts）以文件名作为模块名
    if (first.includes('.ts') || first.includes('.tsx')) return first;
    // AC-05（内核子目录可见，v3 P0-3）：二级目录若已在层表登记，模块名取 `core/<sub>`。
    // 否则 `packages/kernel/src/core/**` 全部解析成 `core`，而 `core` 的 allowedDependencies
    // 只有 `core` ⇒ `core → core` 恒合法 ⇒ `instanceLock → delivery → sqlite3` 在门禁眼里
    // 是三条绿色同层依赖（方案 §4.3 裂缝②）。登记与否由层表决定，**不在此硬编码目录名**。
    if (parts.length > 1 && this.moduleToLayer.has(`${first}/${parts[1]}`)) {
      return `${first}/${parts[1]}`;
    }
    return first;
  }

  /**
   * 内核包名 → 模块名（AC-05 同一口径）。
   *
   * `@openliri/kernel/events/EventBus` ⇒ `core/events`（当层表已登记 `core/events`），
   * 未登记的二级目录退回 `core` ⇒ 既让已登记子目录**可见**，又不会因拼错路径凭空造出模块名。
   */
  kernelModuleName(subpath: string | undefined): string {
    const sub = (subpath ?? '').replace(/\.js$/, '').split('/')[0];
    return sub && this.moduleToLayer.has(`core/${sub}`)
      ? `core/${sub}`
      : 'core';
  }

  /**
   * infra 物理包名 → 模块名（P5，2026-11-01）。
   *
   * `@openliri/infra/common` ⇒ `common`；`@openliri/infra/utils/fs` ⇒ `utils`
   * （包内二级目录尚未登记层表 ⇒ 不臆造 `<m>/<sub>`，退回首段）。
   * 不能复用 `kernelModuleName`：内核整包映射到 `core`，而 infra 包**逐模块**登记，路径首段即模块名。
   */
  infraPackageModuleName(spec: string): string | null {
    const rest = spec.slice('@openliri/infra/'.length).replace(/\.js$/, '');
    const first = rest.split('/')[0];
    return first || null;
  }

  /**
   * 剥离注释（**保留字符串字面量**）—— 2026-10-01 台账 D-190（门禁口径裁定 ①）
   *
   * **为什么**：`parseModuleImports` / `parseDynamicImports` 用正则扫**原始文本**，而**不剥离注释**
   * ⇒ 把旧 import 写进注释的"收口说明"会让该依赖**复活**（假阳性）。本会话已实证 **3 次**：
   * D-162（`config -> sandbox`）· D-172（`oauth -> infrastructure` · `system -> tasks`，两次共致 −2 误判）。
   *
   * **为什么不能简单用正则删注释**：`from '…'` 的**说明符本身是字符串**，且源码中存在含 `//` 的字符串
   * （如 URL）⇒ 采用**逐字符状态机**：仅在 code 态识别 `//` 与 `/* *\/`，字符串/模板串内原样保留
   * （含转义 `\\`）。**保留换行** ⇒ 行号不变。
   */
  stripComments(content: string): string {
    let out = '';
    let i = 0;
    let state: 'code' | 'line' | 'block' | 'single' | 'double' | 'template' =
      'code';
    while (i < content.length) {
      const ch = content[i];
      const next = content[i + 1];
      if (state === 'code') {
        if (ch === '/' && next === '/') {
          state = 'line';
          i += 2;
          continue;
        }
        if (ch === '/' && next === '*') {
          state = 'block';
          i += 2;
          continue;
        }
        if (ch === "'") state = 'single';
        else if (ch === '"') state = 'double';
        else if (ch === '`') state = 'template';
        out += ch;
        i++;
        continue;
      }
      if (state === 'line') {
        if (ch === '\n') {
          state = 'code';
          out += ch;
        }
        i++;
        continue;
      }
      if (state === 'block') {
        if (ch === '*' && next === '/') {
          state = 'code';
          i += 2;
          continue;
        }
        if (ch === '\n') out += ch;
        i++;
        continue;
      }
      // 字符串态：原样保留（含转义）
      out += ch;
      if (ch === '\\') {
        out += next ?? '';
        i += 2;
        continue;
      }
      if (
        (state === 'single' && ch === "'") ||
        (state === 'double' && ch === '"') ||
        (state === 'template' && ch === '`')
      ) {
        state = 'code';
      }
      i++;
    }
    return out;
  }

  /** 解析 import 语句，提取跨模块依赖 */
  parseModuleImports(filePath: string): Set<string> {
    const content = this.stripComments(readFileSync(filePath, 'utf-8'));
    const imports = new Set<string>();

    // 匹配 @modules/xxx 形式
    const moduleRegex = /from\s+['"]@modules\/([^'"/]+)/g;
    let match: RegExpExecArray | null;
    while ((match = moduleRegex.exec(content)) !== null) {
      imports.add(match[1]);
    }

    // P5（2026-10-23）：内核物理独立为包后，`@openliri/kernel[/*]` 归模块 `core`
    // （内核根 `packages/kernel/src` 的路径首段即 `core`）。缺这一段会让内核依赖从
    // 分层检查里**静默消失**（489 桶 + 244 深路径），属 AR-3「门禁失焦」。
    // P0-3（2026-10-28）：二级目录已登记时解析为 `core/<sub>`，使 21 个内核子目录**可见**（AC-05）。
    const kernelRegex = /from\s+['"]@openliri\/kernel(?:\/([^'"]*))?['"]/g;
    while ((match = kernelRegex.exec(content)) !== null) {
      imports.add(this.kernelModuleName(match[1]));
    }

    // P5（2026-11-01）：infra 物理包 `@openliri/infra/<m>` 与内核同理 —— 不解析会让
    // 迁包模块（common/utils…）的依赖边**从分层图里消失**（R00-001 假绿，AR-3 同类）。
    const infraPkgRegex = /from\s+['"](@openliri\/infra\/[^'"]+)['"]/g;
    while ((match = infraPkgRegex.exec(content)) !== null) {
      const name = this.infraPackageModuleName(match[1]);
      if (name) imports.add(name);
    }

    // 匹配相对路径 import，解析目标模块
    const relImportRegex = /from\s+['"](\.[^'"]+)['"]/g;
    while ((match = relImportRegex.exec(content)) !== null) {
      const relPath = match[1];
      // 移除尾部文件名只取目录，保证 resolve 到目录
      const resolved = resolve(dirname(filePath), relPath);
      // 只解析 src 内的相对引用
      if (resolved.startsWith(this.srcPath)) {
        const targetModule = this.resolveModuleName(resolved);
        imports.add(targetModule);
      }
    }

    return imports;
  }

  /**
   * **值导入 / 再导出**目标模块（2026-10-01 R00-001 口径修正，用户裁定「甲」）。
   *
   * 与 `parseModuleImports` 的唯一差别：**排除** `import type … from` 与 `export type … from`
   * 的纯类型语句。依据（两条）：
   *   ① R00-001 的动机是防**运行时**紧耦合/循环（其 JSDoc：防循环依赖 + 模块实例须由 ModuleRegistry
   *      管生命周期）—— `import type` 编译后**完全擦除**，两者都不违反；
   *   ② 同仓 eslint 规则 `app/tools/eslint-plugin-module-registry/rules/no-direct-module-import.js`
   *      已**明确豁免** type-only（原文：「豁免 type-only import：类型导入无运行时依赖，不会导致循环依赖」）
   *      ⇒ 本处仅是对齐两条门禁的口径，**不放宽值导入判据**。
   *
   * 纯 type-only 的跨层引用**不计违规、不计豁免**，但由调用方**单独上报**（保持可见、不做成盲区）。
   */
  parseValueModuleImports(filePath: string): Set<string> {
    const content = this.stripComments(readFileSync(filePath, 'utf-8'));
    const imports = new Set<string>();

    /** 该 `from` 所属语句是否以 `import type` / `export type` 开头 */
    const isTypeStatement = (idx: number): boolean => {
      const upto = content.slice(0, idx);
      const candidates = [
        upto.lastIndexOf('\nimport'),
        upto.lastIndexOf('\nexport'),
      ].filter((n) => n >= 0);
      const start = candidates.length > 0 ? Math.max(...candidates) : 0;
      return /^\s*(import|export)\s+type\b/.test(content.slice(start, idx));
    };

    // 匹配 @modules/xxx 形式
    const moduleRegex = /from\s+['"]@modules\/([^'"/]+)/g;
    let match: RegExpExecArray | null;
    while ((match = moduleRegex.exec(content)) !== null) {
      if (isTypeStatement(match.index)) continue;
      imports.add(match[1]);
    }

    // P5：内核包名 ⇒ 模块 `core`（与 parseModuleImports 同口径；type-only 同样排除）
    // P0-3：已登记二级目录解析为 `core/<sub>`（与 parseModuleImports 一致）
    const kernelRegex = /from\s+['"]@openliri\/kernel(?:\/([^'"]*))?['"]/g;
    while ((match = kernelRegex.exec(content)) !== null) {
      if (isTypeStatement(match.index)) continue;
      imports.add(this.kernelModuleName(match[1]));
    }

    // P5：infra 物理包（同 parseModuleImports；type-only 同样排除）
    const infraPkgRegex = /from\s+['"](@openliri\/infra\/[^'"]+)['"]/g;
    while ((match = infraPkgRegex.exec(content)) !== null) {
      if (isTypeStatement(match.index)) continue;
      const name = this.infraPackageModuleName(match[1]);
      if (name) imports.add(name);
    }

    // 匹配相对路径 import，解析目标模块
    const relImportRegex = /from\s+['"](\.[^'"]+)['"]/g;
    while ((match = relImportRegex.exec(content)) !== null) {
      if (isTypeStatement(match.index)) continue;
      const resolved = resolve(dirname(filePath), match[1]);
      if (resolved.startsWith(this.srcPath)) {
        imports.add(this.resolveModuleName(resolved));
      }
    }

    return imports;
  }

  /**
   * R00-003（B 组治理）：解析文件中的**动态 / 延迟导入**目标模块 —— `import('…')` 与 `require('…')`。
   *
   * 为什么需要：`parseModuleImports` 只匹配 `from '…'` 形式 ⇒ 动态 `import('…')` 与 CommonJS
   * `require('…')` **完全不参与** R00-001 / R03-002，模块可借此"把依赖藏起来"（A 类盘点发现，
   * 见 .trae/specs/layer-inversion-a-class-inventory.md §3.6；`require` 盲区见 D-190②）。
   * 本方法只收集目标模块名 + 形态（kind）；**是否倒挂**由调用方用同一套 `allowedDependencies` 判定。
   *
   * 口径（P0-3 / issue #77 起）：**棘轮基线** —— 存量仅 warning 告警；新增/增长/过期按 error 阻断
   * （基线：`.trae/architecture/dynamic-cross-layer-baseline.json`，只降不升）。
   */
  parseDynamicImports(
    filePath: string
  ): Array<{ module: string; kind: 'import' | 'require' }> {
    // 同 parseModuleImports：剥离注释，避免"注释里复写 import()/require()"造成 R00-003 假阳性（D-190）。
    const content = this.stripComments(readFileSync(filePath, 'utf-8'));
    const seen = new Set<string>();
    const imports: Array<{ module: string; kind: 'import' | 'require' }> = [];

    // 统一按「别名 / 相对路径 / 裸包」分类；裸包（第三方依赖）与其它形式跳过
    const collect = (spec: string, kind: 'import' | 'require'): void => {
      let moduleName: string | null = null;
      const aliasMatch = /^@modules\/([^'"/]+)/.exec(spec);
      if (aliasMatch) {
        moduleName = aliasMatch[1];
      } else if (
        spec === '@openliri/kernel' ||
        spec.startsWith('@openliri/kernel/')
      ) {
        // P5：内核包名 ⇒ 模块 `core`（同 parseModuleImports 的口径）
        // P0-3：已登记二级目录解析为 `core/<sub>`（AC-05 子目录可见）
        moduleName = this.kernelModuleName(
          spec.slice('@openliri/kernel'.length).replace(/^\//, '')
        );
      } else if (spec.startsWith('@openliri/infra/')) {
        // P5：infra 物理包（同 parseModuleImports 口径）
        moduleName = this.infraPackageModuleName(spec);
      } else if (spec.startsWith('.')) {
        const resolved = resolve(dirname(filePath), spec);
        if (resolved.startsWith(this.srcPath)) {
          moduleName = this.resolveModuleName(resolved);
        }
      }
      if (!moduleName) return;
      const key = `${kind}:${moduleName}`;
      if (seen.has(key)) return;
      seen.add(key);
      imports.push({ module: moduleName, kind });
    };

    // 统一捕获 import('…') 与 require('…') 的说明符（D-190②）
    const dynRegex = /\b(import|require)\(\s*['"]([^'"]+)['"]/g;
    let match: RegExpExecArray | null;
    while ((match = dynRegex.exec(content)) !== null) {
      collect(match[2], match[1] as 'import' | 'require');
    }

    return imports;
  }

  /** R00-001: 检查分层合规 */
  async checkLayerCompliance(): Promise<void> {
    await this.loadLayerMapping();
    if (this.moduleToLayer.size === 0) return;

    await this.loadLayerExceptions();

    console.log('\n运行分层合规检查 (R00-001)...');
    let checked = 0;
    let violationCount = 0;
    let exemptedCount = 0;
    /**
     * R00-002（2026-09-28，D-3「防盲区复发」）：**未在分层映射中的顶层目录**。
     *
     * 此前 `if (!srcLayer) continue;` 是**静默**跳过 ⇒ 实测 `app/src` 有 **19 个顶层目录**
     * （含整个 `infrastructure/` HTTP 层与 `runtime/`）**从未参与分层检查**，而门禁仍报"违规 0"。
     * 改为**显式登记并报 warning**（不阻断提交）⇒ 盲区一旦新增/存续即被看见。
     * 消除方式：在 `scripts/modules-to-layers.json` 的 `modules` 里补齐该目录的层归属。
     */
    const unmappedModules = new Set<string>();

    /**
     * R00-003（B 组治理）：**动态 `import('…')` 造成的跨层引用**。
     *
     * 口径（P0-3 / issue #77 起）：存量基线内仅 warning 告警；新增/增长/过期按 error 阻断
     * （见 main() 中 evaluateDynamicCrossLayer；基线只降不升）。
     */
    const dynamicCrossLayerRefs = this.dynamicCrossLayerRefs;

    /**
     * R00-001 口径修正（2026-10-01，用户裁定「甲」）：**纯 type-only** 的跨层引用。
     *
     * 与 `dynamicCrossLayerRefs` 同定位 —— **仅上报、不计违规/已豁免**。目的：把"不构成运行时倒挂"
     * 的类型引用从账上摘掉（与同仓 eslint 规则 type-only 豁免同口径，见 `parseValueModuleImports`），
     * 同时**保持可见**（不使其成为检查盲区）。
     */
    const typeOnlyCrossLayerRefs: Array<{
      file: string;
      srcModule: string;
      srcLayer: string;
      tgtModule: string;
      tgtLayer: string;
    }> = [];

    for (const file of this.allFiles) {
      // 2026-10-01 口径统一（用户裁定）：测试文件与 R03-002 **同口径跳过** ——
      // R00-001（分层）与 R00-003（动态跨层）此前不跳，导致同一门禁内口径不一致
      // （实证：`runtime/api/__tests__/CoreAPIImpl.chatStream.test.ts` 曾被计入 `runtime -> chat`）。
      // 口径依据见 `TEST_FILE_EXCLUSIONS` 的 JSDoc。
      if (TEST_FILE_EXCLUSIONS.some((e) => file.includes(e))) continue;

      const srcModule = this.resolveModuleName(file);
      const srcLayer = this.moduleToLayer.get(srcModule);
      if (!srcLayer) {
        unmappedModules.add(srcModule);
        continue;
      }

      const allowedLayers = this.allowedDeps[srcLayer] || [];
      const targetModules = this.parseModuleImports(file);
      // 2026-10-01 R00-001 口径修正（用户裁定「甲」）：**值导入/再导出**目标模块集合。
      // 不在其中的目标模块 ⇒ 该 (file × module) 对为**纯 type-only** ⇒ 不计违规、不计豁免（仅上报）。
      const valueTargetModules = this.parseValueModuleImports(file);

      for (const tgtModule of targetModules) {
        if (tgtModule === srcModule) continue;
        const tgtLayer = this.moduleToLayer.get(tgtModule);
        if (!tgtLayer) continue;
        if (allowedLayers.includes(tgtLayer)) continue;

        // 纯 type-only ⇒ 不构成**运行时**跨层倒挂 ⇒ 从账上摘掉（仅上报，见上方声明）
        if (!valueTargetModules.has(tgtModule)) {
          typeOnlyCrossLayerRefs.push({
            file: relative(this.srcPath, file),
            srcModule,
            srcLayer,
            tgtModule,
            tgtLayer,
          });
          continue;
        }

        // 检查是否被例外豁免
        if (this.isException('R00-001', srcModule, tgtModule)) {
          exemptedCount++;
          continue;
        }

        // 真正的跨层违规
        // R5（2026-10-09，第九轮审查 §3.4 门禁自证）：**severity 由 `warning` 提升为 `error`**。
        // 根因：规则 **R06-008 [MUST]**（`.trae/rules/architecture-compliance.md:396-413`）声明
        // "违反即拒绝"，而实现为 warning ⇒ `main()` 只按 error 计数 ⇒ **分层门禁实际从不阻断**
        // （跨层倒挂可静默合入；R5 自证夹具实测 exit 0）。同仓 R03-002 的 2026-10-03 注释亦称
        // "与 R00-001（分层）同级阻断" ⇒ 提升即为**回归声明语义**，非新增约束。
        // 提升时实测本规则违规 **0**（`分层检查完成: 检查 3914 个文件 | 违规 0`）⇒ **零回归**。
        this.violations.push({
          ruleId: 'R00-001',
          severity: 'error',
          file: relative(process.cwd(), file),
          message: `分层违规: ${srcModule} (${srcLayer}) → ${tgtModule} (${tgtLayer})`,
          suggestion: `[${srcLayer}] 允许依赖: ${allowedLayers.join(', ')}，但当前依赖了 [${tgtLayer}] 的 ${tgtModule}`,
        });
        violationCount++;
      }

      // R00-003：动态 / 延迟导入（import() / require()）的跨层引用（仅收集，不计数）
      for (const dyn of this.parseDynamicImports(file)) {
        if (dyn.module === srcModule) continue;
        const dynLayer = this.moduleToLayer.get(dyn.module);
        if (!dynLayer) continue;
        if (allowedLayers.includes(dynLayer)) continue;
        dynamicCrossLayerRefs.push({
          file: relative(process.cwd(), file),
          srcModule,
          srcLayer,
          tgtModule: dyn.module,
          tgtLayer: dynLayer,
          kind: dyn.kind,
        });
      }
      checked++;
    }
    console.log(
      `分层检查完成: 检查 ${checked} 个文件 | 违规 ${violationCount} | 已豁免 ${exemptedCount}${
        unmappedModules.size > 0
          ? ` | 未映射目录 ${unmappedModules.size} 个`
          : ''
      }${
        typeOnlyCrossLayerRefs.length > 0
          ? ` | type-only 跨层引用 ${typeOnlyCrossLayerRefs.length} 处（R00-001 口径修正，仅上报）`
          : ''
      }${
        dynamicCrossLayerRefs.length > 0
          ? ` | 动态跨层引用 ${dynamicCrossLayerRefs.length} 处（R00-003，棘轮）`
          : ''
      }`
    );

    // R00-002：未映射目录（其文件**不参与**分层检查）—— warning 级、不阻断提交
    if (unmappedModules.size > 0) {
      const list = [...unmappedModules].sort();
      this.violations.push({
        ruleId: 'R00-002',
        severity: 'warning',
        file: 'scripts/modules-to-layers.json',
        message: `${list.length} 个顶层目录未登记分层映射 ⇒ 其文件**不参与**分层检查（门禁盲区）：${list.join(', ')}`,
        suggestion:
          '在 scripts/modules-to-layers.json 的 modules 中为每个目录补 { "layer": ... }（按职责选 entry/ui/app/service/infra/core），补齐后本条自动消失',
      });
    }

    // R00-003 的输出与棘轮比较在 main() 汇总所有扫描根后统一执行
    // （见 evaluateDynamicCrossLayer；避免每个 root 各自比较导致基线口径分裂）。
  }

  // ============ P1 新增检查（AR/GR 规则） ============

  /** R06-009-1: 检查文件行数下限（碎片归集） */
  async checkFileSizeLower(): Promise<void> {
    // 2026-08-29 治理：100 行下限对小文件文化是无效启发式（单函数/单常量/单组件均合理），
    // 1) 下限调至 40 行，仅报"真·极小文件"
    // 2) 目录级碎片检测：同目录微文件 <3 个 → 非碎片（孤立/少量小文件合理），不报
    const MIN_LINES = 40;
    // 排除模式：类型定义、barrel、测试、.d.ts、配置文件
    const excludePatterns = [
      /[\\/]types\.ts$/,
      /[\\/]index\.ts$/,
      /[\\/]constants\.ts$/,
      /\.d\.ts$/,
      /\.test\.ts$/,
      /\.test\.tsx$/,
      /[\\/]__tests__[\\/]/,
      /[\\/]__mocks__[\\/]/,
      /[\\/]config-schema\.ts$/,
      /[\\/]schemas\.ts$/,
      // 排除已知合理的微文件
      /[\\/]commands[\\/]builtin[\\/]/, // 命令声明待 P2 归集
      /[\\/]channels[\\/].*[\\/]config-schema\.ts$/,
      // 协议库（acp）与类型中心目录：模块化/类型独立成文件，非碎片
      /[\\/]acp[\\/]/,
      /[\\/]types[\\/]/,
    ];

    let checked = 0;
    const candidates: Array<{ relPath: string; lines: number; dir: string }> =
      [];
    for (const file of this.allFiles) {
      const relPath = relative(process.cwd(), file);
      if (excludePatterns.some((p) => p.test(relPath))) continue;
      if (this.isTinyFileExempt(relPath)) continue;

      const content = readFileSync(file, 'utf-8');
      const lines = content.split('\n').length;

      // 豁免（2026-08-29）：100 行下限对单一职责小文件是无效启发式
      // 1) re-export 桶/兼容层（export * from / export { } from）→ 合法
      const hasReexport =
        /export\s*\{[\s\S]*?\}\s*from|export\s*\*\s*from/.test(content);
      const hasDefault = /export\s+default/.test(content);
      // 值导出（function/const/class）计数——单值导出 = 单一职责，内聚非碎片
      const valueExports = (
        content.match(
          /export\s+(?:async\s+)?(?:function|const|class)\s+(\w+)/g
        ) || []
      ).length;
      if (hasReexport) continue;
      if (valueExports === 1) continue;
      if (hasDefault && valueExports <= 1) continue;
      // 2) 常量目录（按主题分文件合理，如 constants/keys.ts）
      if (/[\\/]constants[\\/]/.test(relPath)) continue;
      // 2.1) 通道目录（架构要求每通道独立实现文件）与 ink UI 库（自研组件库一组件一文件）
      if (/[\\/]channels[\\/]/.test(relPath) || /[\\/]ink[\\/]/.test(relPath))
        continue;
      // 3) 组件/prompt/UI 文件（.tsx 一文件一组件；prompt.ts 提示词模板）
      if (/\.tsx$/.test(relPath) || /[\\/]prompt\.ts$/.test(relPath)) continue;

      if (lines < MIN_LINES) {
        candidates.push({ relPath, lines, dir: dirname(relPath) });
      }
      checked++;
    }

    // 目录级过滤：同目录微文件 <3 个 → 非碎片（孤立/少量小文件合理）
    const dirCount = new Map<string, number>();
    for (const c of candidates)
      dirCount.set(c.dir, (dirCount.get(c.dir) ?? 0) + 1);

    let fragmentCount = 0;
    for (const c of candidates) {
      if ((dirCount.get(c.dir) ?? 0) < 3) continue;
      this.violations.push({
        ruleId: 'R06-009-1',
        severity: 'warning',
        file: c.relPath,
        message: `文件仅 ${c.lines} 行，低于 ${MIN_LINES} 行下限，建议合并到相关文件（同目录 ${dirCount.get(c.dir)} 个微文件）`,
        suggestion:
          '检查是否可以合并到同领域的大文件，或与其他小文件聚合为数据驱动模块',
      });
      fragmentCount++;
    }
    console.log(
      `文件下限检查完成: 检查 ${checked} 个文件 | 碎片 ${fragmentCount}`
    );
  }

  /** R06-006-2: 检查僵尸薄转发方法 */
  async checkZombieForward(): Promise<void> {
    let zombieCount = 0;

    for (const file of this.allFiles) {
      const content = readFileSync(file, 'utf-8');
      const relPath = relative(process.cwd(), file);

      // 收集本文件 import 的符号名（import { x, y } / import x），
      // 用于排除 "return 外部函数(...)" 的正常实现（非薄转发）
      const importedNames = new Set<string>();
      for (const im of content.matchAll(
        /import\s+(?:type\s+)?\{([^}]+)\}\s+from/g
      )) {
        for (const part of im[1].split(',')) {
          const raw = part.trim();
          if (!raw) continue;
          // 取本文件实际使用的名字（import { x as y } → y）
          importedNames.add(
            raw.includes(' as ') ? raw.split(/\s+as\s+/)[1].trim() : raw
          );
        }
      }
      for (const im of content.matchAll(
        /import\s+(?:type\s+)?(\w+)\s+from\s/g
      )) {
        if (im[1] && im[1] !== 'type') importedNames.add(im[1]);
      }

      // 收集本文件顶层 export 的函数/const（return 转发到它们是公开 API 包装，非薄转发）
      const localExports = new Set<string>();
      for (const ex of content.matchAll(
        /export\s+(?:async\s+)?function\s+(\w+)/g
      ))
        localExports.add(ex[1]);
      for (const ex of content.matchAll(/export\s+const\s+(\w+)\s*=/g))
        localExports.add(ex[1]);

      // 查找方法签名，然后检查方法体是否只有一行 return
      // 匹配: private/public/protected/async methodName(...) ... {
      const methodRegex =
        /(?:private|public|protected|async|\s)+(?:static\s+)?(\w+)\s*\([^)]*\)[^{]*\{/g;
      let match;
      // 使用 while 循环检查每个匹配
      const contentCopy = content;
      const methodRegexGlobal = new RegExp(methodRegex.source, 'g');
      while ((match = methodRegexGlobal.exec(contentCopy)) !== null) {
        const methodName = match[1];
        // 过滤保留字，排除 if/for/while 等控制流语句被误判为方法
        if (RESERVED_WORDS.has(methodName)) continue;

        // 方法名是 import 符号且本文件无同名定义（export）→ import 绑定被误当方法
        if (importedNames.has(methodName) && !localExports.has(methodName))
          continue;
        // 顶层 export 函数/const（公开 API，可能被其他模块引用）→ 非薄转发
        if (localExports.has(methodName)) continue;
        // 编译产物（含 $[N] = 临时变量，如 Babel/SWC 输出）→ 跳过整文件
        if (/\$\[\d+\]\s*=/.test(content)) continue;

        // R06-006-2 误报修复（2026-08-29）：区分真实方法声明 vs 调用/参数/赋值/getter
        // 1) 匹配位置所在行为注释 → 跳过
        const lineStart = contentCopy.lastIndexOf('\n', match.index - 1) + 1;
        const linePrefix = contentCopy
          .slice(lineStart, match.index)
          .trimStart();
        if (
          linePrefix.startsWith('//') ||
          linePrefix.startsWith('*') ||
          linePrefix.startsWith('/*')
        )
          continue;
        // 2) 前一个单词为 return/const/get/set/new 等 → 非方法声明（调用/赋值/getter）
        const prefixText = contentCopy.slice(0, match.index);
        const prevWord = (prefixText.match(/([A-Za-z_$][\w$]*)\s*$/) || [])[1];
        const callPrefixWords = new Set([
          'return',
          'const',
          'let',
          'var',
          'await',
          'typeof',
          'new',
          'delete',
          'void',
          'throw',
          'get',
          'set',
          'if',
          'else',
          'for',
          'while',
          'do',
          'switch',
          'case',
          'catch',
          'finally',
          'yield',
          'in',
          'of',
        ]);
        if (prevWord && callPrefixWords.has(prevWord)) continue;
        // 3) 前一个非空白字符为 = ( , ! ? : ; 等 → 调用/参数/赋值
        const prevChar = prefixText.trimEnd().slice(-1);
        if (
          [
            '=',
            '(',
            ',',
            '!',
            '?',
            ':',
            ';',
            '&',
            '|',
            '+',
            '-',
            '*',
            '/',
            '%',
            '<',
            '>',
            '[',
            ']',
          ].includes(prevChar)
        )
          continue;

        // 方法在本文件内被调用（出现 ≥2 次：定义 1 + 调用 ≥1）→ 活跃，非僵尸薄转发
        const nameOccurrences = (
          content.match(new RegExp(`\\b${methodName}\\s*\\(`, 'g')) || []
        ).length;
        if (nameOccurrences > 1) continue;
        const bodyStart = match.index + match[0].length;
        const bodyMatch = contentCopy.slice(bodyStart);

        // 找到匹配的 }
        let depth = 1;
        let bodyEnd = 0;
        for (let i = 0; i < bodyMatch.length && depth > 0; i++) {
          if (bodyMatch[i] === '{') depth++;
          else if (bodyMatch[i] === '}') {
            depth--;
            if (depth === 0) bodyEnd = i;
          }
        }
        if (bodyEnd === 0) continue;

        const body = bodyMatch.slice(0, bodyEnd).trim();
        const bodyLines = body.split('\n').filter((l) => l.trim() !== '');

        // 僵尸方法：方法体仅一行 return xxx() 且无其他逻辑
        if (bodyLines.length === 1) {
          const singleLine = bodyLines[0].trim();
          const retTarget = /^return\s+(\w+)\(/.exec(singleLine);
          if (
            retTarget &&
            !singleLine.includes('if') &&
            !singleLine.includes('try') &&
            !singleLine.includes('await')
          ) {
            // 排除合理的一行方法：
            // 1) return 目标是本文件 import 的符号（外部库/其他模块函数，属正常实现而非薄转发）
            if (importedNames.has(retTarget[1])) continue;
            // 2) return 目标是本文件顶层 export 的符号（公开 API 内部复用，如 semver gt→compare）
            if (localExports.has(retTarget[1])) continue;
            // 3) 其余保留为疑似薄转发
            this.violations.push({
              ruleId: 'R06-006-2',
              severity: 'warning',
              file: relPath,
              message: `方法 "${methodName}" 疑似僵尸薄转发（仅一行 return 调用）`,
              suggestion:
                '确认调用方是否已全部迁移，若已迁移则删除此方法。禁止新增此类方法',
            });
            zombieCount++;
          }
        }
      }
    }
    console.log(`僵尸转发检查完成: 疑似僵尸方法 ${zombieCount}`);
  }

  /** R06-010: 检查桶文件超限 */
  async checkBarrelOverflow(): Promise<void> {
    const MAX_BARREL_EXPORTS = 20;

    let barrelCount = 0;
    let overflowCount = 0;

    for (const file of this.allFiles) {
      const relPath = relative(process.cwd(), file);
      const baseName = relPath.split(/[\\/]/).pop() || '';

      // 只检查 index.ts
      if (baseName !== 'index.ts') continue;

      const content = readFileSync(file, 'utf-8');
      const lines = content.split('\n').filter((l) => l.trim() !== '');

      // 判断是否为纯 barrel 文件（仅含 export/re-export）
      const nonExportLines = lines.filter((l) => {
        const trimmed = l.trim();
        return (
          trimmed !== '' &&
          !trimmed.startsWith('//') &&
          !trimmed.startsWith('/*') &&
          !trimmed.startsWith('*') &&
          !trimmed.startsWith('export') &&
          !trimmed.startsWith('}')
        );
      });

      // 如果有非 export 的代码，不是纯 barrel
      if (nonExportLines.length > 0) continue;

      const exportCount = lines.filter((l) =>
        l.trim().startsWith('export')
      ).length;

      if (exportCount > MAX_BARREL_EXPORTS) {
        // R06-010 豁免：已登记 barrelExceptions 的 barrel 不报
        if (this.isBarrelExempt(relPath)) continue;
        this.violations.push({
          ruleId: 'R06-010',
          severity: 'warning',
          file: relPath,
          message: `Barrel 文件包含 ${exportCount} 个 export，超过 ${MAX_BARREL_EXPORTS} 上限`,
          suggestion: '考虑拆分为按子域分组的 barrel 文件，或减少非必要暴露',
        });
        overflowCount++;
      }
      barrelCount++;
    }
    console.log(
      `桶文件检查完成: ${barrelCount} 个 barrel | 超限 ${overflowCount}`
    );
  }

  /** R06-009-2: 检查已知重复实现 */
  async checkDuplicateImplement(): Promise<void> {
    // 已知重复实现对（来自架构暴胀分析）。
    // 2026-08-09 处置记录：
    // - session-identifiers ↔ session-identity：已归集合并（session-identifiers.ts 已删除）
    // - audioNormalizer ↔ audioFormatConverter：ffmpeg 探测已去重（复用 isFFmpegAvailable）
    // - audioUtils ↔ audioLevelMeter：确认为误报（/32768 为 PCM16 标准归一化，职责不同）
    // 全部处置完毕，保留空列表作为防复发机制。新增重复实现对时在此登记。
    const knownDuplicates: Array<{ files: string[]; description: string }> = [];

    let foundCount = 0;
    for (const dup of knownDuplicates) {
      const found: string[] = [];
      for (const file of this.allFiles) {
        const baseName = file.split(/[\\/]/).pop() || '';
        if (dup.files.includes(baseName)) {
          found.push(relative(process.cwd(), file));
        }
      }
      if (found.length >= 2) {
        for (const f of found) {
          this.violations.push({
            ruleId: 'R06-009-2',
            severity: 'warning',
            file: f,
            message: `已知重复实现: ${dup.description}`,
            suggestion: `合并到单一实现，删除重复文件。关联文件: ${found.join(', ')}`,
          });
        }
        foundCount++;
      }
    }
    console.log(`重复实现检查完成: ${foundCount} 组已知重复`);
  }

  /** R06-009-2: 检查 commands/builtin 微文件碎片 */
  async checkCommandFragments(): Promise<void> {
    const commandsDir = join(this.srcPath, 'commands', 'builtin');
    if (!existsSync(commandsDir)) {
      console.log('命令碎片检查: commands/builtin 目录不存在，跳过');
      return;
    }

    const entries = readdirSyncFull(commandsDir);
    let microFileCount = 0;
    let totalFiles = 0;

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const indexPath = join(commandsDir, entry.name, 'index.ts');
      if (!existsSync(indexPath)) continue;

      const content = readFileSync(indexPath, 'utf-8');
      const lines = content.split('\n').length;

      totalFiles++;
      if (lines < 50) {
        microFileCount++;
      }
    }

    if (microFileCount > 50) {
      this.violations.push({
        ruleId: 'R06-009-2',
        severity: 'warning',
        file: `commands/builtin/`,
        message: `commands/builtin 下 ${microFileCount}/${totalFiles} 个命令声明文件 < 50 行，存在碎片化`,
        suggestion: `建议归集为 1 个 command-registry.ts 数据表（${microFileCount} 个命令声明 → 1 个数据驱动文件），删除 license 头重复`,
      });
    }
    console.log(
      `命令碎片检查完成: ${totalFiles} 个命令 | 微文件 ${microFileCount}`
    );
  }

  /** R07-003: 检查薄桶（re-export ≤2 符号的 index.ts，碎片归集防回潮） */
  async checkThinBarrels(): Promise<void> {
    // 与 checkBarrelFiles 一致的模块入口豁免（模块公共 API 边界）
    const allowedModuleDirs = [
      'src\\agent\\',
      'src\\ai\\',
      'src\\bridge\\',
      'src\\channels\\',
      'src\\cli\\',
      'src\\commands\\',
      'src\\common\\',
      'src\\components\\',
      'src\\config\\',
      'src\\constants\\',
      'src\\context\\',
      'src\\core\\',
      'src\\diagnostics\\',
      // P1（2026-10-28）：内核去 I/O 的落点（infra · zone: runtime-host），模块公共 API 边界
      'src\\runtimeHost\\',
      // P1（2026-10-28）：外部技术适配层（infra · zone: storage），模块公共 API 边界
      'src\\external\\',
      // P1（2026-10-28）：环境解析层（infra · zone: environment），模块公共 API 边界
      'src\\environment\\',
      // P2（2026-10-28）：任务模式语义（app/query 内聚子目录，P2 从内核迁入）
      'src\\query\\patterns\\',
      // P2（2026-10-28）：身份化存储策略（infra/security 内聚子目录，P2 从内核迁入）
      'src\\security\\identity\\',
      'src\\error\\',
      'src\\hooks\\',
      'src\\infrastructure\\',
      'src\\ink\\',
      'src\\knowledge\\',
      'src\\media\\',
      'src\\memory\\',
      'src\\monitoring\\',
      'src\\oauth\\',
      'src\\plugin-sdk\\',
      'src\\plugins\\',
      'src\\promptSuggestion\\',
      'src\\sandbox\\',
      'src\\services\\',
      'src\\session\\',
      'src\\skills\\',
      'src\\state\\',
      'src\\tasks\\',
      'src\\testing\\',
      'src\\tools\\',
      'src\\tokenBudget\\',
      'src\\trace-recording\\',
      'src\\ui\\',
      'src\\utils\\',
    ];
    const MAX_REEXPORT_SYMBOLS = 2;

    let thinCount = 0;
    const thinFiles: string[] = [];
    for (const file of this.allFiles) {
      const basename = file.split(/[/\\]/).pop() || '';
      if (basename !== 'index.ts' && basename !== 'index.tsx') continue;
      // KB-LINT-RELPATH（2026-08-29）：relFile 归一化为 src 相对路径（同 checkBarrelFiles）——
      // 仓库根运行时避免 'app\\' 前缀导致模块入口豁免失效
      // 2026-11-12：归一与匹配统一走 `lib/srcRelPath`（原实现写死 `\`，POSIX 下豁免全失效）
      const relFile = toSrcRelativePosix(relative(process.cwd(), file));
      if (matchesModuleEntryDir(relFile, allowedModuleDirs)) continue;

      const content = readFileSync(file, 'utf-8');
      // 纯 re-export 桶判定（与 checkBarrelFiles 相同逻辑）
      const lines = content
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
      const nonReExportLines = lines.filter((l) => {
        const t = l.replace(/\/\/.*$/, '').trim();
        if (t.length === 0) return false;
        if (t.startsWith('//') || t.startsWith('/*') || t.startsWith('*'))
          return false;
        if (/^export\s+(type\s+)?\{\s*\}/.test(t)) return false;
        if (/^export\s+(type\s+)?\*?\s*\{.*\}\s*from\s/.test(t)) return false;
        if (/^export\s+\*\s+from\s/.test(t)) return false;
        return true;
      });
      if (nonReExportLines.length > 0) continue;
      // star 聚合（export * from）无法数符号，视为合法模块聚合跳过（R07-003 仅针对 named ≤2 薄桶）
      if (/export\s*\*\s*from/.test(content)) continue;

      // 统计 named re-export 符号数（star 无法数符号，视为合法聚合跳过）
      let symbolCount = 0;
      for (const m of content.matchAll(
        /export\s+(?:type\s+)?\{([^}]*)\}\s*from/g
      )) {
        symbolCount += m[1]
          .split(',')
          .filter((s) => s.trim().length > 0).length;
      }
      if (symbolCount > MAX_REEXPORT_SYMBOLS) continue;

      thinCount++;
      thinFiles.push(relFile);
    }

    if (thinCount > 0) {
      this.violations.push({
        ruleId: 'R07-003',
        severity: 'warning',
        file: thinFiles[0],
        message: `存在 ${thinCount} 个薄桶（re-export ≤${MAX_REEXPORT_SYMBOLS} 符号）`,
        suggestion: `薄桶应按 R07-003 删除并将引用改指实现文件\n  受影响文件:\n${thinFiles
          .slice(0, 10)
          .map((f) => `    - ${f}`)
          .join(
            '\n'
          )}${thinFiles.length > 10 ? `\n    ... 及其他 ${thinFiles.length - 10} 个` : ''}`,
      });
    }
    console.log(
      `\n[薄桶检查 R07-003] 发现 ${thinCount} 个薄桶（re-export ≤${MAX_REEXPORT_SYMBOLS} 符号）`
    );
  }

  /** R07-001: 检查 <10 行的微小源码文件（碎片化防回潮） */
  async checkTinyFiles(): Promise<void> {
    const MIN_LINES = 10;
    const excludePatterns = [
      /\.d\.ts$/,
      /\.test\.ts$/,
      /\.test\.tsx$/,
      /[\\/]__tests__[\\/]/,
      /[\\/]__mocks__[\\/]/,
      /[\\/]index\.ts$/, // barrel 由 R07-003 单独治理
      /[\\/]ink[\\/]/, // ink 为本地化第三方库，保持库内文件结构
    ];
    // 纯 re-export 桶豁免：内容全部为 `export ... from '...'` 的文件交由 R07-003 治理
    const reExportRe = /^export\s+(?:type\s+|default\s+)?[^;]*\s+from\s+['"]/;

    let tinyCount = 0;
    const tinyFiles: string[] = [];
    for (const file of this.allFiles) {
      const relPath = relative(process.cwd(), file);
      if (excludePatterns.some((p) => p.test(relPath))) continue;
      if (this.isTinyFileExempt(relPath)) continue;
      const content = readFileSync(file, 'utf-8');
      // 2026-12-27 R07-001 误报修复：先剥离块注释/行注释，再判断是否纯 re-export。
      // 兼容 shim 常写成 `*/ export * from '...'`（注释结束符与导出同行），旧逻辑按行
      // 以 `*` 开头过滤会让 codeLines 为空，从而漏掉“纯 re-export 豁免”。
      const codeWithoutComments = content
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
      const codeLines = codeWithoutComments
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith('//#'));
      if (codeLines.length > 0 && codeLines.every((l) => reExportRe.test(l)))
        continue;
      const lines = content.split('\n').length;
      if (lines < MIN_LINES) {
        tinyCount++;
        tinyFiles.push(relPath);
      }
    }

    if (tinyCount > 0) {
      this.violations.push({
        ruleId: 'R07-001',
        severity: 'warning',
        file: tinyFiles[0],
        message: `存在 ${tinyCount} 个 <${MIN_LINES} 行微小源码文件`,
        suggestion: `微小文件应按 R07-001 归并到同域模块\n  受影响文件:\n${tinyFiles
          .slice(0, 10)
          .map((f) => `    - ${f}`)
          .join(
            '\n'
          )}${tinyFiles.length > 10 ? `\n    ... 及其他 ${tinyFiles.length - 10} 个` : ''}`,
      });
    }
    console.log(
      `[微小文件检查 R07-001] 发现 ${tinyCount} 个 <${MIN_LINES} 行文件`
    );
  }

  /**
   * R07-004: 检查仓库工作区内是否残留**参考副本**目录（`REF/` 等）。
   *
   * 依据（2026-09-28 实测）：`REF/` 含 **82,168 文件 / 2,659 MB**，`git ls-files REF` = **0**
   * （`.gitignore` 已有 `REF/*`）。它本身不入库，但**会污染人工统计口径** —— 当时把其中
   * 5,159 个 `.rs` 当成 Liri 自身代码（真值 **21** 个），得出完全相反的结论
   * （"Rust 193 万行" vs 真实 3,919 行）。对应架构原则「**单一事实源**」：参考副本不是本仓事实。
   *
   * 等级 **warning（不阻断提交）**：物理搬迁需用户择机执行（目录可能被 IDE/索引器占用，
   * `rename` 会被拒），处置与口径约定见 `dev_docs/20260928/liri-upgrade-plan-20260928.md` §1。
   */
  async checkWorkspaceHygiene(): Promise<void> {
    const repoRoot = resolve(__dirname, '..');
    const referenceDirs = ['REF', 'codex-main'];
    const found: string[] = [];
    for (const name of referenceDirs) {
      if (existsSync(resolve(repoRoot, name))) found.push(name);
    }

    if (found.length > 0) {
      this.violations.push({
        ruleId: 'R07-004',
        severity: 'warning',
        file: found[0],
        message: `仓库工作区存在参考副本目录：${found.join('、')}（未入库，但会污染统计口径）`,
        suggestion:
          '按「单一事实源」把参考副本移出仓库（同卷 Directory.Move 即秒级完成）；搬迁前任何人工统计/脚本必须排除这些目录，见 dev_docs/20260928/liri-upgrade-plan-20260928.md §1',
      });
    }

    console.log(
      `[工作区参考副本检查 R07-004] 发现 ${found.length} 个参考副本目录${
        found.length > 0 ? `：${found.join('、')}` : ''
      }`
    );
  }

  /**
   * R15-001: 检查「**零消费者的 `*OutputSchema` 定义**」—— 工具出参契约不得"只定义、不接线"。
   *
   * 依据（2026-09-29 T6 核查）：`app/src/tools/<各工具>/schemas.ts` 曾定义 **45 个** `*OutputSchema`，
   * 其中 **44 个零消费者** —— 既未接线到 `Tool.outputSchema`，也**全仓无任何 import**。
   * 它们是"看着像出口契约、实则无人消费"的**死代码**，正是 T4 那类"错层误接"的来源
   * （接错会每次调用误报）。同批处置结论：**21 接线 / 23 删除 / 1 转另案**，
   * 见 `.trae/specs/tool-output-schema-layer-audit.md`（T6 分类结果 / 收口结论）。
   *
   * 判据：`export const <X>OutputSchema` 若**全仓出现次数 === 1**（即只剩定义那一行）
   * ⇒ **warning**（提示"要么接线、要么删除"）。**不阻断提交**。
   *
   * ⚠️ **已知局限（如实）**：① **同名重复定义会互相掩盖** —— 判据按"全仓总出现次数"计、**不做符号解析**，
   * 故同名多份定义会互相"供血"。**真实案例**：`TaskStopOutputSchema` 曾同时定义在 `TaskTool/` 与
   * `TaskStopTool/`，后者即便孤立也抓不到（该孤儿侧已于 2026-09-29 按台账 D-9 删除 ⇒ **案例消失，风险仍在**）；
   * ② 注释/文档字符串里的同名言及、③ `import` 而未被使用，都会被计为引用 ⇒ 只会**漏报**，**不会误报**
   * （③ 另由 eslint / tsc 的未使用变量规则兜住）。
   */
  async checkOrphanOutputSchemas(): Promise<void> {
    const repoRoot = resolve(__dirname, '..');
    // P4（2026-11-01）：按**本实例的扫描根**取源码，而非写死 `app/src` ——
    // 否则每个扫描根实例都会重复扫一遍 app，同一孤儿会报 2–3 次（假象），
    // 且内核 / infra 包内的 `*OutputSchema` 从未被检查。
    const appSrc = this.srcPath;
    const DEF_RE = /export\s+const\s+([A-Za-z_$][\w$]*OutputSchema)\b/;
    const USAGE_RE = /\b[A-Za-z_$][\w$]*OutputSchema\b/g;

    // 第 1 遍：收集定义（只记名字与文件，不驻留全文，避免大内存）
    const files = collectTsFiles(appSrc);
    const defs: Array<{ name: string; file: string }> = [];
    for (const file of files) {
      let text: string;
      try {
        text = readFileSync(file, 'utf-8');
      } catch {
        continue;
      }
      for (const line of text.split(/\r?\n/)) {
        const m = DEF_RE.exec(line);
        if (m) defs.push({ name: m[1], file });
      }
    }
    if (defs.length === 0) {
      console.log(
        '[出参 schema 消费者检查 R15-001] 未发现任何 *OutputSchema 定义'
      );
      return;
    }

    // 第 2 遍：统计全仓出现次数（含定义行本身；注释中的言及也会被计入 ⇒ 只会漏报）
    const defNames = new Set(defs.map((d) => d.name));
    const occurrences = new Map<string, number>();
    for (const file of files) {
      let text: string;
      try {
        text = readFileSync(file, 'utf-8');
      } catch {
        continue;
      }
      for (const m of text.matchAll(USAGE_RE)) {
        if (!defNames.has(m[0])) continue;
        occurrences.set(m[0], (occurrences.get(m[0]) ?? 0) + 1);
      }
    }

    const orphans = defs.filter((d) => (occurrences.get(d.name) ?? 0) <= 1);

    for (const o of orphans) {
      this.violations.push({
        ruleId: 'R15-001',
        severity: 'warning',
        file: relative(repoRoot, o.file).replace(/\\/g, '/'),
        message: `零消费者的出参 schema 定义：${o.name}（既未接线到 Tool.outputSchema，也无任何引用）`,
        suggestion:
          '要么把它接到对应工具的 outputSchema（须先实测出口载荷与其相符），要么删除；判据与方法见 .trae/specs/tool-output-schema-layer-audit.md（T6 分类结果 / 收口结论）',
      });
    }

    console.log(
      `[出参 schema 消费者检查 R15-001] 定义 ${defs.length} 个，零消费者 ${orphans.length} 个${
        orphans.length > 0 ? `：${orphans.map((o) => o.name).join('、')}` : ''
      }`
    );
  }

  /**
   * R15-002: 检查「**零 importer 的工具 schemas 模块**」—— `tools/<X>/schemas.ts` 不得成为死文件。
   *
   * 依据（2026-09-29 D-7 核查）：`app/src/tools/<各工具>/schemas.ts` 曾共 **41 个**，其中 **20 个零 importer**
   * （**整文件死亡**：其 `*InputSchema` / `validateXxxInput` / `logger` 全无人消费，且**已实测与实现漂移** ——
   * 如 `sleep` 写 `milliseconds` 而工具读 `durationMs`、`cron_create` 的 `cron` vs 实读 `expression`）⇒ 已全部删除；
   * 现仓内 **21 个均有 importer**（恰等于 T6 接线的 21 个出参契约）。
   *
   * 判据：把 import/require 说明符**真实解析**到该文件路径（支持 `./schemas`、`./schemas.js`、
   * `../<X>/schemas` 与 `@modules/tools/<X>/schemas`）—— 若无任何解析结果指向它 ⇒ **warning**。
   *
   * ⚠️ **局限（如实）**：仅解析**静态**说明符；动态拼出的路径无法识别 ⇒ 只**漏报**、不误报。
   */
  async checkOrphanSchemaModules(): Promise<void> {
    const repoRoot = resolve(__dirname, '..');
    // P4（2026-11-01）：同 R15-001 —— 用本实例扫描根，避免跨实例重复上报与包内失检。
    const appSrc = this.srcPath;
    const files = collectTsFiles(appSrc);
    const toKey = (p: string): string =>
      p.replace(/\\/g, '/').replace(/\.(ts|tsx|js)$/, '');

    const candidates = files
      .filter((f) => {
        const rel = relative(appSrc, f).replace(/\\/g, '/');
        return rel.startsWith('tools/') && rel.endsWith('/schemas.ts');
      })
      .map((f) => ({ file: f, key: toKey(f) }));

    if (candidates.length === 0) {
      console.log(
        '[工具 schemas 模块引用检查 R15-002] 未发现 tools/<各工具>/schemas.ts'
      );
      return;
    }

    const keySet = new Set(candidates.map((c) => c.key));
    const imported = new Set<string>();
    const SPEC_RE = /(?:from|require\()\s*['"]([^'"]+)['"]/g;

    for (const file of files) {
      let text: string;
      try {
        text = readFileSync(file, 'utf-8');
      } catch {
        continue;
      }
      for (const m of text.matchAll(SPEC_RE)) {
        const spec = m[1];
        if (!/\/schemas(\.js|\.ts)?$/.test(spec)) continue;
        let abs: string | null = null;
        if (spec.startsWith('.')) {
          abs = resolve(dirname(file), spec);
        } else if (spec.startsWith('@modules/')) {
          abs = resolve(appSrc, spec.slice('@modules/'.length));
        } else if (spec.startsWith('@openliri/kernel/')) {
          // P5：内核物理独立后，schemas 直连同样可解析（`../../packages/kernel/src/core`）
          abs = resolve(
            appSrc,
            '../../packages/kernel/src/core',
            spec.slice('@openliri/kernel/'.length)
          );
        }
        if (!abs) continue;
        const key = toKey(abs);
        if (keySet.has(key)) imported.add(key);
      }
    }

    const orphans = candidates.filter((c) => !imported.has(c.key));

    for (const o of orphans) {
      this.violations.push({
        ruleId: 'R15-002',
        severity: 'warning',
        file: relative(repoRoot, o.file).replace(/\\/g, '/'),
        message: `零 importer 的工具 schemas 模块：${relative(repoRoot, o.file).replace(/\\/g, '/')}（整文件无人消费）`,
        suggestion:
          '默认应删除（该类文件已多次实测与实现漂移：如 sleep 的 milliseconds vs durationMs）；若确有价值，须让工具 import 它并逐字段对齐实现，见 dev_docs/error_repairs/预存错误与待处理问题.md 的 D-7',
      });
    }

    console.log(
      `[工具 schemas 模块引用检查 R15-002] 候选 ${candidates.length} 个，零 importer ${orphans.length} 个${
        orphans.length > 0
          ? `：${orphans.map((o) => relative(appSrc, o.file).replace(/\\/g, '/')).join('、')}`
          : ''
      }`
    );
  }

  // ============ R09 统一状态机 ============

  /**
   * R09-006（**状态机规范管理方案 阶段 1.4，2026-10-12**）：**状态机定义必须登记**（error ⇒ 阻断构建）。
   *
   * **为什么是硬报错而非松散告警**（方案 1.4 裁断）：Liri 稳定性依赖**完全可预测性**，松散告警终将
   * 退化为今日 streaming 层那种裸字符串碎片（实证：`'running'`/`'completed'` 散落各层）。
   *
   * **判据**：`app/src/**`、`packages/*\/src/**` 与 `client/src/**`（排除测试文件）中出现的状态机
   * 形状导出，必须**要么**在**定义目录** `packages/infra/src/state/engine/stateMachineCatalog.ts`
   * 登记，**要么**在**显式豁免清单** `scripts/state-machine-allowlist.json`（每条附 `reason`）登记；
   * 否则报 error。
   *
   *   ① `export enum <Name>`（`Name` 以 `Status` / `State` 结尾）
   *   ② `export const <NAME> = [ … ]` 或 `= new Set([ … ])`（`NAME` 以 `_STATUSES` / `_STATES` 结尾）
   *   ③ `export type <Name> = 'a' | 'b' …`（`Name` 以 `Status` / `State` 结尾，且右值是 ≥2 个
   *      字符串字面量的纯联合 —— 2027-01-02 SM-1 扩面，关闭类型联合盲区）
   *
   * **登记来源（三个，全部显式且可追溯）**：
   *   - `STATE_MACHINES[].verifyRef`（精确 `module#exportName` 锚点）；
   *   - `STATE_MACHINES[].sourceFile` / `BOUNDARY_STATE_MACHINES[].sourceFile`（**文件级**豁免；
   *     前者是已登记事实源文件，后者是"同名不同物"登记，理由见目录内 `note`/`reason`）；
   *   - `scripts/state-machine-allowlist.json`（精确 `file#exportName`；`exportName: "*"` 为文件级）。
   *
   * ⚠️ **边界（如实）**：仍不解析内联字面量（`'idle' | 'running'` 直接写在字段/参数上的位置）与
   * 非字符串字面量联合（`string` / 对象类型）；这些由 `state-literal-ratchet` 与目录
   * `source-read` 条目覆盖。类型联合门禁为**只漏报、不误报**口径（仅命中纯字符串字面量联合，
   * 且 `type` 声明须以 `;` 结束）。
   *
   * 豁免清单**缺失即 fail-closed**（报 error 并中止本检查）——白名单型门禁若在清单缺失时静默放行，
   * 等于门禁关闭（对照 R05-007 的历史教训）。
   */
  async checkStateMachineRegistration(): Promise<void> {
    const repoRoot = this.projectDir;
    const relOf = (p: string): string =>
      relative(repoRoot, p).replace(/\\/g, '/');

    // ① 载入**定义目录**（登记唯一事实源；零依赖纯数据 ⇒ 可安全动态载入，无需源码正则解析）
    // 登记目录是**全仓唯一**的（不属于某一个扫描根）：内核自 P4 起作为第二扫描根运行时，
    // 仍须比对同一份登记表，否则内核里的状态机会因"找不到目录"而假红（AR-3 口径）。
    // P13（2026-11-01）：`state` 已迁入 infra 物理包 ⇒ 登记目录随实现移动。
    // 若此处不同步：`existsSync` 失败 ⇒ R09-006 直接报「定义目录缺失」（error，非静默放行）。
    const catalogPath = resolve(
      repoRoot,
      'packages',
      'infra',
      'src',
      'state',
      'engine',
      'stateMachineCatalog.ts'
    );
    if (!existsSync(catalogPath)) {
      this.violations.push({
        ruleId: 'R09-006',
        severity: 'error',
        file: relOf(catalogPath),
        message: '状态机定义目录缺失，无法校验登记完整性',
        suggestion:
          '恢复 packages/infra/src/state/engine/stateMachineCatalog.ts（状态机方案 阶段 1 落地物；P13 起物理位于 infra 包）',
      });
      return;
    }

    let catalog: {
      STATE_MACHINES?: readonly {
        sourceFile?: string;
        verifyRef?: { module?: string; exportName?: string };
      }[];
      BOUNDARY_STATE_MACHINES?: readonly { sourceFile?: string }[];
    };
    try {
      catalog = (await import(
        pathToFileURL(catalogPath).href
      )) as typeof catalog;
    } catch (err) {
      this.violations.push({
        ruleId: 'R09-006',
        severity: 'error',
        file: relOf(catalogPath),
        message: `状态机定义目录载入失败，登记校验无法进行：${String(err)}`,
        suggestion:
          '确保 stateMachineCatalog.ts 保持**零依赖纯数据**（不得 import 任何域模块，避免 core←service 倒挂）',
      });
      return;
    }

    /** 精确锚点：`module#exportName`（小写正斜杠归一） */
    const registered = new Set<string>();
    /** 已登记**文件**（`STATE_MACHINES[].sourceFile` 与 `BOUNDARY_STATE_MACHINES[].sourceFile`）——文件级豁免 */
    const registeredFiles = new Set<string>();
    const addFile = (p: unknown): void => {
      const f = String(p ?? '')
        .replace(/\\/g, '/')
        .toLowerCase();
      if (f) registeredFiles.add(f);
    };
    for (const m of catalog.STATE_MACHINES ?? []) {
      addFile((m as { sourceFile?: string }).sourceFile);
      const mod = m.verifyRef?.module;
      const name = m.verifyRef?.exportName;
      if (!mod || !name) continue;
      registered.add(`${mod.replace(/\\/g, '/').toLowerCase()}#${name}`);
    }
    /** 边界文件（同名不同物）：理由在目录内 `reason` */
    for (const b of catalog.BOUNDARY_STATE_MACHINES ?? []) {
      addFile(b.sourceFile);
    }

    // ② 载入显式豁免清单（缺失 ⇒ fail-closed）
    const allowPath = resolve(__dirname, 'state-machine-allowlist.json');
    if (!existsSync(allowPath)) {
      this.violations.push({
        ruleId: 'R09-006',
        severity: 'error',
        file: relOf(allowPath),
        message: '状态机豁免清单缺失（scripts/state-machine-allowlist.json）',
        suggestion:
          '恢复该清单：所有"形似状态机但非登记对象"的定义必须**显式**登记并附 reason（缺清单等于门禁关闭）',
      });
      return;
    }
    const exempt = new Set<string>();
    const exemptFiles = new Set<string>();
    try {
      const data = JSON.parse(readFileSync(allowPath, 'utf-8')) as {
        exemptions?: { file?: string; exportName?: string; reason?: string }[];
      };
      for (const e of data.exemptions ?? []) {
        const f = String(e.file ?? '')
          .replace(/\\/g, '/')
          .toLowerCase();
        const n = String(e.exportName ?? '');
        if (!f || !n) continue;
        if (n === '*') exemptFiles.add(f);
        else exempt.add(`${f}#${n}`);
      }
    } catch (err) {
      this.violations.push({
        ruleId: 'R09-006',
        severity: 'error',
        file: relOf(allowPath),
        message: `豁免清单解析失败：${String(err)}`,
        suggestion: '修正 scripts/state-machine-allowlist.json 的 JSON 语法',
      });
      return;
    }

    // ③ 发现候选（**剥离注释** ⇒ 注释里复写声明不算，行号不变）
    const candidates: { file: string; exportName: string; line: number }[] = [];
    const lineOf = (text: string, index: number): number =>
      text.slice(0, index).split('\n').length;
    /** 纯字符串字面量成员（单/双引号；不允许对象/交叉/泛型等混合形态） */
    const STRING_LITERAL_RE = /^(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")$/;

    // 2027-01-02（SM-1）：client/src 一并纳入本门禁扫描面（前端词汇不再是无登记盲区）。
    // 仅在 app 扫描根执行一次（避免按包重复扫描/重复报错）；夹具无 client 时自动跳过。
    const scanFiles = [...this.allFiles];
    if (
      resolve(this.srcPath).toLowerCase() ===
      resolve(repoRoot, 'app', 'src').toLowerCase()
    ) {
      const clientSrc = resolve(repoRoot, 'client', 'src');
      if (existsSync(clientSrc)) scanFiles.push(...collectTsFiles(clientSrc));
    }

    for (const abs of scanFiles) {
      const rel = relOf(abs);
      const relLower = rel.toLowerCase();
      if (TEST_FILE_EXCLUSIONS.some((x) => relLower.includes(x))) continue;

      const content = this.stripComments(readFileSync(abs, 'utf-8'));

      // ① export enum <Name>（Name 以 Status / State 结尾）
      for (const m of content.matchAll(
        /^export\s+enum\s+([A-Za-z_$][\w$]*)/gm
      )) {
        const name = m[1];
        if (!/(Status|State)$/.test(name)) continue;
        candidates.push({
          file: rel,
          exportName: name,
          line: lineOf(content, m.index ?? 0),
        });
      }

      // ② export const <NAME> = [ … ]（NAME 以 _STATUSES / _STATES 结尾）
      for (const m of content.matchAll(
        /^export\s+const\s+([A-Z_$][A-Z0-9_$]*)\b([^\n]*)/gm
      )) {
        const name = m[1];
        if (!/(_STATUSES|_STATES)$/.test(name)) continue;
        if (!/=\s*(\[|new\s+Set\(\s*\[)/.test(m[2])) continue;
        candidates.push({
          file: rel,
          exportName: name,
          line: lineOf(content, m.index ?? 0),
        });
      }

      // ③ export type <Name> = 'a' | 'b' …（Name 以 Status / State 结尾，≥2 个纯字符串字面量）
      for (const m of content.matchAll(
        /^export\s+type\s+([A-Za-z_$][\w$]*)\s*=\s*([^;]+);/gm
      )) {
        const name = m[1];
        if (!/(Status|State)$/.test(name)) continue;
        const members = m[2]
          .split('|')
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
        if (members.length < 2) continue;
        if (!members.every((s) => STRING_LITERAL_RE.test(s))) continue;
        candidates.push({
          file: rel,
          exportName: name,
          line: lineOf(content, m.index ?? 0),
        });
      }
    }

    // ④ 判定：未登记 ⇒ **error**（阻断构建）
    const unregistered = candidates.filter((c) => {
      const fileLower = c.file.toLowerCase();
      const key = `${fileLower}#${c.exportName}`;
      return (
        !registered.has(key) &&
        !exempt.has(key) &&
        !exemptFiles.has(fileLower) &&
        !registeredFiles.has(fileLower)
      );
    });

    for (const u of unregistered) {
      this.violations.push({
        ruleId: 'R09-006',
        severity: 'error',
        file: u.file,
        line: u.line,
        message: `未登记的状态机定义：${u.exportName}（不在定义目录 stateMachineCatalog.ts，也不在显式豁免清单）`,
        suggestion:
          '二选一：① 在 packages/infra/src/state/engine/stateMachineCatalog.ts 登记（`STATE_MACHINES`，含 states 取值与 sourceFile）；' +
          '② 若确非本方案治理对象，则在 scripts/state-machine-allowlist.json 登记并**附 reason**',
      });
    }

    console.log(
      `[状态机登记检查 R09-006] 候选 ${candidates.length} 个，已登记 ${candidates.length - unregistered.length} 个，未登记 ${unregistered.length} 个` +
        (unregistered.length > 0
          ? `：${unregistered.map((u) => `${u.file}#${u.exportName}`).join('、')}`
          : '')
    );
  }

  /** R07-001 豁免：已登记的微小文件例外 */
  isTinyFileExempt(relPath: string): boolean {
    const normalized = relPath
      .replace(/\\/g, '/')
      .toLowerCase()
      .replace(/^(?:\.\.\/)+/, '');
    const withAppPrefix = normalized.startsWith('app/')
      ? normalized
      : `app/${normalized}`;
    return (
      this.tinyFileExceptions.has(normalized) ||
      this.tinyFileExceptions.has(withAppPrefix)
    );
  }

  /** R07-002: 检查 license 文件头重复（模板复制防回潮，warning 级与 project_rules §1.2 建议不冲突） */
  async checkLicenseHeaderDuplication(): Promise<void> {
    const MAX_HEADER_COUNT = 10;
    const headerCounts = new Map<
      string,
      { count: number; samples: string[] }
    >();

    for (const file of this.allFiles) {
      const relPath = relative(process.cwd(), file);
      if (/\.test\.ts$/.test(relPath) || /\.test\.tsx$/.test(relPath)) continue;
      const content = readFileSync(file, 'utf-8');
      const lines = content.split('\n').slice(0, 21);
      const firstLine = lines[0]?.trim() || '';
      if (!firstLine.startsWith('/*') && !firstLine.startsWith('//')) continue;
      const header = lines.join('\n').trim();
      if (header.length < 40) continue;
      // 2026-08-29 治理：MIT license 头是 project_rules §1.2 规范要求的（TS 文件建议携带），
      // 其重复是合规行为而非模板复制，跳过（R07-002 仅检测自定义文件头的异常重复）
      if (
        header.includes('MIT License') ||
        header.includes('Permission is hereby granted')
      )
        continue;
      const entry = headerCounts.get(header) || { count: 0, samples: [] };
      entry.count++;
      if (entry.samples.length < 3) entry.samples.push(relPath);
      headerCounts.set(header, entry);
    }

    const duplicates = [...headerCounts.entries()].filter(
      ([, v]) => v.count > MAX_HEADER_COUNT
    );
    if (duplicates.length > 0) {
      const [header, info] = duplicates.sort(
        (a, b) => b[1].count - a[1].count
      )[0];
      void header;
      this.violations.push({
        ruleId: 'R07-002',
        severity: 'warning',
        file: info.samples[0],
        message: `相同文件头重复 ${info.count} 次（阈值 ${MAX_HEADER_COUNT}），存在模板复制`,
        suggestion: `文件头（如 MIT license 21 行）在 ${info.count} 个文件中重复，建议仓库根只保留一份 LICENSE，源码文件不再复制\n  样例文件: ${info.samples.join(', ')}`,
      });
    }
    console.log(
      `[license 头检查 R07-002] ${duplicates.length} 组重复文件头（>${MAX_HEADER_COUNT} 次）`
    );
  }

  /**
   * R08-001: 检查后台任务模块的跨重启状态持久化（P1 反模式防回潮）
   * 检测后台模块中"纯内存计数器/状态变量 + 递增"且文件内无任何持久化手段的模式。
   * 参考：buddy/growthPersistence.ts 落盘 JSON、buddy/dreamLogStore.ts 追加式 JSONL。
   */
  async checkBackgroundPersistence(): Promise<void> {
    // 有状态的后台任务模块目录
    const statefulDirRe =
      /[\\/](buddy|chronos|memory|knowledge|cost|usage|session)[\\/]/;
    // 持久化关键词：文件含任一即视为已落盘，不判违规
    const persistKeywords =
      /Persistence|persistence|LogStore|logStore|Storage|storage|writeFile|writeFileSync|readFile|saveTo|\.jsonl?|resolveDbPath|Database|database/i;
    // 模块级计数器（行首无缩进）+ 类字段计数器（带 private/public 修饰符），排除函数体内局部变量
    const counterRe =
      /^(?:let\s+(\w+)\s*=\s*0| {2,4}(?:private|protected|public)\s+(\w+)\s*=\s*0)\s*;/gm;

    let counterFiles = 0;
    for (const file of this.allFiles) {
      const relPath = relative(process.cwd(), file);
      if (/\.test\.ts$/.test(relPath) || /\.test\.tsx$/.test(relPath)) continue;
      if (!statefulDirRe.test(relPath)) continue;

      const content = readFileSync(file, 'utf-8');
      if (persistKeywords.test(content)) continue;

      // 收集计数器声明
      const counters = new Set<string>();
      for (const m of content.matchAll(counterRe)) counters.add(m[1]);
      if (counters.size === 0) continue;

      // 检查是否存在递增（++ 或 +=）
      const hasIncrement = [...counters].some((name) => {
        const incRe = new RegExp(`\\b${name}\\s*(\\+\\+|\\+=)`, 'g');
        return incRe.test(content);
      });
      if (!hasIncrement) continue;

      counterFiles++;
      this.violations.push({
        ruleId: 'R08-001',
        severity: 'warning',
        file: relPath,
        message: `后台模块存在纯内存计数器/状态（${[...counters].join(', ')}），文件内无任何持久化手段，进程重启后状态丢失`,
        suggestion:
          '按 R08-001 将跨重启状态落盘到 ~/.pyapp/data/（参考 buddy/growthPersistence.ts），或确认该状态为一次性运行态',
      });
    }
    console.log(
      `[后台状态检查 R08-001] ${counterFiles} 个后台模块存在疑似纯内存计数器/状态`
    );
  }

  /**
   * R08-002: 检查后台任务循环是否有日志记录（P2 反模式防回潮）
   * 检测 setInterval 回调体内无任何 logger.* 调用 → "跑了没跑、为什么没跑"无从得知。
   */
  async checkBackgroundEventLogging(): Promise<void> {
    const intervalRe =
      /setInterval\(\s*(?:async\s+)?(?:\(\)\s*=>|function\s*\(\s*\)\s*)\s*\{([\s\S]*?)\}\s*,\s*\d+\s*\)/g;
    const loggerRe = /logger\.\s*(info|warn|error|debug|trace)\s*\(/;
    // UI 动画循环豁免：回调体仅含 UI 状态更新（setXxx/setState/useState setter/光标闪烁等），
    // 非后台任务，不适用 R08-002 四类事件日志（避免给 spinner/loading 动画强加日志）。
    const uiAnimationRe =
      /^\s*(set[A-Z]\w*\([^;]*\);?|setState\([^;]*\);?|cursorBlink\.\w+\s*=\s*[^;]+;)\s*$/;
    // 终端 spinner/进度动画豁免：帧绘制（process.stdout.write + 帧索引取模），高频 UI 输出，非后台任务
    const terminalAnimationRe =
      /process\.stdout\.write[\s\S]*?%\s*(frames|FRAMES|\w+\.length)/;

    let silentLoops = 0;
    let uiAnimationLoops = 0;
    for (const file of this.allFiles) {
      const relPath = relative(process.cwd(), file);
      if (/\.test\.ts$/.test(relPath) || /\.test\.tsx$/.test(relPath)) continue;

      const content = readFileSync(file, 'utf-8');
      let m: RegExpExecArray | null;
      while ((m = intervalRe.exec(content)) !== null) {
        const callbackBody = m[1];
        if (loggerRe.test(callbackBody)) continue;

        // UI 动画循环豁免：纯状态更新（无分号外的逻辑、无调用链）
        const trimmed = callbackBody.trim();
        if (uiAnimationRe.test(trimmed) || terminalAnimationRe.test(trimmed)) {
          uiAnimationLoops++;
          continue;
        }

        silentLoops++;
        this.violations.push({
          ruleId: 'R08-002',
          severity: 'warning',
          file: relPath,
          message: '后台任务循环（setInterval）回调体内无任何日志记录',
          suggestion:
            '按 R08-002 记录 start/skip(带原因)/fail(带错误)/complete(带结果) 四类事件，skip 与 fail 至少 warn 级',
        });
        break; // 每文件最多报 1 条，避免刷屏
      }
    }
    console.log(
      `[后台事件检查 R08-002] ${silentLoops} 个后台任务循环无日志记录（豁免 UI 动画 ${uiAnimationLoops} 个）`
    );
  }

  /**
   * R11-001: 检查直接构造 Logger 实例（§十一 零样板门面防回潮）
   * 新代码应使用 getLogger(module) 或 createModule(module).logger；
   * 存量自定义配置（非默认 INFO/json）作为迁移回退清单，warning 级不阻断 CI。
   */
  async checkLoggerFacade(): Promise<void> {
    const newLoggerRe = /new Logger\(/g;
    // Logger 唯一实现本身（getLogger/createLogger 内构造）
    const skipFile = (file: string): boolean => {
      const norm = file.replace(/\\/g, '/');
      return norm.includes('/monitoring/logs/Logger.ts');
    };

    let directCtor = 0;
    for (const file of this.allFiles) {
      if (skipFile(file)) continue;
      // 2026-11-23：先**剥离注释**再匹配（`stripComments` 保留换行 ⇒ 行号不变）。
      // 否则"文档里写一条 `new Logger({...})` 示例"会被当成真实构造 —— 实测
      // `monitoring/logs/config/LogConfig.ts` 仅在注释中提及即被判 1 处（假阳性）。
      const content = this.stripComments(readFileSync(file, 'utf-8'));
      newLoggerRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      let reported = 0;
      while ((m = newLoggerRe.exec(content)) !== null) {
        const line = content.slice(0, m.index).split('\n').length;
        directCtor++;
        this.violations.push({
          ruleId: 'R11-001',
          severity: 'warning',
          file: relative(process.cwd(), file),
          line,
          message: '直接构造 Logger 实例（new Logger(...)）',
          suggestion:
            '改用 getLogger(module)（默认 INFO/json 形态）或 createModule(module).logger；自定义 level/redact 形态属存量回退清单，需人工确认',
        });
        if (++reported >= 5) break; // 每文件最多报 5 条，避免刷屏
      }
    }
    console.log(`[Logger 门面检查 R11-001] ${directCtor} 处直接构造 Logger`);
  }

  /**
   * R10-004: ModuleDefinitions 初始化顺序 与 定义层 schedule 优先级对齐（§十二 步骤 4）
   * 文档规则（ModuleDefinitions.ts 注释）：
   *   1. CRITICAL 模块必须集中在 Phase 1-4（DEFERRED 标记之前）
   *   2. DEFERRED 模块必须在 Phase 5-8（DEFERRED 标记之后）
   *   3. 新增模块时在定义层 `schedule` 声明优先级
   *
   * A4-4（2026-12-15）：调度声明已迁到 `ModuleDefinition.schedule`，不再解析
   * kernel `LazyModuleStrategy` 的策略表（口径不变，仅事实源换到定义层）。
   */
  async checkModulePhaseAlignment(): Promise<void> {
    const norm = (f: string) => f.replace(/\\/g, '/');
    const defFile = this.allFiles.find((f) =>
      norm(f).includes('/modules/ModuleDefinitions.ts')
    );
    if (!defFile) return;

    // P3-3 批次1（#1824）：模块定义数据拆到同目录伴随模块后，一并扫描
    const defFiles = this.allFiles.filter((f) =>
      /\/modules\/(ModuleDefinitions|moduleDefinitions.*)\.ts$/.test(norm(f))
    );
    const defContent = (defFiles.length > 0 ? defFiles : [defFile])
      .map((f) => readFileSync(f, 'utf-8'))
      .join('\n');

    // 解析 MODULE_INITIALIZATION_ORDER：按 "DEFERRED 阶段" 注释切成 critical / deferred 两段
    const orderStart = defContent.indexOf('MODULE_INITIALIZATION_ORDER');
    const arrStart = defContent.indexOf('[', orderStart);
    const arrEnd = defContent.indexOf('];', arrStart);
    const body = defContent.slice(arrStart, arrEnd);
    const defIdx = body.indexOf('DEFERRED 阶段');
    const idRe = /'([^']+)'/g;
    const critical = [
      ...(defIdx >= 0 ? body.slice(0, defIdx) : body).matchAll(idRe),
    ].map((m) => m[1]);
    const deferred = [
      ...(defIdx >= 0 ? body.slice(defIdx) : '').matchAll(idRe),
    ].map((m) => m[1]);
    const criticalSet = new Set(critical);
    const orderAll = new Set([...critical, ...deferred]);

    // 解析定义层 schedule：`id: 'xxx',` 与 `schedule: { priority: ..., ... }` 之间允许注释/空行
    // （P0-5：`insights` 在 id 后有说明注释，旧正则要求紧跟 schedule 导致误报；先剥离注释再匹配）
    const defCode = this.stripComments(defContent);
    const strategy = new Map<string, { priority: string; loadMode?: string }>();
    const declRe =
      /id:\s*['"]([^'"]+)['"],(?:(?!\bid:\s*['"])[\s\S])*?schedule:\s*\{([^}]*)\}/g;
    let m: RegExpExecArray | null;
    while ((m = declRe.exec(defCode)) !== null) {
      const prio = /priority:\s*ModuleLoadPriority\.(\w+)/.exec(m[2]);
      const loadMode = /loadMode:\s*DynamicLoadMode\.(\w+)/.exec(m[2]);
      if (prio)
        strategy.set(m[1], { priority: prio[1], loadMode: loadMode?.[1] });
    }

    let errors = 0;
    let warnings = 0;
    for (const [id, cfg] of strategy) {
      if (!orderAll.has(id)) {
        errors++;
        this.violations.push({
          ruleId: 'R10-004',
          severity: 'error',
          file: relative(process.cwd(), defFile),
          message: `定义层 schedule 声明了 '${id}'（${cfg.priority}），但 MODULE_INITIALIZATION_ORDER 中不存在`,
          suggestion:
            '在 ModuleDefinitions.ts 的 MODULE_INITIALIZATION_ORDER 中按优先级阶段补充该模块',
        });
        continue;
      }
      const inCritical = criticalSet.has(id);
      const isCritical = cfg.priority === 'CRITICAL';
      if (isCritical !== inCritical) {
        errors++;
        this.violations.push({
          ruleId: 'R10-004',
          severity: 'error',
          file: relative(process.cwd(), defFile),
          message: `模块 '${id}' 优先级 ${cfg.priority}，但位于 ${inCritical ? 'CRITICAL 段（Phase 1-4）' : 'DEFERRED 段（Phase 5-8）'}——与定义层 schedule 不对齐`,
          suggestion: `按对齐规则调整：${isCritical ? '移到 DEFERRED 标记之前（Phase 1-4）' : '移到 DEFERRED 标记之后（Phase 5-8）'}`,
        });
      }
    }
    // 反向：初始化顺序中缺少 schedule 优先级声明的模块（新增模块未同步）
    for (const id of orderAll) {
      if (!strategy.has(id)) {
        warnings++;
        this.violations.push({
          ruleId: 'R10-004',
          severity: 'warning',
          file: relative(process.cwd(), defFile),
          message: `MODULE_INITIALIZATION_ORDER 包含 '${id}'，但定义层 schedule 未声明其优先级`,
          suggestion:
            `在 ModuleDefinitions.ts 的 '${id}' 定义中补充 ` +
            `schedule: { priority: ModuleLoadPriority.X, ... }`,
        });
      }
    }
    console.log(
      `[模块阶段对齐 R10-004] ${errors} 处错误 / ${warnings} 处缺失优先级声明: ${[...orderAll].filter((id) => !strategy.has(id)).join(', ')}`
    );
  }

  /**
   * R10-003: 模块生命周期契约检查（§十二 步骤 5）
   * 实现任一生命周期钩子（onLoad/onReady/onDestroy）的模块必须实现完整三件套，
   * 禁止"部分契约"（如只有 onLoad 没有 onDestroy）。
   */
  async checkModuleLifecycle(): Promise<void> {
    const hookNames = ['onLoad', 'onReady', 'onDestroy'];
    let partialModules = 0;
    for (const file of this.allFiles) {
      const relPath = relative(process.cwd(), file);
      if (/\.test\.ts$/.test(relPath) || /\.test\.tsx$/.test(relPath)) continue;
      const content = readFileSync(file, 'utf-8');
      // 只匹配"方法定义"（空参 + 函数体），排除 onDestroy(context) 等调用与 void onReady(); 语句
      const present = hookNames.filter((h) =>
        new RegExp(`(?:async\\s+)?\\b${h}\\s*\\(\\)\\s*(?::[^{]*)?\\{`).test(
          content
        )
      );
      if (present.length === 0 || present.length === 3) continue;

      partialModules++;
      this.violations.push({
        ruleId: 'R10-003',
        severity: 'warning',
        file: relPath,
        message: `模块生命周期钩子不完整（仅 ${present.join('/')}，缺 ${hookNames.filter((h) => !present.includes(h)).join('/')}）`,
        suggestion:
          '实现完整生命周期契约 onLoad/onReady/onDestroy（ModuleBootstrapper 四阶段：REGISTER→LOAD→READY→DESTROY）',
      });
    }
    console.log(
      `[模块生命周期 R10-003] ${partialModules} 个模块存在部分生命周期钩子`
    );
  }

  /** 运行所有检查 */
  async runAll(): Promise<RuleViolation[]> {
    await this.loadFiles();
    // 提前加载例外清单，供 checkFileSize 等检查使用（checkLayerCompliance 内部调用幂等）
    await this.loadLayerExceptions();

    console.log('\n运行架构合规检查...\n');

    await Promise.all([
      this.checkSelfBuiltEventBus(),
      this.checkErrorHierarchy(),
      this.checkSelfBuiltRetry(),
      this.checkSelfBuiltCache(),
      this.checkDuplicateTypeNames(),
      this.checkSelfBuiltInfrastructure(),
      this.checkFileSize(),
      this.checkJsFilesInSrc(),
      this.checkExceptionExpiry(),
      this.checkExceptionCount(),
      this.checkConsoleBaseline(),
      this.checkBarrelFiles(),
      this.checkMessageModelImports(),
      this.checkTypeCenterDuplicates(),
      this.checkConfigEnvAccess(),
      this.checkDuplicateDependencies(),
      this.checkTsconfigEslintConsistency(),
      // P1a-T1 新增检查项
      this.checkHealthCheckRegistration(),
      this.checkSessionModel(),
      this.checkModuleSingleExport(),
      this.checkMessageRouting(),
      // P1 架构收敛新增检查项
      this.checkFileSizeLower(),
      this.checkZombieForward(),
      this.checkBarrelOverflow(),
      this.checkDuplicateImplement(),
      this.checkCommandFragments(),
      // P4 碎片防回潮（R07 系列）
      this.checkThinBarrels(),
      this.checkTinyFiles(),
      this.checkLicenseHeaderDuplication(),
      // R08 后台任务可观测性（P1/P2 反模式防回潮）
      this.checkBackgroundPersistence(),
      this.checkBackgroundEventLogging(),
      // R11 可观测性零样板门面（§十一，getLogger/createModule 防回潮）
      this.checkLoggerFacade(),
      // R10 模块统一管理（§十二，阶段对齐 + 生命周期契约）
      this.checkModulePhaseAlignment(),
      this.checkModuleLifecycle(),
      // R07 工作区卫生（参考副本不得留在仓库内：防统计口径污染复发）
      this.checkWorkspaceHygiene(),
      // R15 工具出参契约（"零消费者的 *OutputSchema" 防回潮；T6 收口后**零豁免上线**）
      this.checkOrphanOutputSchemas(),
      // R15-002 工具 schemas 模块引用（"零 importer 的 schemas.ts" 防回潮；D-7 收口后零豁免上线）
      this.checkOrphanSchemaModules(),
      // R09-006 状态机登记硬门禁（状态机方案 阶段 1.4：未登记状态机 ⇒ 阻断构建）
      this.checkStateMachineRegistration(),
    ]);

    // 分层合规检查（需按顺序在 loadFiles 之后执行）
    await this.checkLayerCompliance();

    return this.violations;
  }
}

// ============ 主入口 ============

/**
 * P0-5: 前端高频渲染路径禁止无 selector 的 zustand 全量订阅。
 * 仅扫描 ChatArea 相关组件目录（流式期间每 chunk 重渲染的高频路径），
 * 低频组件（配置页 / hooks 一次性读取 action）不做检查，避免误报噪音。
 */
function checkFrontendStoreSubscription(projectDir: string): RuleViolation[] {
  const violations: RuleViolation[] = [];
  const clientSrc = resolve(projectDir, 'client', 'src');
  if (!existsSync(clientSrc)) return violations;

  const highFreqDirs = [
    join(clientSrc, 'components', 'ChatArea'),
    join(clientSrc, 'components', 'chat'),
    join(clientSrc, 'components', 'Chat'),
  ];
  const files = new Set<string>();
  for (const dir of highFreqDirs) {
    if (!existsSync(dir)) continue;
    for (const f of collectTsFiles(dir)) files.add(f);
  }

  // 高频 store：useChatStore / useVoiceStore（驱动流式渲染，全量订阅时每 chunk 重渲染）
  const storePattern = /(useChatStore|useVoiceStore)\(\s*\)/g;
  for (const file of files) {
    if (!file.endsWith('.tsx')) continue; // 仅组件文件
    if (file.includes('.test.') || file.includes('__tests__')) continue;
    const content = readFileSync(file, 'utf-8');
    const matches = [...content.matchAll(storePattern)];
    if (matches.length > 0) {
      const line = content.slice(0, matches[0].index).split('\n').length;
      violations.push({
        ruleId: 'P0-5',
        severity: 'warning',
        file: relative(projectDir, file),
        line,
        message: `无 selector 的 zustand 全量订阅 ${matches.length} 处（流式期间无关字段变化会触发本组件重渲染）`,
        suggestion:
          '改精准 selector：useChatStore((s) => s.xxx) / useVoiceStore((s) => s.xxx)',
      });
    }
  }
  return violations;
}

/**
 * R16-001（2026-12-09，工具层拆包扫尾 P5）—— `app/src/tools` 只允许装配 / 执行基础设施。
 *
 * 背景：A–J 档与后续 P1–P4 已把全部工具实现下沉到 `packages/tool-*`；
 * 若没有门禁，"新工具写回 app/src/tools" 会重新长出来（本仓已发生过一次半迁移）。
 *
 * 判据（fail-closed）：
 * - `app/src/tools` 的**一级子目录**必须是 {@link APP_TOOL_INFRA_DIRS} 中的基础设施目录，
 *   或 {@link APP_TOOL_EXCEPTION_DIRS} 中显式登记并带理由的例外；
 * - 根目录的 `.ts` 文件必须是 {@link APP_TOOL_ROOT_FILES} 中登记过的装配 / CLI / 服务文件
 *   （2026-12-10 补：此前只查目录，单文件工具实现可绕过）；
 * - 其余目录（典型为 `<XxxTool>/`）与未登记根文件一律 ERROR ⇒ 必须下沉到 `packages/tool-<domain>/`。
 */
const APP_TOOL_INFRA_DIRS: ReadonlySet<string> = new Set([
  '__tests__',
  'adapters',
  'cache',
  'codegen',
  'core',
  'environments',
  'executor',
  'factories',
  'governance',
  'media',
  'monitoring',
  'orchestration',
  // T2/T3/T4：可选能力包注册表/动态 loader 与 MCP 桥接（app 装配基础设施，非工具实现）
  'packs',
  'pipeline',
  'policy',
  'progress',
  'repair',
  'scheduler',
  'security',
  'services',
  'sidecar',
  'types',
  'utils',
  'version',
]);

/** 显式例外：目录名 → 必须非空的「为什么可以留在 app」 */
const APP_TOOL_EXCEPTION_DIRS: ReadonlyMap<string, string> = new Map([
  [
    'ToolSearchTool',
    'registry-aware：依赖 live ToolRegistry / toolVisibilityReport / toolCategories，迁包只会制造假端口（P5 决策 D2）',
  ],
]);

/**
 * 根目录允许保留的 `.ts` 文件（装配 / CLI / 服务，非工具实现）。
 *
 * 2026-12-10 补：R16-001 原只检查一级子目录，`utility-*-tools.ts` 等单文件工具实现
 * 可绕过；改名/新增根文件必须在此登记并写明用途。
 */
const APP_TOOL_ROOT_FILES: ReadonlySet<string> = new Set([
  // 2026-12-26（Phase 2 Task 2-2）：子代理控制面工具的**运行期注册装配**（依赖 app 的
  // ToolRegistry/globalToolManager 与 runtimeToolMeta；不进入内置工具生成物，非独立工具实现）
  'agentControlTools.ts',
  'BaseTool.ts',
  'CompatibilityValidator.ts',
  'DependencyGraphScanner.ts',
  'DependencyValidator.ts',
  // T1：办公/媒体历史同步出口的惰性门面（组合根装配，非工具实现）
  'domainFacade.ts',
  'FewShotRegistry.ts',
  'FunctionTool.ts',
  'index.ts',
  'MCPToolClassifier.ts',
  'memorySearchService.ts',
  'ModuleMigrationTool.ts',
  'moduleToolGovernance.ts',
  'outputSchemaValidation.ts',
  'pathShield.ts',
  'runtimeToolMeta.ts',
  // 2026-12-13：模块治理表 → 权限层风险声明的**唯一接线**（组合根注入，非工具实现）
  'runtimeToolRiskBridge.ts',
  'SchemaSanitizer.ts',
  'sessionToolQuota.ts',
  'shadowToolDispositions.ts',
  'shieldGuard.ts',
  'SmartApprovalObserver.ts',
  'ToolArgCoercer.ts',
  'ToolBuilder.ts',
  'toolCapability.ts',
  'toolCategories.ts',
  'toolCategoryTypes.ts',
  'toolEffects.ts',
  'ToolExecutor.ts',
  'ToolFactory.ts',
  'ToolFilterManager.ts',
  'ToolGroup.ts',
  'ToolInputSelfCorrector.ts',
  'toolInstanceResolver.ts',
  'Toolkit.ts',
  'ToolManager.ts',
  'toolNameConstants.ts',
  'toolProfile.ts',
  'ToolRegistry.ts',
  'toolRiskClass.generated.ts',
  'toolRiskClass.ts',
  'toolSurfaceProfile.ts',
  'toolVisibilityOverrides.ts',
  'toolVisibilityReport.ts',
]);

function checkAppToolImplementationWhitelist(
  projectDir: string
): RuleViolation[] {
  const violations: RuleViolation[] = [];
  const toolsDir = resolve(projectDir, 'app', 'src', 'tools');
  if (!existsSync(toolsDir)) return violations;

  for (const entry of readdirSyncFull(toolsDir)) {
    const name = entry.name;
    if (name.startsWith('.')) continue;
    if (entry.isDirectory()) {
      if (APP_TOOL_INFRA_DIRS.has(name)) continue;
      if (APP_TOOL_EXCEPTION_DIRS.has(name)) continue;
      violations.push({
        ruleId: 'R16-001',
        severity: 'error',
        file: relative(projectDir, join(toolsDir, name)),
        message: `app/src/tools 出现未登记的工具实现目录「${name}」`,
        suggestion:
          '工具实现请下沉 packages/tool-<domain>/（注册仍留 app 的 builtinToolRegistry）；确需留在 app 的基础设施，请显式加入 scripts/lint-architecture.ts 的 APP_TOOL_INFRA_DIRS 并写明理由',
      });
      continue;
    }
    // 根目录文件：只放行登记过的装配 / CLI / 服务（防单文件工具实现绕过目录检查）
    if (!name.endsWith('.ts')) continue;
    if (APP_TOOL_ROOT_FILES.has(name)) continue;
    violations.push({
      ruleId: 'R16-001',
      severity: 'error',
      file: relative(projectDir, join(toolsDir, name)),
      message: `app/src/tools 根目录出现未登记文件「${name}」`,
      suggestion:
        '工具实现请下沉 packages/tool-<domain>/；确需留在 app 的装配 / CLI / 服务文件，请显式加入 scripts/lint-architecture.ts 的 APP_TOOL_ROOT_FILES 并写明用途',
    });
  }
  return violations;
}

/**
 * R48-001（2026-12-13，错误体系归一 P2/P3）—— **语义单一定义点**（白名单制，不用基线）。
 *
 * 背景：`packages/query/src/query/withRetry.ts` 与 `packages/infra/src/utils/withRetry.ts`
 * **各有一份** `categorizeAPIError` 与 `RetryableErrorType`（后者注释自称「从 query 合并」⇒
 * 实为复制粘贴）。两份都在编译、都被 import 时，「哪一份是权威」只能靠读注释回答；新增者会顺手
 * 写第三份（`coding-standards.md CS01` / `architecture.md` 实现唯一性）。
 * **已收敛（2026-12-13 人裁定）**：infra 为唯一事实源，query 侧改为 re-export ⇒ 白名单删去 2 条。
 *
 * **边界（如实）**：只防「同一语义概念多份实现」，**不判断分类语义对错** —— status 码表 /
 * message 子串 / 重试延迟是否合理不属本规则（属评审与 R14 的范围）。文本级判定，不解析类型与导入图。
 */
const SEMANTIC_DEFINITION_PATTERNS: ReadonlyArray<{
  family: string;
  re: RegExp;
}> = [
  {
    family: '重试判定入口',
    re: /export\s+(?:async\s+)?function\s+(?:is|should|can)?(?:Retryable|Retry)\w*\s*[(<]/g,
  },
  {
    family: '错误分型入口（classify）',
    re: /export\s+(?:async\s+)?function\s+classify\w*Error\s*[(<]/g,
  },
  {
    family: '错误分型入口（categorize）',
    re: /export\s+(?:async\s+)?function\s+categorize\w*Error\s*[(<]/g,
  },
  {
    family: '可重试错误类型枚举',
    re: /export\s+enum\s+\w*Retryable\w*/g,
  },
];

/** 从命中片段里取符号名（`export function f(` / `export enum E`） */
const SEMANTIC_SYMBOL_RE = /(?:function|enum)\s+([A-Za-z0-9_$]+)/;

/**
 * R48-001 白名单：`<仓库相对 POSIX 路径>#<符号名>` → 一行理由。
 *
 * **条目数 = 当前真实定义点数量**（便于审计：新增定义点必须显式登记，否则阻断）。
 * 登记 ≠ 认可重复：同一语义的重复实现须先裁定唯一事实源，另一侧改为 re-export 后再删条目
 * （`categorizeAPIError` / `RetryableErrorType` 已于 2026-12-13 裁定 infra 为唯一事实源）。
 */
const SEMANTIC_DEFINITION_WHITELIST: ReadonlyMap<string, string> = new Map([
  [
    'packages/infra/src/utils/withRetry.ts#isRetryableError',
    '重试判定入口；判据已委托同文件 categorizeAPIError（2026-12-13 收敛），本身只做 RetryableError 直通与配置增量',
  ],
  [
    'packages/infra/src/utils/withRetry.ts#classifyError',
    '场景化分类唯一契约入口（Cause/Disposition/Severity/Effect）；categorizeAPIError 是其 idempotent 投影',
  ],
  [
    'packages/infra/src/utils/withRetry.ts#categorizeAPIError',
    'API 错误分类入口（infra 侧）；唯一事实源（query 侧已收敛为 re-export）',
  ],
  [
    'packages/infra/src/utils/withRetry.ts#RetryableErrorType',
    '可重试错误类型枚举（infra 侧）；唯一事实源（query 侧已收敛为 re-export）',
  ],
  [
    'app/src/ai/providers/openaiStreamFailure.ts#shouldRetryStreamFailure',
    '流式失败重试判定（provider 级：流中断/半包语义，非 API 状态码分类）',
  ],
  [
    'app/src/ai/MaxOutputRetryHandler.ts#shouldRetryMaxOutput',
    'max_output 截断续写判定（长度未达上限则续跑，非错误分类）',
  ],
  [
    'packages/infra/src/chronos/EnhancedCronTask.ts#canRetryTask',
    'cron 任务重试次数/状态判定（领域规则，非 API 错误分类）',
  ],
  [
    'packages/channels/src/channels/routing/channelErrorClass.ts#classifyOutboundError',
    '通道出站错误分型（通道侧唯一实现，输入为出站失败原因）',
  ],
  [
    'packages/channels/src/channels/routing/channelErrorClass.ts#classifyRouterError',
    '通道路由错误分型（与出站分型不同域：路由决策失败）',
  ],
  [
    'app/src/tools/ToolInputSelfCorrector.ts#classifyJsonError',
    '工具入参 JSON 解析错误分型（用于自纠正提示，非重试判定）',
  ],
  [
    'packages/query/src/query/CascadeAbortManager.ts#classifyToolError',
    '工具错误分型（级联中止判定，与 API 重试分类不同域）',
  ],
]);

/** 反向规则：错误码 / 错误类型模块只允许纯转出的文件名 */
const ERROR_MODULE_SHELL_FILE_RE = /Error(?:Codes|Types)\.tsx?$/;

/**
 * 反向规则：`*ErrorCodes.ts` / `*ErrorTypes.ts` 里**不得出现实现体**
 * （`class` / `enum` / `function` / `const|let|var … =`）—— 它们只应是转出壳，
 * 否则同一错误码表就有第二个事实源。
 */
const ERROR_MODULE_SHELL_IMPLEMENTATION_RE =
  /^\s*(?:export\s+)?(?:declare\s+)?(?:default\s+)?(?:abstract\s+)?(?:class|enum|function)\s+[A-Za-z0-9_$]+|^\s*(?:export\s+)?(?:const|let|var)\s+[A-Za-z0-9_$]+\s*(?::[^=\n]+)?=/m;

/** 反向规则存量例外：路径 → 一行理由（新增不得登记，须先收敛实现点） */
const ERROR_MODULE_SHELL_EXCEPTIONS: ReadonlyMap<string, string> = new Map([
  [
    'packages/tool-media/src/tool-media/MediaErrorCodes.ts',
    '存量：Media 错误码唯一事实源（enum + 中文消息表），非转出壳；是否下沉 core/errorCodes 由 owner 另裁',
  ],
]);

/**
 * R48-001：扫描全部源码根（`scripts/lib/sourceRoots.ts` 单一事实源），
 * 校验「重试判定 / 错误分型 / 可重试枚举」的导出定义点在白名单内，
 * 以及 `*ErrorCodes.ts` / `*ErrorTypes.ts` 只做纯转出。
 */
function checkSemanticSingleDefinitionPoint(
  projectDir: string
): RuleViolation[] {
  const violations: RuleViolation[] = [];
  for (const root of resolveSourceRoots(projectDir)) {
    for (const file of collectTsFiles(root.path)) {
      const rel = relative(projectDir, file).split('\\').join('/');
      const content = readFileSync(file, 'utf-8');

      for (const { family, re } of SEMANTIC_DEFINITION_PATTERNS) {
        for (const match of content.matchAll(re)) {
          const symbol = SEMANTIC_SYMBOL_RE.exec(match[0])?.[1];
          if (!symbol) continue;
          if (SEMANTIC_DEFINITION_WHITELIST.get(`${rel}#${symbol}`)?.trim())
            continue;
          violations.push({
            ruleId: 'R48-001',
            severity: 'error',
            file: rel,
            line: content.slice(0, match.index ?? 0).split('\n').length,
            message: `${family}「${symbol}」是白名单外的定义点（同一语义多份实现 ⇒ 权威实现不唯一）`,
            suggestion:
              '优先复用既有实现（如 @openliri/infra/utils/withRetry）；确属不同语义，请在 scripts/lint-architecture.ts 的 SEMANTIC_DEFINITION_WHITELIST 登记「路径#符号 → 一行理由」',
          });
        }
      }

      if (!ERROR_MODULE_SHELL_FILE_RE.test(file)) continue;
      // 屏蔽注释后再判实现体，避免文档示例被误判
      const code = content
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      const impl = ERROR_MODULE_SHELL_IMPLEMENTATION_RE.exec(code);
      if (!impl) continue;
      if (ERROR_MODULE_SHELL_EXCEPTIONS.get(rel)?.trim()) continue;
      violations.push({
        ruleId: 'R48-001',
        severity: 'error',
        file: rel,
        line: code.slice(0, impl.index ?? 0).split('\n').length,
        message:
          '错误码 / 错误类型模块出现实现体（应只做纯转出 export … from / export type）',
        suggestion:
          '把实现收敛到唯一定义点（如 @openliri/kernel/errorCodes），本文件只保留转出；存量例外须在 ERROR_MODULE_SHELL_EXCEPTIONS 登记理由',
      });
    }
  }
  return violations;
}

/**
 * **门禁可解释性**（2026-10-31，`dev_docs/20261031/deepseek建议.md` §3）。
 *
 * 每条规则分组各打印一次「为什么是问题」，避免开发者只看到"某处违规"却不理解后果、
 * 进而只想去绕过它。精确条目优先，其余按**规则族**给一句通例。
 * 修法（`suggestion`）仍逐条给出；完整定义见 `.trae/rules/architecture-compliance.md`。
 */
/** 打印单条规则的「为什么是问题」（无匹配则不打印，绝不编造说明；文案见 `lib/ruleWhy`） */
const DYNAMIC_CROSS_LAYER_BASELINE_REL =
  '.trae/architecture/dynamic-cross-layer-baseline.json';

function groupDynamicCrossLayerRefs(
  refs: DynamicCrossLayerRef[]
): Map<string, { count: number; sample: string }> {
  const grouped = new Map<string, { count: number; sample: string }>();
  for (const r of refs) {
    const key = `${r.srcModule} -> ${r.tgtModule}`;
    const cur = grouped.get(key);
    if (cur) cur.count++;
    else grouped.set(key, { count: 1, sample: r.file });
  }
  return grouped;
}

function evaluateDynamicCrossLayer(
  projectDir: string,
  refs: DynamicCrossLayerRef[]
): RuleViolation[] {
  if (refs.length === 0) return [];
  const grouped = groupDynamicCrossLayerRefs(refs);
  const baselinePath = join(projectDir, DYNAMIC_CROSS_LAYER_BASELINE_REL);
  const today = new Date().toISOString().slice(0, 10);
  const list = [...grouped.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .map(([key, v]) => `    - ${key} × ${v.count}（如 ${v.sample}）`)
    .join('\n');
  const requireRefs = refs.filter((r) => r.kind === 'require').length;
  const violations: RuleViolation[] = [
    {
      ruleId: 'R00-003',
      severity: 'warning',
      file: 'app/src (全局)',
      message: `存在 ${refs.length} 处**动态 / 延迟导入**（import('…') / require('…')）造成的跨层引用${
        requireRefs > 0 ? `（其中 require('…') 形式 ${requireRefs} 处）` : ''
      }，覆盖 ${grouped.size} 个「源模块 → 目标模块」组合 —— 门禁 R00-001/R03-002 的 from 正则匹配不到（盲区）；存量基线内仅告警，新增/增长/过期按 ERROR 阻断`,
      suggestion: `下列依赖**真实存在**但静态正则看不见。按（源模块 → 目标模块）聚合（合计 ${refs.length} 处）：\n${list}\n基线：${DYNAMIC_CROSS_LAYER_BASELINE_REL}（棘轮，只降不升；过期 fail-closed）`,
    },
  ];

  if (!existsSync(baselinePath)) {
    violations.push({
      ruleId: 'R00-003',
      severity: 'error',
      file: DYNAMIC_CROSS_LAYER_BASELINE_REL,
      message: '缺少动态跨层引用基线（fail-closed）：无法判断新增是否已登记',
      suggestion:
        '生成/刷新基线：bun run scripts/lint-architecture.ts --update-dynamic-cross-layer --reason "<理由>" --expires=YYYY-MM-DD',
    });
    return violations;
  }

  let baseline: DynamicCrossLayerBaseline;
  try {
    const parsed = JSON.parse(readFileSync(baselinePath, 'utf-8'));
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.combos !== 'object' ||
      parsed.combos === null
    ) {
      throw new Error('缺少 combos 对象');
    }
    baseline = parsed as DynamicCrossLayerBaseline;
  } catch (err) {
    violations.push({
      ruleId: 'R00-003',
      severity: 'error',
      file: DYNAMIC_CROSS_LAYER_BASELINE_REL,
      message: `动态跨层基线解析失败（fail-closed）：${String(err)}`,
      suggestion: '修复基线 JSON 或重新生成基线后再运行',
    });
    return violations;
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(baseline.expiresAt ?? '')) {
    violations.push({
      ruleId: 'R00-003',
      severity: 'error',
      file: DYNAMIC_CROSS_LAYER_BASELINE_REL,
      message: '动态跨层基线缺少合法 expiresAt（YYYY-MM-DD，fail-closed）',
      suggestion: '修复基线 expiresAt 或 --update-dynamic-cross-layer 重新生成',
    });
  } else if (baseline.expiresAt < today) {
    violations.push({
      ruleId: 'R00-003',
      severity: 'error',
      file: DYNAMIC_CROSS_LAYER_BASELINE_REL,
      message: `动态跨层基线已过期（${baseline.expiresAt} < ${today}）：需清偿存量或重新评审`,
      suggestion:
        '按 issue #77 消除动态跨层引用；确需延期须 --update-dynamic-cross-layer --reason 并更新到期日',
    });
  }

  const hints: string[] = [];
  for (const [key, actual] of grouped) {
    const baseCount = baseline.combos[key]?.count ?? 0;
    if (baseCount === 0) {
      violations.push({
        ruleId: 'R00-003',
        severity: 'error',
        file: actual.sample,
        message: `新增动态跨层引用: ${key} × ${actual.count}（如 ${actual.sample}）`,
        suggestion:
          '改为组合根 / SPI 端口注入，或经评审后登记基线（--update-dynamic-cross-layer --reason ... --expires ...）',
      });
    } else if (actual.count > baseCount) {
      violations.push({
        ruleId: 'R00-003',
        severity: 'error',
        file: actual.sample,
        message: `动态跨层引用增长: ${key} ${baseCount} → ${actual.count}（如 ${actual.sample}）`,
        suggestion: '只降不升：消除新增的那一处动态跨层导入，或改为端口注入',
      });
    } else if (actual.count < baseCount) {
      hints.push(`${key}: ${baseCount} → ${actual.count}`);
    }
  }
  for (const [key, b] of Object.entries(baseline.combos)) {
    if (!grouped.has(key)) hints.push(`${key}: ${b.count} → 0`);
  }
  if (baseline.total && refs.length < baseline.total) {
    hints.push(`总数: ${baseline.total} → ${refs.length}`);
  }
  if (hints.length > 0) {
    console.log(
      `R00-003 基线可下调提示（只降不升）:\n  - ${hints.join('\n  - ')}`
    );
  }
  return violations;
}

function writeDynamicCrossLayerBaseline(
  projectDir: string,
  refs: DynamicCrossLayerRef[],
  reason: string,
  expiresAt: string
): string {
  const grouped = groupDynamicCrossLayerRefs(refs);
  const combos: Record<string, { count: number }> = {};
  for (const [key, v] of grouped) combos[key] = { count: v.count };
  const baseline: DynamicCrossLayerBaseline = {
    version: 1,
    note: 'R00-003 动态跨层引用棘轮基线：key=srcModule -> tgtModule，count=存量上限；只降不升，新增/增长/过期按 error 阻断。',
    generatedAt: new Date().toISOString(),
    reason,
    expiresAt,
    total: refs.length,
    combos,
  };
  const baselinePath = join(projectDir, DYNAMIC_CROSS_LAYER_BASELINE_REL);
  mkdirSync(dirname(baselinePath), { recursive: true });
  writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);
  return baselinePath;
}

function printRuleWhy(ruleId: string): void {
  const why = explainRule(ruleId);
  if (why) console.log(`  ℹ️ 为什么是问题: ${why}`);
  console.log('  ℹ️ 规则定义: .trae/rules/architecture-compliance.md');
}

async function main(): Promise<void> {
  // 项目根目录解析（AR-2，2026-10-06）：
  //   ① 显式覆盖：PYAPP_PROJECT_DIR 优先（CI / 特殊布局）；
  //   ② 默认：**由本脚本位置推导**（`scripts/` 的上级 = 仓库根），而非 `process.cwd()`。
  //      用 cwd 会使行为随调用方漂移：从 `app/` 运行时解析出 `app/app/tsconfig.json`，
  //      命中 `existsSync` 判否后**静默 return** ⇒ 检查形同关闭（实测 R05-007 从未真正执行）；
  //      同时 `app/package.json` 的 `PYAPP_PROJECT_DIR=..` 为 bash 式前缀赋值，Windows 下不生效。
  // 归一为**绝对路径**后注入检查器——检查器内定位仓库文件一律用它。
  const projectDir = resolve(
    process.env.PYAPP_PROJECT_DIR || resolve(__dirname, '..')
  );
  // G1（2026-11-12）：**每包独立扫描根**各跑一遍全部规则（既有手法，内核/infra 先例见下），
  // 根列表收敛到 `scripts/lib/sourceRoots.ts` **单一事实源** —— 新增/迁出包自动纳入，
  // 不再逐个手加实例。修因：`service` 包迁出后一直没加实例 ⇒ 其文件不参与本文件规则
  // （只有 R8 包边界守着），属 AR-3「门禁不得因搬目录而静默失焦」。
  const sourceRoots = resolveSourceRoots(projectDir);
  const appRoot = sourceRoots.find((root) => root.name === 'app');

  if (!appRoot) {
    const appSrc = resolve(projectDir, 'app', 'src');
    console.error(`错误: 找不到 src 目录: ${appSrc}`);
    console.error('请在项目根目录运行或设置 PYAPP_PROJECT_DIR 环境变量');
    process.exit(2);
  }

  const violations: RuleViolation[] = [];
  const rootLinters: ArchitectureLinter[] = [];
  // 顺序：`app` 在前、`packages` 按名升序（`sourceRoots` 已保证）。
  // 不并入 app 实例：包内文件的模块归属须相对包根解析（`external/sqlite3.ts`，与 `lint:infra`
  // 同口径），并入后会被按 `app/src/<模块>` 目录结构误判；独立根下 `relative(srcPath)` 天然正确。
  for (const root of sourceRoots) {
    const rootLinter = new ArchitectureLinter(root.path, projectDir);
    rootLinters.push(rootLinter);
    violations.push(...(await rootLinter.runAll()));
    // AR-3（2026-12-10，真机 `session_mxhlesj1a944eadb81`）：主扫描根 0 文件 ⇒ 门禁失效，
    // 不得继续打印"所有架构合规检查通过"。包根允许为空（纯类型包等），只断言 app。
    if (root.name === 'app' && rootLinter.getScannedFileCount() === 0) {
      console.error(
        `错误: app 扫描面为空（0 个 TypeScript 文件）: ${root.path}`
      );
      console.error(
        '（门禁未真正执行，按失败处理；请确认 app/src 与路径解析）'
      );
      process.exit(1);
    }
  }

  // R00-003：汇总所有扫描根后统一做棘轮比较（基线只降不升，新增/增长/过期阻断）
  const dynamicCrossLayerRefs = rootLinters.flatMap((l) =>
    l.getDynamicCrossLayerRefs()
  );
  const cliArgs = process.argv.slice(2);
  if (cliArgs.includes('--update-dynamic-cross-layer')) {
    const readArg = (name: string): string | undefined => {
      const pref = `${name}=`;
      const eq = cliArgs.find((a) => a.startsWith(pref));
      if (eq) return eq.slice(pref.length);
      const idx = cliArgs.indexOf(name);
      return idx >= 0 ? cliArgs[idx + 1] : undefined;
    };
    const reason = (readArg('--reason') ?? '').trim();
    if (!reason) {
      console.error('❌ --update-dynamic-cross-layer 必须带 --reason "<理由>"');
      process.exit(2);
    }
    let expiresAt = readArg('--expires');
    if (!expiresAt) {
      const d = new Date();
      d.setUTCDate(d.getUTCDate() + 90);
      expiresAt = d.toISOString().slice(0, 10);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(expiresAt)) {
      console.error(`❌ --expires 格式必须为 YYYY-MM-DD，收到：${expiresAt}`);
      process.exit(2);
    }
    const written = writeDynamicCrossLayerBaseline(
      projectDir,
      dynamicCrossLayerRefs,
      reason,
      expiresAt
    );
    console.log(
      `✅ 动态跨层基线已生成: ${written}（${dynamicCrossLayerRefs.length} 处 / ${
        groupDynamicCrossLayerRefs(dynamicCrossLayerRefs).size
      } 组，到期 ${expiresAt}）`
    );
    process.exit(0);
  }
  violations.push(
    ...evaluateDynamicCrossLayer(projectDir, dynamicCrossLayerRefs)
  );
  // P0-5: 前端高频路径 store 订阅检查（独立扫描 client/src，不并入 app/src 扫描集）
  violations.push(...checkFrontendStoreSubscription(projectDir));
  // R13-001（2026-12-09，工具层拆包扫尾 P5）：app/src/tools 只允许装配 / 执行基础设施
  violations.push(...checkAppToolImplementationWhitelist(projectDir));
  // R48-001（2026-12-13，错误体系归一 P2/P3）：语义单一定义点（重试判定 / 错误分型 / 错误码壳）
  violations.push(...checkSemanticSingleDefinitionPoint(projectDir));

  const errors = violations.filter((v) => v.severity === 'error');
  const warnings = violations.filter((v) => v.severity === 'warning');

  console.log(`\n========== 架构合规检查结果 ==========`);
  console.log(
    `错误: ${errors.length}  警告: ${warnings.length}  总计: ${violations.length}`
  );
  console.log(`========================================\n`);

  // 按规则 ID 分组输出
  const byRule = new Map<string, RuleViolation[]>();
  for (const v of violations) {
    if (!byRule.has(v.ruleId)) byRule.set(v.ruleId, []);
    byRule.get(v.ruleId)!.push(v);
  }

  for (const [ruleId, items] of byRule) {
    const icon = items.some((v) => v.severity === 'error') ? '❌' : '⚠️';
    console.log(`${icon} [${ruleId}] ${items.length} 条违规:`);
    for (const v of items.slice(0, 5)) {
      console.log(`  - ${v.file}`);
      console.log(`    ${v.message}`);
      console.log(`    建议: ${v.suggestion}`);
    }
    if (items.length > 5) {
      console.log(`  ... 及其他 ${items.length - 5} 条`);
    }
    printRuleWhy(ruleId);
    console.log('');
  }

  console.log(`========================================`);
  console.log(`规则定义: .trae/rules/architecture-compliance.md`);
  console.log(`========================================\n`);

  if (errors.length > 0) {
    console.log('存在 ERROR 级别违规，请修复后重新提交。');
    process.exit(1);
  } else if (warnings.length > 0) {
    console.log('存在 WARNING 级别违规，建议在后续迭代中修复。');
    process.exit(0);
  } else {
    console.log('✅ 所有架构合规检查通过！');
    process.exit(0);
  }
}

main().catch((err: Error) => {
  console.error('检查器运行时错误:', err.message);
  process.exit(2);
});
