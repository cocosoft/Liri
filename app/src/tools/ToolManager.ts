/**
 * 工具管理模块
 * 融合 CC 源码的 EventEmitter、事件系统、初始化、启/禁用能力
 */

import { EventEmitter } from 'events';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';
import { Tool, type ToolResult } from './types/Tool';
import { createToolResult } from './types/ToolResult';
import {
  applyAliasInputDefaults,
  findMissingRequiredParams,
  ToolUtils,
  TOOL_INPUT_INVALID_ERROR_CODE,
} from '@openliri/tool-base/utils/ToolUtils';
// 2026-10-27：缺参文案与诊断共用（含"参数 JSON 被截断"的可操作建议）
import {
  ARG_PARSE_ERROR_KEY,
  describeMissingRequiredParams,
  stripArgParseErrorKey,
} from '@openliri/infra/utils/toolContract/argParseError';
// F5（2026-11-22）：执行入口统一超时 + 取消（HTTP / CLI / 语音共用）
import { runWithToolDeadline } from '@openliri/tool-base/utils/toolDeadline';
import { guardShieldedToolCall } from '@openliri/tool/shieldGuard';
import {
  isValidOutputJsonSchema,
  OUTPUT_SCHEMA_DECLARATION_MISSING_CODE,
} from '@openliri/infra/utils/toolContract/outputSchemaValidation';
import { ToolFactory } from './ToolFactory';
import { setAgentToolManager } from '@openliri/tool-agent';
import { ToolRegistry, getToolRegistry, suggestToolName } from './ToolRegistry';
import { profileCheckpoint } from '@openliri/infra/performance/StartupProfiler';
import { optimizedExecuteTool } from './utils/OptimizedToolManagerUtils.js';
import {
  isDeferredTool,
  getDeferredTools,
  getNonDeferredTools,
  shouldEnableToolSearch,
} from '@openliri/tool/utils/toolSearch';
import { LazyModuleLoader, globalEventBus } from '@openliri/kernel';
import {
  isModelCompactionEnabled,
  normalizeModelCompactionSetting,
  MODEL_COMPACTION_SETTINGS_KEY,
} from '@openliri/infra/config/modelCompactionSetting';
import { BUILTIN_TOOL_FACTORIES } from './factories/builtinToolRegistry';
import { ToolLazyWrapper } from './utils/ToolLazyWrapper';
import { getBuiltinToolLoaders } from './utils/ToolManagerUtils.js';
import { ToolDefinitionAdapter } from '@openliri/tool/utils/ToolDefinitionAdapter';
import type { ToolInfo } from './types/Tool';
import type {
  ToolPolicy,
  PolicyContext,
  PolicyResult,
} from '@openliri/tool/policy/ToolPolicy';
import { getDefaultToolPolicyPipeline } from '@openliri/tool/policy/defaultPipeline';
import { ToolPolicyPipeline } from '@openliri/tool/policy/ToolPolicyPipeline';
// P0-1（2026-11-11）：**执行入口统一授权**——CLI / 语音 / 工作流经本方法执行工具，
// 此前只做 shield + DefaultToolPolicy（缺省 owner）⇒ RBAC / ask 规则 / 权限档全部失效。
import {
  authorizeToolCall,
  checkPlanModeToolAccess,
  getEffectivePermissionRoles,
  PermissionManager,
} from '@openliri/infra/permission';
import { resolveEffectiveWorkMode } from '@openliri/infra/utils/contracts/workMode';
import { getRequestPrincipal } from '@openliri/kernel/identity/requestScope.js';
import type {
  ToolDefinition,
  ToolImplementation,
  ToolRegistration,
  ToolStats,
  ToolExecutionContext,
  ToolExecutionResult,
} from '@openliri/infra/utils/toolContract/ToolTypes';
import type { ToolUseContext } from './types/ToolUseContext';

import { getLogger } from '@openliri/infra/monitoring';
import { setToolInstanceResolver } from './toolInstanceResolver';
import { executeToolWithManager } from './utils/toolManagerExecute';

const logger = getLogger('tools:ToolManager');

// 2026-10-23（madge 断环）：反向登记"按名取真身"的解析器。
// 下游 `resolveAgentToolInstance` 不再静态 import 本模块（原静态环：
// ToolManager → ToolFactory → builtinToolRegistry → AgentsListTool → resolveAgentToolInstance）。
// 闭包延迟执行 ⇒ 不改变单例的惰性构造时机。
setToolInstanceResolver((name) => getToolManager().getToolInstance(name));
/**
 * 工具管理器选项
 */
export interface ToolManagerOptions {
  loadBuiltinTools?: boolean;
  registry?: ToolRegistry;
  factory?: ToolFactory;
}

/**
 * 内置工具加载器类型
 * 接收 ToolFactory 返回工具或 null
 */
type BuiltinToolLoader = (factory: ToolFactory) => Tool | null;

/**
 * 工具管理器 — 兼容门面（2026-09-01 W1 归一化后定位）
 *
 * 职责边界：
 * - **注册入口**：❌ 不是注册入口。工具注册统一走 `getToolRegistry()`（全局单例）。
 *   本类构造统一 `options.registry || getToolRegistry()`，所有实例共享同一注册表。
 * - **保留能力**：执行管线（executeTool 带策略过滤）、内置工具懒加载（ensureToolsLoaded）、
 *   启/禁用与事件系统。45 处消费方（CLI 命令 / CoreAPIImpl / MCP 桥接）依赖这些能力。
 * - **非 @deprecated**：仍是执行/查询的主消费 API；长期保留为兼容门面。
 */
export class ToolManager extends EventEmitter {
  private registry: ToolRegistry;
  private factory: ToolFactory;
  private _loadDeferred: boolean;
  private _toolsLoaded: boolean = false;
  private _toolLoaders: BuiltinToolLoader[] = [];
  private _policyPipeline: ToolPolicyPipeline;
  private _defaultPolicyContext: PolicyContext = { userRole: 'owner' };
  // F14（2026-11-22）：禁用状态已收口到 ToolRegistry（唯一事实源）
  private _initialized: boolean = false;
  private _registrationMeta = new Map<
    string,
    { registeredAt: Date; updatedAt: Date }
  >();

  /**
   * 构造函数
   */
  constructor(options: ToolManagerOptions = {}) {
    super();
    this.setMaxListeners(100);

    profileCheckpoint('tool_manager_constructor_start');
    // 统一使用全局 ToolRegistry 单例作为唯一注册入口；
    // 显式传入 registry 时保持隔离，但不覆盖全局。
    this.registry = options.registry || getToolRegistry();
    this.factory = options.factory || new ToolFactory();

    // 记录是否需要按需加载，但不立即执行
    this._loadDeferred = options.loadBuiltinTools !== false;

    // 自动注入内置工具加载器（延迟获取，避免与 ToolFactory 的循环依赖）
    this._toolLoaders = getBuiltinToolLoaders();

    // issue #2052：settings.modelCompaction 运行期切换后同步 context_compact 注册
    globalEventBus.subscribe(
      'config:changed',
      (payload?: { key?: unknown; value?: unknown }) => {
        if (payload?.key === MODEL_COMPACTION_SETTINGS_KEY) {
          this.syncModelCompactionTool(payload.value);
        }
      }
    );

    // A2-a（2026-10-18）：与 ToolRegistry 共享同一默认策略管道；
    // 默认上下文 owner ⇒ GuestReadOnlyPolicy 放行，保持既有行为。
    this._policyPipeline = getDefaultToolPolicyPipeline();

    profileCheckpoint('tool_manager_constructor_end');
  }

  /**
   * 设置策略管道
   * 替换默认的允许所有策略，启用细粒度工具访问控制
   */
  setPolicyPipeline(pipeline: ToolPolicyPipeline): void {
    this._policyPipeline = pipeline;
  }

  /**
   * 获取当前策略管道
   */
  getPolicyPipeline(): ToolPolicyPipeline {
    return this._policyPipeline;
  }

  /**
   * 设置默认策略上下文
   * 用于 getTool / getAllTools 等无上下文参数的方法调用
   */
  setDefaultPolicyContext(context: PolicyContext): void {
    this._defaultPolicyContext = context;
  }

  /**
   * 获取默认策略上下文
   */
  getDefaultPolicyContext(): PolicyContext {
    return { ...this._defaultPolicyContext };
  }

  /**
   * 检查工具是否通过策略允许
   * @param tool 工具实例
   * @param context 策略上下文（可选，使用默认上下文）
   * @returns 策略决策结果
   */
  checkToolPolicy(tool: Tool, context?: PolicyContext): PolicyResult {
    const ctx = context ?? this._defaultPolicyContext;
    return this._policyPipeline.evaluate(tool, ctx);
  }

  /**
   * 批量检查工具策略
   */
  checkToolsPolicy(tools: Tool[], context?: PolicyContext): PolicyResult[] {
    const ctx = context ?? this._defaultPolicyContext;
    return this._policyPipeline.evaluateBatch(tools, ctx);
  }

  /**
   * 设置内置工具加载器列表
   * 由外部传入（如 ToolManagerUtils.builtinToolLoaders），
   * 避免在此处直接导入 ToolManagerUtils 产生循环依赖
   */
  setToolLoaders(loaders: BuiltinToolLoader[]): void {
    this._toolLoaders = loaders;
  }

  /**
   * 确保内置工具已加载
   * 逐工具注册元信息 + LazyModuleLoader，首次 execute() 才创建实例
   */
  private ensureToolsLoaded(): void {
    if (!this._loadDeferred || this._toolsLoaded) return;

    profileCheckpoint('tool_manager_load_builtin_tools_start');

    // 以 loaders 方式加载每个工具（失败时保持未加载状态，允许重试）
    if (this._toolLoaders.length > 0) {
      this.registerBuiltinToolsFromLoaders();
    }
    this._toolsLoaded = true;

    profileCheckpoint('tool_manager_load_builtin_tools_end');
  }

  /** issue #2052：运行期同步模型主动压缩工具的注册状态 */
  private syncModelCompactionTool(value?: unknown): void {
    if (!this._toolsLoaded) return;
    const enabled =
      value !== undefined
        ? normalizeModelCompactionSetting(value)
        : isModelCompactionEnabled();
    const existing = this.registry.getTool('context_compact');
    if (enabled && !existing) {
      try {
        const creator = (
          BUILTIN_TOOL_FACTORIES as unknown as Record<
            string,
            ((factory: ToolFactory) => Tool) | undefined
          >
        ).createContextCompactTool;
        const tool = creator?.(this.factory);
        if (tool) this.registry.registerTool(tool);
      } catch (error) {
        void handleError(
          error instanceof Error ? error : new Error(String(error)),
          { module: 'tools:ToolManager', action: 'syncModelCompactionTool' }
        );
      }
    } else if (!enabled && existing) {
      this.registry.unregisterTool('context_compact');
    }
  }

  /**
   * 从加载器列表注册内置工具（每个工具独立懒加载）
   */
  private registerBuiltinToolsFromLoaders(): void {
    for (const loader of this._toolLoaders) {
      try {
        const tool = loader(this.factory);
        if (!tool) continue;

        const metadata = tool.getInfo();

        // #1617：启动加载期 fail-loud —— 模型可见工具必须声明合法 outputJsonSchema。
        // 此前 ensureToolsLoaded 吞掉异常 ⇒ 缺声明的工具静默缺席或下游回落占位 schema。
        const declaredOutput =
          metadata.outputJsonSchema ?? tool.outputJsonSchema;
        if (!isValidOutputJsonSchema(declaredOutput)) {
          throw new AppError(
            `Tool missing valid outputJsonSchema declaration: ${metadata.name}`,
            ErrorCategory.VALIDATION,
            ErrorSeverity.HIGH,
            OUTPUT_SCHEMA_DECLARATION_MISSING_CODE
          );
        }

        // 预先评估 requiresUserInteraction 标志，避免懒加载后无法同步获取
        const requiresUserInteraction =
          typeof tool.requiresUserInteraction === 'function'
            ? tool.requiresUserInteraction()
            : false;

        const lazyLoader = new LazyModuleLoader<Tool>(() => {
          const instance = loader(this.factory);
          if (!instance) {
            throw new AppError(
              `工具 ${metadata.name} 加载失败`,
              ErrorCategory.EXECUTION,
              ErrorSeverity.HIGH,
              '1004'
            );
          }
          return instance;
        });

        const wrapper = new ToolLazyWrapper(
          metadata,
          lazyLoader,
          requiresUserInteraction
        );
        this.registry.registerTool(wrapper);
      } catch (error) {
        // #1617：schema 声明/合法性问题必须 fail-loud（不得被"单个工具失败不阻塞"吞掉）；
        // 其余加载失败保持既有隔离语义。
        if (
          error instanceof AppError &&
          error.code === OUTPUT_SCHEMA_DECLARATION_MISSING_CODE
        ) {
          throw error;
        }
        continue;
      }
    }
  }

  /**
   * 加载内置工具
   * 可显式调用以触发加载
   */
  loadBuiltinTools(): void {
    this._loadDeferred = true;
    this.ensureToolsLoaded();
  }

  /**
   * 注册工具
   * @param tool 工具
   */
  registerTool(tool: Tool): void {
    this.registry.registerTool(tool);
  }

  /**
   * 注册多个工具
   * @param tools 工具列表
   */
  registerTools(tools: Tool[]): void {
    this.registry.registerTools(tools);
  }

  /**
   * 获取工具
   * @param name 工具名称
   * @returns 工具或undefined
   */
  getTool(name: string): Tool | undefined {
    this.ensureToolsLoaded();
    return this.registry.getTool(name);
  }

  /**
   * R6（2026-09-22）：获取**真实工具实例**（穿透 `ToolLazyWrapper`）。
   *
   * 与 `getTool()` 的区别：`getTool()` 返回注册表里的对象（内置工具是懒加载包装器），
   * 其 `instanceof 具体工具类` **恒为 false** —— 控制面/命令层按具体类型消费时会全部落空
   * （AgentTool 的三处入口因此恒返回 null，`/v1/agents/*` 全量 503）。
   *
   * **不改 `getTool()` 语义**：列表/懒加载/元信息读取仍依赖包装器（避免加载全部工具）。
   * 本方法只服务"确实需要真身"的调用方，拿不到真身时**回退返回包装器**
   * （由调用方按能力判定，见各处入口的鸭子类型检查）。
   */
  getToolInstance<T extends Tool = Tool>(name: string): T | undefined {
    const tool = this.getTool(name);
    if (!tool) return undefined;
    const unwrapped = (
      tool as unknown as { unwrap?: () => Tool | null }
    ).unwrap?.();
    return (unwrapped ?? tool) as T;
  }

  /**
   * 获取所有工具
   * @returns 工具列表
   */
  getAllTools(): Tool[] {
    this.ensureToolsLoaded();
    return Array.from(this.registry.getTools().values());
  }

  /**
   * 获取策略允许的工具（按策略过滤后）
   * @param context 策略上下文（可选，使用默认上下文）
   * @returns 策略允许的工具列表
   */
  getAllowedTools(context?: PolicyContext): Tool[] {
    const allTools = this.getAllTools();
    const ctx = context ?? this._defaultPolicyContext;
    return allTools.filter(
      (tool) => this._policyPipeline.evaluate(tool, ctx).allowed
    );
  }

  /**
   * 获取策略允许的指定工具
   * @param name 工具名称
   * @param context 策略上下文（可选，使用默认上下文）
   * @returns 策略允许的工具或 undefined
   */
  getAllowedTool(name: string, context?: PolicyContext): Tool | undefined {
    const tool = this.getTool(name);
    if (!tool) return undefined;

    const ctx = context ?? this._defaultPolicyContext;
    const result = this._policyPipeline.evaluate(tool, ctx);
    if (!result.allowed) return undefined;

    return tool;
  }

  /**
   * 删除工具
   * @param name 工具名称
   * @returns 是否成功
   */
  unregisterTool(name: string): boolean {
    this.ensureToolsLoaded();
    const existing = this.registry.getTool(name);
    if (!existing) return false;
    const resolved = this.registry.resolveRegisteredName(name);
    this.registry.removeTool(resolved || name);
    return true;
  }

  /**
   * 必填参数预检（**不执行、不授权**）。
   *
   * 供 HTTP/CoreAPI 入口在**发审批卡之前**调用：缺参调用注定失败，
   * 不应先向用户要一次批准（真机实测：`bash {}` 经 HTTP 直调留下无意义审批卡）。
   *
   * @returns 缺参失败结果；参数齐全 / 工具不存在 ⇒ `null`（不存在由调用方按 `not_found` 处理）
   */
  validateToolInput(name: string, input: unknown): ToolResult | null {
    this.ensureToolsLoaded();
    const tool = this.getTool(name);
    if (!tool) return null;
    return this.buildMissingParamsFailure(tool, name, input);
  }

  /** 缺参失败结果（与执行入口共用同一文案与归因，避免两套口径） */
  private buildMissingParamsFailure(
    tool: Tool,
    name: string,
    input: unknown
  ): ToolResult | null {
    const normalizedInput = applyAliasInputDefaults(
      tool,
      name,
      input as Record<string, unknown>
    );
    const missingParams = findMissingRequiredParams(
      tool.params,
      normalizedInput
    );
    if (missingParams.length === 0) {
      // 2026-12-28（#1617）：无缺参后继续按声明 schema 校验枚举/边界/items 等约束；
      // 预检与执行入口共用该结果（schema 违规不必先发审批卡）。
      const schemaValidation = ToolUtils.validateInput(
        tool,
        (normalizedInput ?? {}) as Record<string, unknown>
      );
      if (schemaValidation.valid) return null;
      const message = schemaValidation.error ?? 'Invalid tool input';
      logger.warn(
        '工具调用入参不符合声明 schema，拒绝执行（HTTP/CoreAPI 路径）',
        {
          toolName: name,
          error: message,
        }
      );
      return createToolResult(null, {
        success: false,
        failureKind: 'tool_error',
        error: message,
        metadata: { errorCode: TOOL_INPUT_INVALID_ERROR_CODE },
        newMessages: [{ role: 'system', content: `Error: ${message}` }],
      });
    }
    // BUG-F（2026-10-27）：与 `ToolRegistry` 共用同一文案（含"参数被截断"的可操作建议）
    const detail = describeMissingRequiredParams(
      input as Record<string, unknown>,
      missingParams,
      tool.params.map((p) => p.name)
    );
    logger.warn('工具调用缺少必填参数，拒绝执行（HTTP/CoreAPI 路径）', {
      toolName: name,
      missingParams,
      receivedKeys: detail.receivedKeys,
      ...(detail.parseErr
        ? {
            argsParseFailed: true,
            argsRawLength: detail.parseErr.rawLength,
          }
        : {}),
    });
    return createToolResult(null, {
      success: false,
      // 2026-12-02（治理复核）：参数校验失败属 tool_error（此前 failureKind 空，
      // 事件层只能靠兜底；INV-EC-O2 要求如实归因）。
      failureKind: 'tool_error',
      error: detail.error,
      metadata: { errorCode: TOOL_INPUT_INVALID_ERROR_CODE },
      newMessages: [{ role: 'system', content: detail.systemContent }],
    });
  }

  /**
   * 执行工具
   * @param name 工具名称
   * @param input 工具输入
   * @param context 上下文
   * @param onProgress 进度回调
   * @returns 执行结果
   */
  async executeTool(
    name: string,
    input: any,
    context: any,
    onProgress?: any
  ): Promise<ToolResult> {
    return executeToolWithManager(
      {
        ensureToolsLoaded: () => this.ensureToolsLoaded(),
        getTool: (toolName) => this.getTool(toolName),
        getAllTools: () => this.getAllTools(),
        getRegistry: () => this.registry,
        isToolDisabled: (toolName) => this.isToolDisabled(toolName),
        getDefaultPolicyContext: () => this._defaultPolicyContext,
        evaluatePolicy: (tool, policyContext) =>
          this._policyPipeline.evaluate(tool, policyContext),
        buildMissingParamsFailure: (tool, toolName, toolInput) =>
          this.buildMissingParamsFailure(tool, toolName, toolInput),
      },
      name,
      input,
      context,
      onProgress
    );
  }
  /**
   * 获取工具工厂
   * @returns 工具工厂
   */
  getFactory(): ToolFactory {
    return this.factory;
  }

  /**
   * 获取工具注册表
   * @returns 工具注册表
   */
  getRegistry(): ToolRegistry {
    return this.registry;
  }

  /**
   * 获取延迟工具列表
   * @returns 延迟工具列表
   */
  getDeferredTools(): Tool[] {
    this.ensureToolsLoaded();
    return this.registry.getDeferredTools();
  }

  /**
   * 获取非延迟工具列表
   * @returns 非延迟工具列表
   */
  getNonDeferredTools(): Tool[] {
    this.ensureToolsLoaded();
    return this.registry.getNonDeferredTools();
  }

  /**
   * 检查工具是否为延迟工具
   * @param name 工具名称
   * @returns 是否为延迟工具
   */
  isDeferredTool(name: string): boolean {
    this.ensureToolsLoaded();
    return this.registry.isDeferredTool(name);
  }

  /**
   * 检查是否应该启用工具搜索
   * @param model 模型名称
   * @returns 是否启用
   */
  shouldEnableToolSearch(model: string): boolean {
    const tools = this.getAllTools();
    return shouldEnableToolSearch(model, tools);
  }

  /**
   * 初始化工具管理器
   * 加载内置工具并发出初始化完成事件
   */
  async initialize(): Promise<void> {
    if (this._initialized) return;

    this.ensureToolsLoaded();

    // 注入 AgentTool 的工具管理器引用（DI 模式，避免循环依赖）
    setAgentToolManager(() => this.getAllTools());

    // 加载成功后提交初始化状态，失败可重试
    this._initialized = true;

    this.emitToolEvent('initialized', {
      toolName: 'system',
      data: { message: 'ToolManager initialized' },
    });
  }

  /**
   * 启用工具
   */
  enableTool(toolName: string): void {
    this.ensureToolsLoaded();
    // F14：唯一事实源 = Registry（含别名归一）
    const tool = this.registry.getTool(toolName);
    if (!tool) {
      throw new AppError(
        `工具未找到: ${toolName}`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1005'
      );
    }
    this.registry.enableTool(tool.name);
    this.emitToolEvent('enabled', { toolName: tool.name, data: {} });
  }

  /**
   * 禁用工具
   */
  disableTool(toolName: string): void {
    this.ensureToolsLoaded();
    const tool = this.registry.getTool(toolName);
    if (!tool) {
      throw new AppError(
        `工具未找到: ${toolName}`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1005'
      );
    }
    this.registry.disableTool(tool.name);
    this.emitToolEvent('disabled', { toolName: tool.name, data: {} });
  }

  /**
   * 注册 CC 风格的工具定义 + 实现函数
   */
  registerDefinition(
    definition: ToolDefinition,
    implementation: ToolImplementation
  ): void {
    this.registry.registerDefinition(definition, implementation);
  }

  /**
   * 获取工具管理器状态
   */
  getStatus(): {
    initialized: boolean;
    toolCount: number;
    enabledTools: number;
    disabledTools: number;
  } {
    const tools = this.getAllTools();
    const enabledCount = tools.filter(
      (t) => !this.registry.isToolDisabled(t.name)
    ).length;
    return {
      initialized: this._initialized,
      toolCount: tools.length,
      enabledTools: enabledCount,
      disabledTools: tools.length - enabledCount,
    };
  }

  /**
   * 发出工具事件
   */
  private emitToolEvent(
    eventType: string,
    eventData: { toolName: string; data: Record<string, unknown> }
  ): void {
    this.emit(eventType, {
      ...eventData,
      timestamp: new Date(),
    });
  }

  /**
   * 检查工具是否已禁用
   */
  private isToolDisabled(name: string): boolean {
    return this.registry.isToolDisabled(name);
  }

  /**
   * 获取工具统计信息
   * @returns 工具统计信息
   */
  getToolStats(): ReturnType<ToolRegistry['getToolStats']> {
    this.ensureToolsLoaded();
    return this.registry.getToolStats();
  }

  /**
   * 将 Tool 实例转换为 CC 兼容的 ToolRegistration
   * 供 core/ToolManager.ts 包装类使用
   */
  toToolRegistration(tool: Tool): ToolRegistration {
    const info = tool.getInfo();
    const parameters = info.params.map((p) => ({
      name: p.name,
      type: p.type as 'string' | 'number' | 'boolean' | 'object' | 'array',
      description: p.description,
      required: p.required ?? false,
      default: p.default as string | undefined,
    }));
    const usage = this.registry.getToolUsageStats(info.name);
    const totalExecutions = usage?.usageCount ?? 0;
    const successfulExecutions = usage?.successCount ?? 0;
    const failedExecutions = usage?.failureCount ?? 0;
    const averageExecutionTime = usage?.averageExecutionTime ?? 0;
    const stats: ToolStats = {
      totalExecutions,
      successfulExecutions,
      failedExecutions,
      totalExecutionTime: averageExecutionTime * totalExecutions,
      averageExecutionTime,
      ...(usage?.lastUsed ? { lastExecutionTime: usage.lastUsed } : {}),
    };
    let times = this._registrationMeta.get(info.name);
    if (!times) {
      const now = new Date();
      times = { registeredAt: now, updatedAt: now };
      this._registrationMeta.set(info.name, times);
    }
    // issue #2165：委托真实 tool.execute 并映射结果，不再返回固定假成功
    const implementation = async (
      executionContext: ToolExecutionContext
    ): Promise<ToolExecutionResult> => {
      const startTime = new Date();
      try {
        const input = (executionContext?.parameters ?? {}) as Record<
          string,
          unknown
        >;
        const result = await tool.execute(
          input,
          executionContext as unknown as ToolUseContext
        );
        const endTime = new Date();
        const executionTime = endTime.getTime() - startTime.getTime();
        const success = result.success !== false && !result.error;
        const rawOutput =
          result.output !== undefined ? result.output : result.content;
        const output =
          typeof rawOutput === 'string'
            ? rawOutput
            : rawOutput !== undefined
              ? JSON.stringify(rawOutput)
              : '';
        return {
          success,
          output,
          ...(result.error ? { error: result.error } : {}),
          ...(result.failureKind ? { failureKind: result.failureKind } : {}),
          executionTime,
          startTime,
          endTime,
          stats: {
            executionCount: totalExecutions + 1,
            successfulExecutions: successfulExecutions + (success ? 1 : 0),
            failedExecutions: failedExecutions + (success ? 0 : 1),
            averageExecutionTime,
            totalExecutionTime: averageExecutionTime * totalExecutions,
          },
          logs: [],
        };
      } catch (error) {
        const endTime = new Date();
        const executionTime = endTime.getTime() - startTime.getTime();
        const message = error instanceof Error ? error.message : String(error);
        return {
          success: false,
          output: '',
          error: message,
          failureKind: 'tool_error',
          executionTime,
          startTime,
          endTime,
          stats: {
            executionCount: totalExecutions + 1,
            successfulExecutions,
            failedExecutions: failedExecutions + 1,
            averageExecutionTime,
            totalExecutionTime: averageExecutionTime * totalExecutions,
          },
          logs: [],
        };
      }
    };
    return {
      definition: {
        name: info.name,
        description: info.description,
        parameters,
        enabled: info.enabled,
        timeout: undefined,
        config: undefined,
        version: undefined,
      },
      implementation,
      status: this.registry.isToolDisabled(info.name) ? 'disabled' : 'enabled',
      registeredAt: times.registeredAt,
      updatedAt: times.updatedAt,
      stats,
    };
  }
}

/**
 * 工具管理器实例（惰性初始化）
 * 避免与 AgentTool 等工具的循环依赖导致 ReferenceError
 */
let _toolManagerInstance: ToolManager | null = null;

/**
 * 获取或创建工具管理器实例
 */
function getOrCreateToolManager(): ToolManager {
  if (!_toolManagerInstance) {
    _toolManagerInstance = new ToolManager();
  }
  return _toolManagerInstance;
}

/**
 * 获取工具管理器
 * @returns 工具管理器
 */
export function getToolManager(): ToolManager {
  return getOrCreateToolManager();
}

/**
 * 执行工具
 * @param name 工具名称
 * @param input 工具输入
 * @param context 上下文
 * @param onProgress 进度回调
 * @returns 执行结果
 */
export async function executeTool(
  name: string,
  input: any,
  context: any,
  onProgress?: any
): Promise<ToolResult> {
  return await getOrCreateToolManager().executeTool(
    name,
    input,
    context,
    onProgress
  );
}

/**
 * 注册工具
 * @param tool 工具
 */
export function registerTool(tool: Tool): void {
  getOrCreateToolManager().registerTool(tool);
}

/**
 * 注册多个工具
 * @param tools 工具列表
 */
export function registerTools(tools: Tool[]): void {
  getOrCreateToolManager().registerTools(tools);
}

/**
 * 创建工具管理器
 * @param options 工具管理器选项
 * @returns 工具管理器
 */
export function createToolManager(
  options: ToolManagerOptions = {}
): ToolManager {
  return new ToolManager(options);
}
