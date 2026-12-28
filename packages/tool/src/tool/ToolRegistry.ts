/**
 * 工具注册表
 * 负责工具的注册、获取、搜索等操作
 */
import {
  Tool,
  ToolInfo,
  ToolTag,
  type ToolParam,
} from '@openliri/infra/utils/toolContract/Tool';
import {
  ToolResult,
  createToolResult,
} from '@openliri/infra/utils/toolContract/ToolResult';
// P2-1（2026-11-22，G5）：出参契约校验（纯函数；与 ToolExecutor / LRO 共用）
import {
  validateToolOutputShape,
  buildOutputSchemaFailureResult,
} from '@openliri/infra/utils/toolContract/outputSchemaValidation';
import { TOOL_ERROR_CODES } from '@openliri/infra/utils/toolContract/toolErrorCodes';
import { guardShieldedToolCall } from './shieldGuard';
import { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import {
  isDeferredTool,
  getDeferredTools,
  getNonDeferredTools,
  calculateDeferredToolDescriptionChars,
} from './utils/toolSearch';
import { ToolDefinitionAdapter } from './utils/ToolDefinitionAdapter';
import {
  applyAliasInputDefaults,
  findMissingRequiredParams,
  ToolUtils,
  TOOL_INPUT_INVALID_ERROR_CODE,
} from '@openliri/tool-base/utils/ToolUtils';
// 2026-10-27：参数 JSON 解析失败的保留键诊断（适配器写入，缺参分支读取后剥除）
import {
  ARG_PARSE_ERROR_KEY,
  describeMissingRequiredParams,
  stripArgParseErrorKey,
} from '@openliri/infra/utils/toolContract/argParseError';
// F5（2026-11-22）：共同执行入口的统一超时 + 取消（派生 controller，避免幽灵执行）
import { runWithToolDeadline } from '@openliri/tool-base/utils/toolDeadline';
import type {
  ToolDefinition,
  ToolImplementation,
} from '@openliri/infra/utils/toolContract/ToolTypes';
import {
  isWireSafeToolName,
  toWireToolName,
} from '@openliri/tool-base/utils/toolNameCodec';
import { getDefaultToolPolicyPipeline } from './policy/defaultPipeline';
// S6（2026-11-28）：为权限层注入"工具名 → 声明"解析器（避免 infra 反向依赖工具域）
import { setPermissionToolResolver } from '@openliri/infra/permission/manager/toolDeclarationResolver';

import { getLogger } from '@openliri/infra/monitoring';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
// C-3b：模型侧参数描述走 T2 字段级资源链（用户 → 项目 → 包内 → 母语回退 → 源码兜底）
import {
  resolveToolParam,
  resolveToolDescription,
} from '@openliri/service/services/prompt/PromptVersionManager';
import { getSectionCacheLocale } from '@openliri/infra/constants';
import { resolveConfiguredLanguage } from '@openliri/infra/system/i18n/languageProfiles';
const logger = getLogger('tools:ToolRegistry');

/**
 * 未知工具名的**最近候选**（INV-EC-A4：拦截/失败必须可行动）。
 *
 * 真机（2026-12-07）：模型偶尔用训练语料里的名字（`read_file` / `edit_file`），
 * 只回 `Tool x not found` 会让它原样重试。这里按「分词集合相同」优先、编辑距离兜底
 * 给出一个候选；不做模糊自动执行（避免把拼写错误静默路由到错误工具）。
 */
export function suggestToolName(
  input: string,
  candidates: readonly string[]
): string | null {
  const normalize = (value: string) =>
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
  const target = normalize(input);
  if (!target) return null;
  const targetTokens = new Set(target.split('_').filter(Boolean));

  const editDistance = (a: string, b: string): number => {
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const next = [i];
      for (let j = 1; j <= b.length; j++) {
        next[j] = Math.min(
          (prev[j] ?? 0) + 1,
          (next[j - 1] ?? 0) + 1,
          (prev[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1)
        );
      }
      prev = next;
    }
    return prev[b.length] ?? Math.max(a.length, b.length);
  };

  let best: { name: string; score: number } | null = null;
  for (const raw of new Set(candidates)) {
    const candidate = normalize(raw);
    if (!candidate || candidate === target) continue;
    const candidateTokens = new Set(candidate.split('_').filter(Boolean));
    const sameTokens =
      targetTokens.size === candidateTokens.size &&
      [...targetTokens].every((token) => candidateTokens.has(token));
    const distance = editDistance(target, candidate);
    const threshold = Math.max(
      2,
      Math.floor(Math.max(target.length, candidate.length) * 0.34)
    );
    if (!sameTokens && distance > threshold) continue;
    const score = sameTokens ? 0 : distance;
    if (!best || score < best.score) best = { name: raw, score };
  }
  return best?.name ?? null;
}

export interface ToolSchema {
  name: string;
  description: string;
  input_schema: {
    type: 'object';
    properties: Record<string, unknown>;
    required: string[];
    /** oneOf/XOR 分组（每组 required；恰好满足一组） */
    oneOf?: Array<{ required: string[] }>;
  };
  /**
   * 出参结构。
   * - U-03（2026-10-19）：允许 `type: 'array'` —— `glob` 等工具的 `data` 本身就是数组，
   *   此前受 `type:'object'` 限制无法声明真实结构；
   * - U-03（2026-10-20）：允许**标量** `string | number | boolean` —— `file_convert` 的
   *   `data` 契约就是「一段 Markdown 文本」（`outputSchema = z.string()`），只能用标量表达。
   *
   * 不变量（由 `resolveToolOutputSchema` 运行时保证）：
   * - `type: 'object'` ⇒ 必有 `properties`；
   * - `type: 'array'` ⇒ `items` 可选；
   * - 标量 ⇒ 不带 `properties` / `items`。
   */
  output_schema: {
    type:
      | 'object'
      | 'array'
      | 'string'
      | 'number'
      | 'boolean'
      | Array<'object' | 'array' | 'string' | 'number' | 'boolean'>;
    properties?: Record<string, unknown>;
    items?: Record<string, unknown>;
    description?: string;
  };
  aliases?: string[];
  searchTips?: string[];
}

/**
 * 历史占位出参结构（未声明 `outputJsonSchema` 的工具沿用；U-03 2026-10-19 前所有工具都走这里）。
 * 每次返回新对象，避免调用方误改共享引用。
 */
function genericOutputSchema(): ToolSchema['output_schema'] {
  return {
    type: 'object',
    properties: {
      content: {
        type: 'string',
        description: 'Tool execution result content',
      },
    },
  };
}

/**
 * 取工具**声明的**模型可见出参结构。
 *
 * 合法形状：
 * - `type: 'object'` 且带 `properties`；
 * - `type: 'array'`（`items` 可选）—— 供 `glob` 这类「`data` 即数组」的工具声明（U-03 2026-10-19）；
 * - 标量 `string` / `number` / `boolean` —— 供 `file_convert` 这类「`data` 即文本」的工具声明（U-03 2026-10-20）。
 * 其余形状按"未声明"回退占位，**不阻断** schema 生成（与 `outputSchema` 的保守约定一致）。
 */
/** 递归投影 ToolParam 子结构（对象 properties / 数组 items；#1617 严格嵌套 schema） */
function projectToolParamSchema(
  toolName: string,
  path: string,
  param: ToolParam,
  locale: string | undefined
): Record<string, unknown> {
  const schema: Record<string, unknown> = {
    type: param.type,
    description: resolveToolParam(toolName, path, param.description, locale),
    ...(param.default !== undefined ? { default: param.default } : {}),
    ...(Array.isArray(param.enum) && param.enum.length > 0
      ? { enum: param.enum }
      : {}),
    ...(typeof param.minimum === 'number' ? { minimum: param.minimum } : {}),
    ...(typeof param.maximum === 'number' ? { maximum: param.maximum } : {}),
    ...(typeof param.minLength === 'number'
      ? { minLength: param.minLength }
      : {}),
    ...(typeof param.maxLength === 'number'
      ? { maxLength: param.maxLength }
      : {}),
    ...(param.additionalProperties !== undefined
      ? { additionalProperties: param.additionalProperties }
      : {}),
  };
  if (param.properties) {
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    for (const [key, sub] of Object.entries(param.properties)) {
      properties[key] = projectToolParamSchema(
        toolName,
        `${path}.${key}`,
        sub,
        locale
      );
      if (sub.required) required.push(key);
    }
    schema.properties = properties;
    if (required.length > 0) schema.required = required;
  }
  if (param.type === 'array' && param.items) {
    const itemSchema: Record<string, unknown> = {
      type: param.items.type,
    };
    if (param.items.description) {
      itemSchema.description = resolveToolParam(
        toolName,
        `${path}.items`,
        param.items.description,
        locale
      );
    }
    if (Array.isArray(param.items.enum) && param.items.enum.length > 0) {
      itemSchema.enum = param.items.enum;
    }
    if (typeof param.items.minimum === 'number') {
      itemSchema.minimum = param.items.minimum;
    }
    if (typeof param.items.maximum === 'number') {
      itemSchema.maximum = param.items.maximum;
    }
    if (typeof param.items.minLength === 'number') {
      itemSchema.minLength = param.items.minLength;
    }
    if (typeof param.items.maxLength === 'number') {
      itemSchema.maxLength = param.items.maxLength;
    }
    if (param.items.additionalProperties !== undefined) {
      itemSchema.additionalProperties = param.items.additionalProperties;
    }
    if (param.items.properties) {
      const properties: Record<string, unknown> = {};
      const required = new Set<string>(param.items.required ?? []);
      for (const [key, sub] of Object.entries(param.items.properties)) {
        properties[key] = projectToolParamSchema(
          toolName,
          `${path}.items.${key}`,
          sub,
          locale
        );
        if (sub.required) required.add(key);
      }
      itemSchema.properties = properties;
      if (required.size > 0) itemSchema.required = [...required];
    }
    schema.items = itemSchema;
  }
  return schema;
}

function resolveToolOutputSchema(
  tool: Tool,
  info: { outputJsonSchema?: Record<string, unknown> }
): ToolSchema['output_schema'] {
  // 优先取 `getInfo()` 快照（懒加载工具未解包也能读到），其次取实例字段
  const declared = info.outputJsonSchema ?? tool.outputJsonSchema;
  const rawType = declared?.type;
  const types = Array.isArray(rawType)
    ? rawType
    : rawType !== undefined
      ? [rawType]
      : [];
  const supported = new Set([
    'object',
    'array',
    'string',
    'number',
    'boolean',
  ]);
  const validTypes =
    types.length > 0 &&
    types.every((type) => typeof type === 'string' && supported.has(type));
  const objectShapeValid =
    !types.includes('object') ||
    (typeof declared?.properties === 'object' && declared.properties !== null);
  if (declared && validTypes && objectShapeValid) {
    return declared as ToolSchema['output_schema'];
  }
  return genericOutputSchema();
}

/**
 * 工具搜索选项
 */
export interface ToolSearchOptions {
  /**
   * 搜索关键词
   */
  query: string;
  /**
   * 是否按相关性排序
   */
  sortByRelevance?: boolean;
  /**
   * 搜索字段
   */
  searchFields?: (
    | 'name'
    | 'description'
    | 'aliases'
    | 'searchHint'
    | 'params'
  )[];
  /**
   * 最大结果数
   */
  limit?: number;
}

/**
 * 工具过滤选项
 */
export interface ToolFilterOptions {
  /**
   * 是否启用
   */
  enabled?: boolean;
  /**
   * 是否只读
   */
  readOnly?: boolean;
  /**
   * 是否破坏性
   */
  destructive?: boolean;
  /**
   * 是否并发安全
   */
  concurrencySafe?: boolean;
  /**
   * 是否延迟加载
   */
  deferred?: boolean;
  /**
   * 是否始终加载
   */
  alwaysLoad?: boolean;
  /**
   * 工具类型
   */
  type?: 'mcp' | 'lsp' | 'local';
}

/**
 * 工具使用统计
 */
export interface ToolUsageStats {
  /**
   * 使用次数
   */
  usageCount: number;
  /**
   * 成功次数
   */
  successCount: number;
  /**
   * 失败次数
   */
  failureCount: number;
  /**
   * 平均执行时间（毫秒）
   */
  averageExecutionTime: number;
  /**
   * 最后使用时间
   */
  lastUsed?: Date;
}

export class ToolRegistry {
  private tools: Map<string, Tool> = new Map();
  private aliases: Map<string, string> = new Map();
  private usageStats: Map<string, ToolUsageStats> = new Map();

  /**
   * 注册工具
   * @param tool 工具实例
   * @param options 可选：onConflict='error' 时与已注册工具撞名抛出异常（默认 overwrite 兼容现状）；
   *   strictOutputSchema=true 时要求声明模型可见 outputJsonSchema（动态插件/MCP 可 opt-in 严格化）
   */
  registerTool(
    tool: Tool,
    options?: {
      onConflict?: 'error' | 'overwrite';
      strictOutputSchema?: boolean;
    }
  ): void {
    if (options?.strictOutputSchema === true) {
      const declared =
        tool.getInfo?.().outputJsonSchema ?? tool.outputJsonSchema;
      if (declared === undefined) {
        throw new AppError(
          `Tool missing outputJsonSchema declaration: ${tool.name}`,
          ErrorCategory.VALIDATION,
          ErrorSeverity.HIGH,
          'TOOL_OUTPUT_SCHEMA_DECLARATION_MISSING'
        );
      }
    }
    if (this.tools.has(tool.name) && options?.onConflict === 'error') {
      throw new AppError(
        `Tool already registered: ${tool.name}`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'TOOL_ALREADY_REGISTERED'
      );
    }

    // 同名覆盖/重载：先清理归属当前工具名的旧别名，再按新声明重建
    for (const [alias, owner] of this.aliases) {
      if (owner === tool.name) {
        this.aliases.delete(alias);
      }
    }

    this.tools.set(tool.name, tool);

    if (tool.aliases) {
      for (const alias of tool.aliases) {
        // 别名守卫（2026-09-29）：**真实工具名不得被当作他工具的别名**。
        // 依据（实测）：`TodoWriteTool` 曾把真实工具名 `create_task_list` 当别名 ⇒
        // `tool_search(select:create_task_list)` 指错工具（台账「另案 ③-①」）。
        // 处置口径与下方 wire 名冲突**一致**：**跳过 + warn**，不静默改名。
        if (this.tools.has(alias)) {
          logger.warn('工具别名守卫：别名与已注册工具的真实名冲突，跳过登记', {
            toolName: tool.name,
            alias,
            occupiedBy: this.tools.get(alias)?.name,
          });
          continue;
        }
        // 别名互撞守卫（2026-11-23，P1-b 后续）：两个工具声明同一别名时，后注册者此前会
        // **静默覆盖**先前映射 ⇒ `getTool(alias)` 指向取决于装配顺序（实测
        // `search → grep|web_search`）。口径同上：跳过 + warn，不静默改名；
        // 同一工具重复声明同一别名视为幂等（不误伤）。
        const aliasOwner = this.aliases.get(alias);
        if (aliasOwner !== undefined && aliasOwner !== tool.name) {
          logger.warn('工具别名守卫：别名已被其他工具占用，跳过登记', {
            toolName: tool.name,
            alias,
            occupiedBy: aliasOwner,
          });
          continue;
        }
        this.aliases.set(alias, tool.name);
      }
    }

    // 反向守卫（同批）：本工具的**真实名**若已被先前注册的工具当作别名占用 ⇒ 摘除该别名
    //（真实名优先，与 `getTool()` / `findToolByName()` 的口径一致）。
    if (this.aliases.has(tool.name)) {
      logger.warn('工具别名守卫：真实名被先前工具的别名占用，已摘除该别名', {
        toolName: tool.name,
        previousOwner: this.aliases.get(tool.name),
      });
      this.aliases.delete(tool.name);
    }

    // wire codec：非 wire 安全名（冒号命名空间，如 `calendar:add`）自动登记其 wire 安全名
    // （`calendar_add`）为别名 ⇒ 模型以安全名调用时可解析回真名（`getTool()` 已内置别名解析）。
    // 冲突（安全名已被别的工具名/别名占用）→ 跳过并 warn：该工具降级为"不可下发"，
    // **不做静默改名**（避免两个工具抢同一 wire 名导致误执行）。
    if (!isWireSafeToolName(tool.name)) {
      const wireName = toWireToolName(tool.name);
      const occupiedBy =
        this.tools.get(wireName)?.name ?? this.aliases.get(wireName);
      if (occupiedBy !== undefined && occupiedBy !== tool.name) {
        logger.warn('工具名 codec：wire 安全名冲突，跳过别名登记', {
          toolName: tool.name,
          wireName,
          occupiedBy,
        });
      } else if (occupiedBy === undefined) {
        this.aliases.set(wireName, tool.name);
      }
    }

    // 初始化使用统计
    this.usageStats.set(tool.name, {
      usageCount: 0,
      successCount: 0,
      failureCount: 0,
      averageExecutionTime: 0,
    });
  }

  registerTools(tools: Tool[]): void {
    for (const tool of tools) {
      this.registerTool(tool);
    }
  }

  /**
   * 注销工具（含别名与使用统计）
   * @param name 工具名
   */
  unregisterTool(name: string): void {
    if (!this.tools.has(name)) return;

    this.tools.delete(name);
    this.usageStats.delete(name);
    this.disabledTools.delete(name);

    // 仅移除确实归属该工具的别名（含自动 wire 别名），避免误删被冲突跳过的其他工具别名
    for (const [alias, owner] of this.aliases) {
      if (owner === name) {
        this.aliases.delete(alias);
      }
    }
  }

  /**
   * 注册 CC 风格的工具定义 + 实现函数
   * 自动通过 ToolDefinitionAdapter 包装为 Tool 接口实例
   */
  registerDefinition(
    definition: ToolDefinition,
    implementation: ToolImplementation
  ): void {
    const adapter = new ToolDefinitionAdapter(definition, implementation);
    this.registerTool(adapter);
  }

  /** F14（2026-11-22）：已禁用工具（按**真名**存储，别名同样命中） */
  private disabledTools = new Set<string>();

  getTool(name: string): Tool | undefined {
    if (this.tools.has(name)) {
      return this.tools.get(name);
    }

    const toolName = this.aliases.get(name);
    if (toolName && this.tools.has(toolName)) {
      return this.tools.get(toolName);
    }

    return undefined;
  }

  /**
   * 将外部传入的工具名归一为注册名（wire codec）。
   *
   * 模型侧只见到 wire 安全名（`calendar_add`），策略/权限/审计需按真名（`calendar:add`）
   * 判定，故在这些判定点先经本方法归一。未命中时原样返回（调用方按未知工具处理）。
   */
  resolveRegisteredName(name: string): string {
    return this.getTool(name)?.name ?? name;
  }

  /**
   * F14（2026-11-22）：工具禁用状态收口到**共同执行入口**（Registry）。
   *
   * 此前只有 `ToolManager` 私有集合 ⇒ 主聊天链（本 Registry）可直接执行已禁用工具；
   * 且 `ToolManager` 用入参名判断 ⇒ 别名调用绕过。现按真名存储/查询。
   */
  disableTool(name: string): void {
    this.disabledTools.add(this.resolveRegisteredName(name));
  }

  enableTool(name: string): void {
    this.disabledTools.delete(this.resolveRegisteredName(name));
  }

  isToolDisabled(name: string): boolean {
    return this.disabledTools.has(this.resolveRegisteredName(name));
  }

  getTools(): Map<string, Tool> {
    return new Map(this.tools);
  }

  getToolSchemas(): ToolSchema[] {
    const schemas: ToolSchema[] = [];
    // C-3b / T2（2026-10-18）：locale 与参数面同源 —— **显式配置优先**，其次 assembly 写入的缓存。
    // 根因：schema 生成早于 `assembleSystemPrompt()`，只读缓存会让 en-US 译文「晚一轮/不生效」。
    // 循环外解析一次：同一批 schema 不得因逐工具重算而出现前后不一致。
    const locale = resolveConfiguredLanguage() ?? getSectionCacheLocale();

    for (const tool of this.tools.values()) {
      const info = tool.getInfo();
      const searchTips =
        info.searchTips && info.searchTips.length > 0
          ? info.searchTips
          : info.searchHint
            ? [info.searchHint]
            : [];
      const schema: ToolSchema = {
        name: info.name,
        // 工具级描述按资源链取译文；`info.description` 是源码（或其自身 T2 链）兜底。
        description: resolveToolDescription(
          info.name,
          info.description,
          locale
        ),
        input_schema: {
          type: 'object',
          properties: {},
          required: [],
        },
        // U-03（2026-10-19）：工具声明了 `outputJsonSchema` 就下发给模型真实出参结构；
        // 未声明仍沿用历史占位 `{ content: string }`（零破坏）。
        output_schema: resolveToolOutputSchema(tool, info),
        // D1（2026-08-24）无损 JSON 校验会**整条拒绝**含 `undefined` 值的载荷，而本函数产物
        // 正是 `context/model-input` 事件的 `tools.schemas`（修复前该事件每轮被拒 ⇒
        // 「模型可见 ⇔ 已落盘」实际不成立，见 `.trae/specs/event-payload-undefined-rootfix.md`）。
        // ⇒ 可选字段一律**有值才写键**（`.trae/specs` 既有约定）。
        // 语义零变更：`undefined` 在 JSON 中与"键不存在"等价（JSON.stringify 本就丢弃）。
        ...(info.aliases !== undefined ? { aliases: info.aliases } : {}),
        searchTips,
      };

      const oneOf = info.oneOf ?? tool.oneOf;
      if (oneOf && oneOf.length > 0) {
        schema.input_schema.oneOf = oneOf.map((group) => ({
          required: [...group],
        }));
      }

      if (info.params) {
        // C-3b：参数描述按当前 locale 走资源链；无资源时回退源码描述（行为零变化）
        // locale 已在循环外按「显式配置优先」解析（与工具级描述同源）。
        for (const param of info.params) {
          const paramSchema: Record<string, unknown> = {
            type: param.type,
            description: resolveToolParam(
              info.name,
              param.name,
              param.description,
              locale
            ),
            // 无默认值的参数（如各工具的 `cwd`）此前会留下 `default: undefined` ——
            // 正是实测被 D1 校验拒绝的具体路径（`schemas[0]…cwd.default`）
            ...(param.default !== undefined ? { default: param.default } : {}),
            // U-03（2026-10-19）：透传参数约束 —— 原实现丢弃 `enum/minimum/maximum`，
            // 模型只能靠描述猜取值与边界（与 `ToolParam` 契约不一致）。
            ...(Array.isArray(param.enum) && param.enum.length > 0
              ? { enum: param.enum }
              : {}),
            ...(typeof param.minimum === 'number'
              ? { minimum: param.minimum }
              : {}),
            ...(typeof param.maximum === 'number'
              ? { maximum: param.maximum }
              : {}),
            ...(typeof param.minLength === 'number'
              ? { minLength: param.minLength }
              : {}),
            ...(typeof param.maxLength === 'number'
              ? { maxLength: param.maxLength }
              : {}),
          };

          // #1617：对象属性 schema（嵌套 properties / required / additionalProperties）
          if (param.type === 'object' && param.properties) {
            const projected = projectToolParamSchema(
              info.name,
              param.name,
              param,
              locale
            );
            if (projected.properties !== undefined) {
              paramSchema.properties = projected.properties;
            }
            if (projected.required !== undefined) {
              paramSchema.required = projected.required;
            }
            if (projected.additionalProperties !== undefined) {
              paramSchema.additionalProperties =
                projected.additionalProperties;
            }
          } else if (param.additionalProperties !== undefined) {
            paramSchema.additionalProperties = param.additionalProperties;
          }

          // 数组类型：透传 items 内部结构
          if (param.type === 'array') {
            if (param.items) {
              const itemsSchema: Record<string, unknown> = {
                type: param.items.type,
              };
              if (param.items.description) {
                itemsSchema.description = resolveToolParam(
                  info.name,
                  `${param.name}.items`,
                  param.items.description,
                  locale
                );
              }
              if (
                Array.isArray(param.items.enum) &&
                param.items.enum.length > 0
              ) {
                itemsSchema.enum = param.items.enum;
              }
              if (typeof param.items.minimum === 'number') {
                itemsSchema.minimum = param.items.minimum;
              }
              if (typeof param.items.maximum === 'number') {
                itemsSchema.maximum = param.items.maximum;
              }
              if (typeof param.items.minLength === 'number') {
                itemsSchema.minLength = param.items.minLength;
              }
              if (typeof param.items.maxLength === 'number') {
                itemsSchema.maxLength = param.items.maxLength;
              }
              if (
                param.items.properties &&
                Object.keys(param.items.properties).length > 0
              ) {
                const properties: Record<string, unknown> = {};
                const required: string[] = [];
                for (const [key, subParam] of Object.entries(
                  param.items.properties
                )) {
                  properties[key] = {
                    type: subParam.type,
                    description: resolveToolParam(
                      info.name,
                      `${param.name}.items.${key}`,
                      subParam.description,
                      locale
                    ),
                    // U-03：数组元素同样透传枚举/边界（此前一并丢弃）
                    ...(Array.isArray(subParam.enum) && subParam.enum.length > 0
                      ? { enum: subParam.enum }
                      : {}),
                    ...(typeof subParam.minimum === 'number'
                      ? { minimum: subParam.minimum }
                      : {}),
                    ...(typeof subParam.maximum === 'number'
                      ? { maximum: subParam.maximum }
                      : {}),
                    ...(subParam.default !== undefined
                      ? { default: subParam.default }
                      : {}),
                    ...(typeof subParam.minLength === 'number'
                      ? { minLength: subParam.minLength }
                      : {}),
                    ...(typeof subParam.maxLength === 'number'
                      ? { maxLength: subParam.maxLength }
                      : {}),
                  };
                  if (subParam.required) required.push(key);
                }
                itemsSchema.properties = properties;
                if (required.length > 0) itemsSchema.required = required;
              }
              paramSchema.items = itemsSchema;
            }
          }

          schema.input_schema.properties[param.name] = paramSchema;

          if (param.required) {
            schema.input_schema.required?.push(param.name);
          }
        }
      }

      schemas.push(schema);
    }

    return schemas;
  }

  async executeTool(
    toolCall: { toolName: string; input: Record<string, unknown> },
    context: ToolUseContext,
    // 2026-08-24 进度链路打通：透传 onProgress 到 tool.execute（细粒度百分比进度）
    onProgress?: (progress: {
      toolUseID: string;
      data: Record<string, unknown>;
    }) => void
  ): Promise<ToolResult> {
    // A7 防泄题（2026-09-26）：**Agent 路径**的路径屏蔽收口（另一处是 `ToolManager.executeTool`，
    // 见 `shieldGuard.ts` 对"两条收口"的说明）。命中 ⇒ fail-closed 拒绝，**工具不被执行**。
    const shieldRejection = guardShieldedToolCall(
      toolCall.toolName,
      toolCall.input
    );
    if (shieldRejection) return shieldRejection;

    const tool = this.getTool(toolCall.toolName);
    if (!tool) {
      // P2-1（2026-11-05 真机）：**工具不存在必须落 `error`**。
      // 此前只写 `newMessages`（`data/result` 均为 null 且无 `error`）⇒
      // `toolResultContract.classifyToolResult` 判成 `empty-success`，模型收到
      // 「（工具执行成功，无输出）… 请勿重复调用」——把「调了个不存在的工具」说成成功。
      // 实测：会话 `session_mw375o4312e5f31d38` 13:21:27Z 的 `edit_file`（真实工具名 `file_edit`）
      // 回执即为此文案，而同一批次里并行的 `file_edit` 才真正改了文件。
      const suggestion = suggestToolName(toolCall.toolName, [
        ...this.tools.keys(),
        ...this.aliases.keys(),
      ]);
      const suggestedName = suggestion
        ? (this.aliases.get(suggestion) ?? suggestion)
        : null;
      const notFound = suggestedName
        ? `Tool ${toolCall.toolName} not found; did you mean "${suggestedName}"?`
        : `Tool ${toolCall.toolName} not found`;
      return createToolResult(null, {
        success: false,
        error: notFound,
        // §8.7（2026-12-01）：未知工具名属「目标不存在」⇒ not_found（此前事件层空归因）
        failureKind: 'not_found',
        metadata: { errorCode: TOOL_ERROR_CODES.NOT_FOUND },
        newMessages: [
          {
            role: 'system',
            content: `Error: ${notFound}`,
          },
        ],
      });
    }

    // F14/F19（2026-11-22）：管理器禁用 / 工具自报禁用 均在共同执行入口 fail-closed。
    if (this.isToolDisabled(tool.name) || tool.isEnabled?.() === false) {
      const disabled = `Tool ${tool.name} is disabled`;
      return createToolResult(null, {
        success: false,
        error: disabled,
        metadata: { reason: 'tool_disabled' },
        newMessages: [{ role: 'system', content: `Error: ${disabled}` }],
      });
    }

    // A2-a（2026-10-18）：策略收口 —— 主聊天路径不经过 `ToolManager.executeTool`，
    // 因此必须在 Registry（共同执行入口）评估。默认 `userRole: 'owner'` ⇒ 零行为变更；
    // 仅当调用方显式传入 `policyContext.userRole === 'guest'` 时才收紧为只读。
    const policyContext = context.policyContext ?? {
      sessionId: context.sessionId,
      userRole: 'owner' as const,
    };
    const policyResult = getDefaultToolPolicyPipeline().evaluate(
      tool,
      policyContext
    );
    if (!policyResult.allowed) {
      logger.warn('工具调用被策略拒绝', {
        toolName: toolCall.toolName,
        sessionId: policyContext.sessionId,
        userRole: policyContext.userRole,
        policyName: policyResult.policyName,
        reason: policyResult.reason,
      });
      // P2-1（2026-11-05）：策略拒绝同样必须落 `error`（否则被判成 empty-success，
      // 模型会把「没权限」读成「执行成功但无输出」并继续走错方向）。
      const denied = `Tool ${toolCall.toolName} is not allowed by policy: ${policyResult.reason ?? 'unknown'}`;
      return createToolResult(null, {
        success: false,
        error: denied,
        // F6（2026-11-22）：策略拒绝的机器可读码
        metadata: { reason: 'policy_denied' },
        newMessages: [
          {
            role: 'system',
            content: `Error: ${denied}`,
          },
        ],
      });
    }

    const startTime = Date.now();
    let result: ToolResult;

    // 2026-10-22：必填参数前置校验（共同执行入口）。此前主聊天路径（ChatManager →
    // ToolExecutionService → 本 Registry）**与**长程任务编排器都直接 `tool.execute()`，
    // 缺参时由工具内部裸抛运行时错误（实测 `file_write`：`path.dirname(undefined)` →
    // `The "path" property must be of type string, got undefined`），模型拿不到"缺哪个参数"
    // 也无从自纠。此处 fail-closed，返回与 `ToolExecutor.validateInput` 同口径的提示。
    // P1（2026-10-30）：旧名（alias）调用 ⇒ 先补合并入参默认值（`op`/`mode`），再校验必填参数
    const normalizedInput = applyAliasInputDefaults(
      tool,
      toolCall.toolName,
      toolCall.input
    );
    const missingParams = findMissingRequiredParams(
      tool.params,
      normalizedInput
    );
    if (missingParams.length > 0) {
      // BUG-F（2026-10-27 真机，`rawLength=12068`）：参数 JSON 被截断时适配器会以**保留键**
      // 携带诊断（见 `toolContract/argParseError`）。此时必须告诉模型"参数不完整"而非
      // "缺 file_path"——否则它只会重复同一调用直至 `diminishing_returns`。
      // 文案由 `describeMissingRequiredParams` 单一提供（与 ToolManager 入口共用）。
      const detail = describeMissingRequiredParams(
        toolCall.input,
        missingParams,
        tool.params.map((p) => p.name)
      );
      logger.warn('工具调用缺少必填参数，拒绝执行', {
        toolName: toolCall.toolName,
        sessionId: policyContext.sessionId,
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
        // 2026-12-02（治理复核）：参数校验失败属 tool_error（INV-EC-O2，勿留空归因）
        failureKind: 'tool_error',
        error: detail.error,
        metadata: { errorCode: TOOL_INPUT_INVALID_ERROR_CODE },
        newMessages: [{ role: 'system', content: detail.systemContent }],
      });
    }
    // 保留键可能随合法参数一起出现（解析成功时不会写入；此处防御性剥除，避免污染工具入参）
    const execInput =
      ARG_PARSE_ERROR_KEY in (normalizedInput ?? {})
        ? stripArgParseErrorKey(normalizedInput ?? {})
        : normalizedInput;

    // 2026-12-28（#1617）：按 ToolParam 声明做统一 schema 校验（type/enum/min/max/length/items），
    // 与模型可见 schema 同源；违规 fail-closed，不进入工具执行。
    const schemaValidation = ToolUtils.validateInput(
      tool,
      (execInput ?? {}) as Record<string, unknown>
    );
    if (!schemaValidation.valid) {
      const message = schemaValidation.error ?? 'Invalid tool input';
      logger.warn('工具调用入参不符合声明 schema，拒绝执行', {
        toolName: toolCall.toolName,
        sessionId: policyContext.sessionId,
        error: message,
      });
      return createToolResult(null, {
        success: false,
        failureKind: 'tool_error',
        error: message,
        metadata: { errorCode: TOOL_INPUT_INVALID_ERROR_CODE },
        newMessages: [{ role: 'system', content: `Error: ${message}` }],
      });
    }

    // 工具自定义输入校验（与 ToolExecutor.validateInput 同源）
    if (typeof tool.validateInput === 'function') {
      let validationResult: { result: boolean; message?: string };
      try {
        validationResult = tool.validateInput(execInput);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return createToolResult(null, {
          success: false,
          failureKind: 'tool_error',
          error: message,
          metadata: { errorCode: TOOL_INPUT_INVALID_ERROR_CODE },
          newMessages: [{ role: 'system', content: `Error: ${message}` }],
        });
      }
      if (!validationResult.result) {
        const message = validationResult.message || 'Input validation failed';
        return createToolResult(null, {
          success: false,
          failureKind: 'tool_error',
          error: message,
          metadata: { errorCode: TOOL_INPUT_INVALID_ERROR_CODE },
          newMessages: [{ role: 'system', content: `Error: ${message}` }],
        });
      }
    }

    try {
      // F5（2026-11-22）：统一超时 + 取消 —— 派生 controller 传给工具，
      // 超时/父取消都会 abort 底层（此前本入口无超时）。
      result = await runWithToolDeadline(
        (controller) =>
          tool.execute(
            execInput,
            { ...context, abortController: controller },
            onProgress as Parameters<typeof tool.execute>[2]
          ),
        {
          parentSignal: context.abortController?.signal,
          onTimeout: (timeoutMs) =>
            logger.warn('工具执行超时，已取消底层执行', {
              toolName: tool.name,
              sessionId: policyContext.sessionId,
              timeoutMs,
            }),
        }
      );
    } catch (error) {
      this.updateUsageStats(tool.name, false, Date.now() - startTime);
      void this.reportToolExecutionToAnalytics(
        tool.name,
        startTime,
        false,
        context.sessionId
      );
      throw error;
    }

    // P2-1（2026-11-22，G5）：出参契约校验收敛到**共同执行入口**（fail-closed）。
    // 此前只有 `ToolExecutor` 校验 ⇒ 主聊天链（本 Registry）与 LRO 的声明形同虚设。
    // 已失败结果保留原失败归因（与 ToolExecutor 的 `success !== false` 守卫同口径）。
    const outputSchemaError =
      result.success !== false ? validateToolOutputShape(tool, result) : null;
    const finalResult = outputSchemaError
      ? buildOutputSchemaFailureResult(tool.name, outputSchemaError, result)
      : result;
    if (outputSchemaError) {
      logger.warn('工具出参不符合 outputSchema 声明（fail-closed）', {
        toolName: tool.name,
        sessionId: policyContext.sessionId,
        error: outputSchemaError,
      });
    }
    // 统一统计收口（与 ToolExecutor.recordToolExecution 对齐）——
    // 在主执行路径此前绕过埋点层；统计按校验后的最终成败记录，避免 schema 违规被记成功。
    const finalSuccess = finalResult.success !== false;
    this.updateUsageStats(tool.name, finalSuccess, Date.now() - startTime);
    void this.reportToolExecutionToAnalytics(
      tool.name,
      startTime,
      finalSuccess,
      context.sessionId
    );

    return finalResult;
  }

  /** 统一工具执行统计上报：AnalyticsService（内存，驱动 /v1/analytics/dashboard）+ query_logs（SQLite 持久化） */
  private async reportToolExecutionToAnalytics(
    toolName: string,
    startTime: number,
    success: boolean,
    sessionId?: string
  ): Promise<void> {
    const durationMs = Date.now() - startTime;
    try {
      const { analyticsService } =
        await import('@openliri/infra/analytics/AnalyticsService');
      analyticsService.logEvent('tool_execute', {
        tool_name: toolName,
        success,
        duration_ms: durationMs,
      });
    } catch (err) {
      // @ignore-catch — 统计上报失败不影响工具执行
    }
    if (!sessionId) return;
    try {
      const { getQueryLogStore } =
        await import('@modules/query/QueryLogStore.js');
      await getQueryLogStore()
        .log({
          sessionId,
          type: 'tool_call',
          toolName,
          promptTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          durationMs,
          success,
          error: success ? undefined : 'tool_execution_failed',
          timestamp: Date.now(),
        })
        .catch((err: unknown) => {
          // @ignore-catch — query_logs 落库失败不影响工具执行
        });
    } catch (err) {
      // @ignore-catch — QueryLogStore 不可用时跳过持久化
    }
  }

  searchTools(options: string | ToolSearchOptions): Tool[] {
    const {
      query,
      sortByRelevance = true,
      searchFields = ['name', 'description', 'aliases', 'searchHint'],
      limit,
    } = typeof options === 'string' ? { query: options } : options;
    const queryLower = query.toLowerCase();
    const results: { tool: Tool; relevance: number }[] = [];

    for (const tool of this.tools.values()) {
      const info = tool.getInfo();
      let relevance = 0;

      if (
        searchFields.includes('name') &&
        info.name.toLowerCase().includes(queryLower)
      ) {
        relevance += 10;
        if (info.name.toLowerCase() === queryLower) relevance += 5;
      }

      if (
        searchFields.includes('description') &&
        info.description.toLowerCase().includes(queryLower)
      ) {
        relevance += 5;
      }

      if (searchFields.includes('aliases') && info.aliases) {
        const aliases = info.aliases.map((alias) => alias.toLowerCase());
        if (aliases.some((alias) => alias === queryLower)) {
          relevance += 8 + 4;
        } else if (aliases.some((alias) => alias.includes(queryLower))) {
          relevance += 8;
        }
      }

      if (searchFields.includes('searchHint')) {
        const hintTexts = [
          ...(info.searchHint ? [info.searchHint] : []),
          ...(info.searchTips ?? []),
        ];
        if (hintTexts.some((text) => text.toLowerCase().includes(queryLower))) {
          relevance += 3;
        }
      }

      if (searchFields.includes('params')) {
        for (const param of info.params) {
          if (
            param.name.toLowerCase().includes(queryLower) ||
            param.description.toLowerCase().includes(queryLower)
          ) {
            relevance += 2;
            break;
          }
        }
      }

      if (relevance > 0) {
        results.push({ tool, relevance });
      }
    }

    if (sortByRelevance) {
      results.sort((a, b) => b.relevance - a.relevance);
    }

    const tools = results.map((item) => item.tool);
    if (limit !== undefined) {
      const normalizedLimit = Number.isFinite(limit)
        ? Math.max(0, Math.floor(limit))
        : 0;
      return normalizedLimit === 0 ? [] : tools.slice(0, normalizedLimit);
    }
    return tools;
  }

  filterTools(
    options: ((tool: Tool) => boolean) | ToolFilterOptions
  ): Map<string, Tool> {
    const filteredTools = new Map<string, Tool>();

    for (const [name, tool] of this.tools) {
      let include = true;

      if (typeof options === 'function') {
        include = options(tool);
      } else {
        const info = tool.getInfo();

        if (options.enabled !== undefined && info.enabled !== options.enabled) {
          include = false;
        }

        if (
          options.readOnly !== undefined &&
          info.readOnly !== options.readOnly
        ) {
          include = false;
        }

        if (
          options.destructive !== undefined &&
          info.destructive !== options.destructive
        ) {
          include = false;
        }

        if (
          options.concurrencySafe !== undefined &&
          info.concurrencySafe !== options.concurrencySafe
        ) {
          include = false;
        }

        if (
          options.deferred !== undefined &&
          info.deferred !== options.deferred
        ) {
          include = false;
        }

        if (
          options.alwaysLoad !== undefined &&
          info.alwaysLoad !== options.alwaysLoad
        ) {
          include = false;
        }

        if (options.type) {
          switch (options.type) {
            case 'mcp':
              if (!tool.isMcp) include = false;
              break;
            case 'lsp':
              if (!tool.isLsp) include = false;
              break;
            case 'local':
              if (tool.isMcp || tool.isLsp) include = false;
              break;
          }
        }
      }

      if (include) {
        filteredTools.set(name, tool);
      }
    }

    return filteredTools;
  }

  /**
   * 按标签过滤工具
   */
  filterByTag(tag: ToolTag): Tool[] {
    const results: Tool[] = [];

    for (const tool of this.tools.values()) {
      const info = tool.getInfo();
      if (info.tags?.includes(tag)) {
        results.push(tool);
      }
    }

    return results;
  }

  getToolUsageStats(toolName: string): ToolUsageStats | undefined {
    const stats = this.usageStats.get(toolName);
    return stats ? { ...stats } : undefined;
  }

  getAllToolUsageStats(): Map<string, ToolUsageStats> {
    return new Map(
      Array.from(this.usageStats, ([name, stats]) => [name, { ...stats }])
    );
  }

  updateUsageStats(
    toolName: string,
    success: boolean,
    executionTime: number
  ): void {
    const stats = this.usageStats.get(toolName);
    if (stats) {
      stats.usageCount++;
      if (success) {
        stats.successCount++;
      } else {
        stats.failureCount++;
      }
      // 更新平均执行时间
      stats.averageExecutionTime =
        (stats.averageExecutionTime * (stats.usageCount - 1) + executionTime) /
        stats.usageCount;
      stats.lastUsed = new Date();
    }
  }

  removeTool(name: string): void {
    // 与 unregisterTool 统一口径：按 owner 清理别名（含 wire 别名）与禁用状态
    this.unregisterTool(name);
  }

  clear(): void {
    this.tools.clear();
    this.aliases.clear();
    this.usageStats.clear();
  }

  size(): number {
    return this.tools.size;
  }

  hasTool(name: string): boolean {
    return this.tools.has(name) || this.aliases.has(name);
  }

  getToolNames(): string[] {
    return Array.from(this.tools.keys());
  }

  getToolAliases(): Map<string, string> {
    return new Map(this.aliases);
  }

  getToolByAlias(alias: string): Tool | undefined {
    const toolName = this.aliases.get(alias);
    return toolName ? this.tools.get(toolName) : undefined;
  }

  /**
   * 获取延迟工具列表
   * 参考CC源码 isDeferredTool 实现
   * @returns 延迟工具列表
   */
  getDeferredTools(): Tool[] {
    return getDeferredTools(Array.from(this.tools.values()));
  }

  /**
   * 获取非延迟工具列表
   * @returns 非延迟工具列表
   */
  getNonDeferredTools(): Tool[] {
    return getNonDeferredTools(Array.from(this.tools.values()));
  }

  /**
   * 检查工具是否为延迟工具
   * @param name 工具名称
   * @returns 是否为延迟工具
   */
  isDeferredTool(name: string): boolean {
    const tool = this.getTool(name);
    return tool ? isDeferredTool(tool) : false;
  }

  /**
   * 计算延迟工具描述字符数
   * 用于判断是否需要启用工具搜索
   * @returns 延迟工具描述总字符数
   */
  getDeferredToolDescriptionChars(): number {
    return calculateDeferredToolDescriptionChars(
      Array.from(this.tools.values())
    );
  }

  /**
   * 获取延迟工具数量
   * @returns 延迟工具数量
   */
  getDeferredToolCount(): number {
    return this.getDeferredTools().length;
  }

  /**
   * 获取非延迟工具数量
   * @returns 非延迟工具数量
   */
  getNonDeferredToolCount(): number {
    return this.getNonDeferredTools().length;
  }

  /**
   * 获取工具统计信息
   * @returns 工具统计信息
   */
  getToolStats(): {
    total: number;
    deferred: number;
    nonDeferred: number;
    aliases: number;
    mcp: number;
    lsp: number;
    local: number;
  } {
    const tools = Array.from(this.tools.values());
    return {
      total: tools.length,
      deferred: this.getDeferredToolCount(),
      nonDeferred: this.getNonDeferredToolCount(),
      aliases: this.aliases.size,
      mcp: tools.filter((t) => t.isMcp).length,
      lsp: tools.filter((t) => t.isLsp).length,
      local: tools.filter((t) => !t.isMcp && !t.isLsp).length,
    };
  }
}

/**
 * 全局工具注册表实例
 */
let globalToolRegistry: ToolRegistry | null = null;

/**
 * 获取全局工具注册表实例
 * @returns 工具注册表实例
 */
export function getToolRegistry(): ToolRegistry {
  if (!globalToolRegistry) {
    globalToolRegistry = new ToolRegistry();
    // S6（2026-11-28）：权限层需按**工具名**读取风险声明与 `sandboxCoversAsk` 自证
    //（模拟 / 只拿到名字的调用方）。注入点在此，避免 infra 反向依赖工具域（R00-001）。
    setPermissionToolResolver((name) => globalToolRegistry?.getTool(name));
  }
  return globalToolRegistry;
}

/**
 * 解析工具在**运行期注册表**中声明的入参名。
 *
 * 2026-09-29（spec `pathguard-registry-driven-args.md` T3）：把 `PathGuard` 的"哪个入参是路径"
 * 判定从**静态工具名清单**改为可由**注册表**驱动 ⇒ 覆盖外部 MCP 动态注册的工具
 * （`mcp__<server>__<tool>`；静态名单不可能枚举它们）。
 *
 * 调用方（`ReActToolLoop` / `TAORLoop`）把它作为 `PathGuardOptions.resolvePathArgKeys` 注入。
 *
 * @returns 该工具声明的**全部**入参名（是否"路径"由 `PathGuard` 侧的键集合收窄）；
 *          **工具未注册** ⇒ `null`（调用方据此回退既有静态名单，零回归）。
 */
export function resolveToolParamNames(toolName: string): string[] | null {
  const tool = getToolRegistry().getTool(toolName);
  if (!tool) return null;
  // 防御：注册表允许"最小工具桩"（清单/展示用，未实现完整 Tool 契约）。
  // 缺 `getInfo` 时按"未注册"处理 ⇒ 调用方回退静态名单，绝不让 PathGuard 抛错中断工具执行。
  // （与 `ToolExecutor.ts` 的 `tool.getInfo?.()?.params` 同口径。）
  const info = tool.getInfo?.();
  if (!info?.params) return null;
  return info.params.map((p) => p.name);
}

/**
 * 设置全局工具注册表实例
 * @param registry 工具注册表实例
 */
export function setToolRegistry(registry: ToolRegistry): void {
  globalToolRegistry = registry;
}

export function createToolRegistry(): ToolRegistry {
  return new ToolRegistry();
}
