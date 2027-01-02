/**
 * 工具工具类
 * 包含工具相关的通用函数
 */
import { Tool } from '@openliri/infra/utils/toolContract/Tool';
import { ToolParam } from '@openliri/infra/utils/toolContract/Tool';
// C1（2026-10-09）：工具执行 id 熵源改用 crypto
import { randomIdSuffix } from '@openliri/infra/utils/common';
import { ToolResult } from '@openliri/infra/utils/toolContract/ToolResult';
import { ToolProgressData } from '@openliri/infra/utils/toolContract/ToolProgressData';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { getRuntimeConfig, configManager } from '@openliri/infra/config';
import { resolveOutputDir } from '@openliri/infra/environment';
import { handleError } from '@openliri/infra/error';

import { getLogger } from '@openliri/infra/monitoring';
import { TOOL_ERROR_CODES } from '@openliri/infra/utils/toolContract/toolErrorCodes';
const logger = getLogger('tools:utils:ToolUtils');

/** 工具入参不符合 `ToolParam` 声明 schema 时的稳定错误码（metadata.errorCode） */
export const TOOL_INPUT_INVALID_ERROR_CODE = TOOL_ERROR_CODES.INPUT_INVALID;

/**
 * 归一化工具路径，确保跨平台兼容
 *
 * 将路径中的反斜杠统一转换为正斜杠，然后调用 path.resolve 归一化。
 * 正斜杠在 Windows 内核 API 中完全兼容，且不会与 JSON 转义冲突。
 *
 * @param inputPath 原始路径（可能含 \ 或 /）
 * @returns 归一化后的绝对路径
 */
export function normalizeToolPath(inputPath: string): string {
  return path.resolve(inputPath.replace(/\\/g, '/'));
}

/**
 * 展开路径中的环境变量（2026-11-03 实时巡检）
 *
 * 现场：某会话产物里出现**字面量** `%TEMP%` 目录
 * （`<项目>\%TEMP%\k08_metrics.js`）—— 模型按 Windows 习惯写 `%TEMP%\x.js`，
 * 而路径解析不展开环境变量 ⇒ 被当成普通目录名落在工作区里，污染产物并被后续 glob 反复抓出。
 *
 * 口径：
 * - 只展开 `%NAME%`（Windows）与 `${NAME}`（花括号形式）—— **不**展开裸 `$NAME`，
 *   避免误伤含 `$` 的合法文件名；
 * - 只展开**已定义**的变量；未定义的保持原样 ⇒ 由后续路径校验给出可操作错误，
 *   而不是静默拼出一个"看起来成功"的错误目录。
 */
export function expandEnvVarsInPath(inputPath: string): string {
  if (!inputPath.includes('%') && !inputPath.includes('${')) return inputPath;
  return inputPath
    .replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (matched, name: string) => {
      const value = configManager.env(name);
      return value === undefined ? matched : value;
    })
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (matched, name: string) => {
      const value = configManager.env(name);
      return value === undefined ? matched : value;
    });
}

/**
 * 解析文件工具路径
 *
 * 将反斜杠归一化后，若为绝对路径则直接 resolve；相对路径优先解析到 baseDir
 * （会话工作目录 / worktree 隔离目录），未提供 baseDir 时回退 outputDir。
 * 所有文件操作工具（FileReadTool、FileWriteTool、FileEditTool）统一使用此函数。
 *
 * @param filePath 用户传入的原始文件路径
 * @param baseDir 可选基准目录（G3：cwd 优先；缺省回退 outputDir）
 * @returns 归一化后的绝对路径
 */
export function resolveFilePath(filePath: string, baseDir?: string): string {
  // 先展开环境变量：`%TEMP%\x` / `${HOME}/x` 不得被当作目录名
  const normalized = expandEnvVarsInPath(filePath).replace(/\\/g, '/');
  if (path.isAbsolute(normalized)) {
    return path.resolve(normalized);
  }
  return path.resolve(baseDir ?? resolveOutputDir(), normalized);
}

/**
 * G3：从工具执行上下文提取相对路径基准目录（cwd 优先）。
 * 仅当 options.cwd 存在时返回（worktree 隔离 / 会话工作目录），否则 undefined → 回退 outputDir。
 */
export function getToolBaseDir(context?: {
  options?: { cwd?: string };
}): string | undefined {
  const cwd = context?.options?.cwd;
  return cwd && cwd.length > 0 ? cwd : undefined;
}

/**
 * LRO-10（2026-10-26）：命令**成功但完全无输出**时替换正文的提示（`bash` / `powershell` 共用）。
 *
 * 失败窗口实测：这类调用返回 success 却拿不到任何信息，模型误以为"命令跑过了、
 * 环境就是这样"，于是继续盲试下一条。空输出本身**不是失败**（`mkdir` 等正常静默）
 * ⇒ 不改状态、不进熔断预算，只把事实结构化（`metadata.emptyResult`）并明确提示。
 */
export const EMPTY_OUTPUT_HINT =
  '（命令执行成功（退出码 0），但没有任何输出。**空输出就是结果本身**：列举/检索类命令无输出 = ' +
  '目录为空 / 没有匹配项。不要原样重试同一条命令 —— 需要列文件用 glob / list，需要读内容用 file_read；' +
  '确认"无结果"后按此继续下一步。）';

/**
 * LRO-10：判定"成功但无任何输出"（纯函数，供两个 shell 工具与单测共用）。
 *
 * 只看 stdout + stderr 的**合并文本**是否为空（含纯空白）；stdout 为空但 stderr 有内容
 * 不算空（stderr 本身就是信息）。前端/审计消费的是 `metadata.emptyResult`。
 */
export function isEmptyOutput(stdout: string, stderr: string): boolean {
  return `${stdout}${stderr ? `\n${stderr}` : ''}`.trim() === '';
}

/**
 * 旧名（别名）调用 ⇒ 合并入参默认值（P1 工具族合并，2026-10-30；单一实现）。
 *
 * 背景：`vfs` / `sleep` / `skill` / `cron` / `worktree` / `task_list` 把同资源族的旧工具
 * 合并为 **一个带 `op`（或 `mode`）分派**的工具，旧名保留为 alias（模型可能继续用旧名调用，
 * 且旧名入参里没有 `op`）⇒ 各执行入口在**必填参数校验之前**用本函数补上缺省字段。
 *
 * 口径：
 * - 仅当 `requestedName !== tool.name`（即经别名调用）**且**工具声明了该别名的默认值时才生效；
 * - **显式入参优先**（`{...defaults, ...input}`）—— 模型若自己写了 `op` 不被覆盖；
 * - 未命中 ⇒ 原样返回**同一引用**（零拷贝、零行为变更）。
 */
export function applyAliasInputDefaults(
  tool: {
    name: string;
    aliasInputDefaults?: Readonly<Record<string, Record<string, unknown>>>;
  },
  requestedName: string,
  input: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (requestedName === tool.name) return input;
  const defaults = tool.aliasInputDefaults?.[requestedName];
  if (!defaults) return input;
  return { ...defaults, ...(input ?? {}) };
}

/**
 * 必填参数校验（单一实现：`ToolExecutor.validateInput` 与长程任务编排器共用）。
 *
 * **背景（2026-10-22 真机日志）**：PDCA 步骤内的 `file_write` 连续三次报
 * `The "path" property must be of type string, got undefined` —— 模型以为传了 `file_path`，
 * 实际到达工具时该键**缺失**（参数 JSON 被截断/非法时上游按 `{}` 兜底）。
 * 根因是两条执行链**不共用校验**：主聊天链走 `ToolExecutor.validateInput`（缺参返回
 * `Missing required parameter: X`），而长程任务编排器**直接** `tool.execute()` ⇒ 裸抛运行时错误，
 * 模型既不知道缺哪个参数，也无从自纠。
 *
 * @param params 工具的 `ToolParam[]` 声明
 * @param input 工具实际收到的入参
 * @returns 缺失（未出现或为 null/undefined）的必填参数名；全部就绪返回空数组
 */
export function findMissingRequiredParams(
  params: readonly ToolParam[] | undefined,
  input: Record<string, unknown> | undefined
): string[] {
  if (!params || params.length === 0) return [];
  const received = input ?? {};
  const missing: string[] = [];
  for (const param of params) {
    if (!param.required) continue;
    const value = received[param.name];
    if (!(param.name in received) || value === undefined || value === null) {
      missing.push(param.name);
    }
  }
  return missing;
}

/**
 * 任务类工具入参的**文本字段兜底链**（单一实现，2026-09-29 归一化）。
 *
 * **背景（台账另案 ④ 实测）**：模型描述任务时字段名不固定（`description` / `title` / `name` /
 * `task` / `subject` / `desc` / `content`）。曾出现：模型传 `{"tasks":[{"title":"写周报"}]}` 而
 * `create_task_list` **只认 `description`** ⇒ 全量被过滤成空 ⇒ 静默失败（返回 `null` 载荷且
 * 不设 `error`，模型只看到 `{}`，遂绕道 `todo_write`）。
 *
 * 顺序沿用 [`TodoWriteTool.normalizeWriteTodos`](../TodoWriteTool/TodoWriteTool.ts) 的**既有链**，
 * 使两处**共用一条链**而非各写一套（GR02 实现唯一性 / CS01 归一化）。
 *
 * @param raw 原始项（字符串或对象；其他类型视为空）
 * @returns 首个非空字符串（已 `trim`）；全部缺失时返回 `''`（**由调用方决定兜底或跳过**，
 *          本函数**不**臆造占位文本 —— 见 CS04）
 */
export function pickTaskText(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim();
  if (!raw || typeof raw !== 'object') return '';

  const t = raw as Record<string, unknown>;
  const keys = [
    'content',
    'name',
    'title',
    'task',
    'subject',
    'description',
    'desc',
  ] as const;
  for (const key of keys) {
    const value = t[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/**
 * 工具工具类
 */
export class ToolUtils {
  /**
   * 验证工具输入
   * @param tool 工具实例
   * @param input 工具输入
   * @returns 验证结果
   */
  static validateInput(
    tool: Tool,
    input: Record<string, unknown>
  ): { valid: boolean; error: string | null } {
    if (!tool.params) {
      return { valid: true, error: null };
    }

    const oneOf = tool.oneOf;
    if (oneOf && oneOf.length > 0) {
      const record = (input ?? {}) as Record<string, unknown>;
      const provided = (name: string): boolean => {
        if (!(name in record)) return false;
        const value = record[name];
        // 仅 undefined/null 视为未提供；空字符串是合法值（如 file_edit 删除文本 new_string:""），
        // 非空约束由具体工具的 validateInput 负责。
        return value !== undefined && value !== null;
      };
      const satisfied = oneOf.filter((group) =>
        group.every((name) => provided(name))
      );
      if (satisfied.length !== 1) {
        return {
          valid: false,
          error: `Exactly one of parameter groups must be provided: ${oneOf
            .map((group) => `(${group.join(' + ')})`)
            .join(' | ')}`,
        };
      }
    }

    for (const param of tool.params) {
      const result = this.validateParamValue(param, input[param.name]);
      if (!result.valid) return result;
    }

    return { valid: true, error: null };
  }

  /**
   * 检查值是否为有效类型
   * @param value 要检查的值
   * @param type 期望的类型
   * @returns 是否有效
   */
  static isValidType(value: unknown, type: string): boolean {
    switch (type) {
      case 'string':
        return typeof value === 'string';
      case 'number':
        // #2381：拒绝 NaN 与 Infinity/-Infinity
        return typeof value === 'number' && Number.isFinite(value);
      case 'integer':
      case 'int':
        return typeof value === 'number' && Number.isInteger(value);
      case 'boolean':
        return typeof value === 'boolean';
      case 'object':
        // #2381：数组不是普通 object
        return (
          typeof value === 'object' && value !== null && !Array.isArray(value)
        );
      case 'array':
        return Array.isArray(value);
      case 'any':
        return true;
      default:
        return false;
    }
  }

  /**
   * 格式化工具结果
   * @param result 工具执行结果
   * @returns 格式化后的结果
   */
  static formatResult(result: ToolResult<unknown>): string {
    if (typeof result.data === 'string') {
      return result.data;
    } else if (typeof result.data === 'object' && result.data !== null) {
      try {
        return JSON.stringify(result.data, null, 2);
      } catch {
        return String(result.data);
      }
    } else {
      return String(result.data);
    }
  }

  /**
   * 生成执行ID
   * @param toolName 工具名称
   * @returns 执行ID
   */
  static generateExecutionId(toolName: string): string {
    return `${toolName}_${Date.now()}_${randomIdSuffix(9)}`;
  }

  /**
   * 计算执行时间
   * @param startTime 开始时间
   * @returns 执行时间（毫秒）
   */
  static calculateExecutionTime(startTime: number): number {
    return Date.now() - startTime;
  }

  /**
   * 合并工具参数默认值
   * @param params 工具参数定义
   * @param input 工具输入
   * @returns 合并后的输入
   */
  static mergeDefaultParams(
    params: ToolParam[],
    input: Record<string, unknown>
  ): Record<string, unknown> {
    const merged = { ...input };

    for (const param of params) {
      if (param.name in merged) {
        continue;
      }

      if (param.default !== undefined) {
        merged[param.name] = param.default;
      }
    }

    return merged;
  }

  /**
   * 检查工具是否支持并发
   * @param tool 工具实例
   * @returns 是否支持并发
   */
  static isConcurrentSafe(tool: Tool): boolean {
    return tool.isConcurrencySafe ? tool.isConcurrencySafe() : false;
  }

  /**
   * 获取工具别名
   * @param tool 工具实例
   * @returns 工具别名数组
   */
  static getToolAliases(tool: Tool): string[] {
    return tool.aliases || [];
  }

  /**
   * 检查工具是否有指定别名
   * @param tool 工具实例
   * @param alias 别名
   * @returns 是否有指定别名
   */
  static hasAlias(tool: Tool, alias: string): boolean {
    return (tool.aliases || []).includes(alias);
  }

  /**
   * 规范化工具输入
   * @param input 工具输入
   * @returns 规范化后的输入
   */
  static normalizeInput(input: unknown): Record<string, unknown> {
    if (typeof input === 'object' && input !== null) {
      return input as Record<string, unknown>;
    }
    return {};
  }

  /**
   * 验证工具参数值
   * @param param 工具参数定义
   * @param value 参数值
   * @returns 验证结果
   */
  static validateParamValue(
    param: ToolParam,
    value: unknown
  ): { valid: boolean; error: string | null } {
    // 检查必填（与 findMissingRequiredParams 统一：undefined/null 均视为缺失）
    if (param.required && (value === undefined || value === null)) {
      return {
        valid: false,
        error: `Missing required parameter: ${param.name}`,
      };
    }
    if (value === undefined) return { valid: true, error: null };

    // 检查类型（可选参数显式 undefined 视为未传；null 仍走类型校验，保持既有语义）
    if (!this.isValidType(value, param.type)) {
      return {
        valid: false,
        error: `Invalid type for parameter ${param.name}: expected ${param.type}`,
      };
    }

    if (Array.isArray(param.enum) && param.enum.length > 0) {
      if (!(param.enum as unknown[]).includes(value)) {
        return {
          valid: false,
          error: `Invalid value for parameter ${param.name}: expected one of ${param.enum.join(', ')}`,
        };
      }
    }

    if (typeof value === 'number') {
      if (typeof param.minimum === 'number' && value < param.minimum) {
        return {
          valid: false,
          error: `Parameter ${param.name} must be >= ${param.minimum}`,
        };
      }
      if (typeof param.maximum === 'number' && value > param.maximum) {
        return {
          valid: false,
          error: `Parameter ${param.name} must be <= ${param.maximum}`,
        };
      }
    }

    if (typeof value === 'string' || Array.isArray(value)) {
      if (
        typeof param.minLength === 'number' &&
        value.length < param.minLength
      ) {
        return {
          valid: false,
          error: `Parameter ${param.name} must have length >= ${param.minLength}`,
        };
      }
      if (
        typeof param.maxLength === 'number' &&
        value.length > param.maxLength
      ) {
        return {
          valid: false,
          error: `Parameter ${param.name} must have length <= ${param.maxLength}`,
        };
      }
    }

    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      (param.properties !== undefined ||
        param.additionalProperties !== undefined)
    ) {
      const record = value as Record<string, unknown>;
      if (param.properties) {
        for (const [key, subParam] of Object.entries(param.properties)) {
          const named = { ...subParam, name: `${param.name}.${key}` };
          if (!(key in record)) {
            if (named.required) {
              return {
                valid: false,
                error: `Missing required parameter: ${named.name}`,
              };
            }
            continue;
          }
          const subResult = this.validateParamValue(named, record[key]);
          if (!subResult.valid) return subResult;
        }
      }
      if (param.additionalProperties === false) {
        const allowed = new Set(Object.keys(param.properties ?? {}));
        for (const key of Object.keys(record)) {
          if (!allowed.has(key)) {
            return {
              valid: false,
              error: `Unknown property for parameter ${param.name}: ${key}`,
            };
          }
        }
      }
    }

    if (Array.isArray(value) && param.items) {
      for (let i = 0; i < value.length; i++) {
        const item = value[i];
        const itemParam = {
          ...param.items,
          name: `${param.name}[${i}]`,
          description: param.items.description ?? '',
          required: false,
        } as ToolParam;
        const itemResult = this.validateParamValue(itemParam, item);
        if (!itemResult.valid) return itemResult;

        if (
          param.items.type === 'object' &&
          param.items.properties &&
          item &&
          typeof item === 'object' &&
          !Array.isArray(item)
        ) {
          const record = item as Record<string, unknown>;
          for (const [key, subParam] of Object.entries(
            param.items.properties
          )) {
            const namedSub = {
              ...subParam,
              name: `${param.name}[${i}].${key}`,
            };
            const required =
              namedSub.required || param.items.required?.includes(key) === true;
            if (!(key in record)) {
              if (required) {
                return {
                  valid: false,
                  error: `Missing required parameter: ${namedSub.name}`,
                };
              }
              continue;
            }
            const subResult = this.validateParamValue(namedSub, record[key]);
            if (!subResult.valid) return subResult;
          }
          if (param.items.additionalProperties === false) {
            const allowed = new Set(Object.keys(param.items.properties ?? {}));
            for (const key of Object.keys(record)) {
              if (!allowed.has(key)) {
                return {
                  valid: false,
                  error: `Unknown property for parameter ${param.name}[${i}]: ${key}`,
                };
              }
            }
          }
        }
      }
    }

    return { valid: true, error: null };
  }

  /**
   * 创建成功结果
   * @param data 结果数据
   * @param options 可选参数
   * @returns 工具结果
   */
  static createSuccessResult<T = unknown>(
    data: T,
    options?: Partial<ToolResult<T>>
  ): ToolResult<T> {
    return {
      data,
      success: true,
      ...options,
    };
  }

  /**
   * 创建失败结果
   * @param error 错误信息
   * @param options 可选参数
   * @returns 工具结果
   */
  static createFailureResult<T = unknown>(
    error: string,
    options?: Partial<ToolResult<T>>
  ): ToolResult<T> {
    return {
      data: undefined as unknown as T,
      success: false,
      error,
      ...options,
    };
  }
}

/**
 * 创建成功结果
 * @param data 结果数据
 * @param options 可选参数
 * @returns 工具结果
 */
export function createSuccessResult<T = unknown>(
  data: T,
  options?: Partial<ToolResult<T>>
): ToolResult<T> {
  return ToolUtils.createSuccessResult(data, options);
}

/**
 * 创建失败结果
 * @param error 错误信息
 * @param options 可选参数
 * @returns 工具结果
 */
export function createFailureResult<T = unknown>(
  error: string,
  options?: Partial<ToolResult<T>>
): ToolResult<T> {
  return ToolUtils.createFailureResult(error, options);
}

/**
 * 工具类型
 */
export const ToolTypes = {
  /** 命令行工具 */
  COMMAND: 'command',
  /** 文件工具 */
  FILE: 'file',
  /** 网络工具 */
  NETWORK: 'network',
  /** 配置工具 */
  CONFIG: 'config',
  /** 任务工具 */
  TASK: 'task',
  /** 搜索工具 */
  SEARCH: 'search',
  /** 其他工具 */
  OTHER: 'other',
};

/**
 * 路径可访问性检查结果
 */
export interface PathAccessResult {
  /** 是否可通过 */
  accessible: boolean;
  /** 规范化的绝对路径 */
  resolvedPath: string;
  /** 不可访问的原因 */
  reason?: string;
  /** 修复建议 */
  suggestions?: string[];
}

/**
 * F7（2026-10-27）：定位"第一个不存在的层级"，列出其**同级目录**作为候选。
 *
 * 实测（Liri 报告 P2-1）：模型沿用了重构前的路径 `app/src/modules/...`，而真实目录是
 * `app/src/runtime/`、`app/src/permission/`；旧提示只会说"请确认拼写正确"或
 * "请确认项目源码已同步"，模型据此改不动、反复重试同一路径。
 *
 * @returns 提示文本；无可列候选（根目录/不可读/无子目录）⇒ `null`
 */
export function buildMissingSegmentCandidateHint(
  resolvedPath: string
): string | null {
  let ancestor = path.dirname(resolvedPath);
  let missing = path.basename(resolvedPath);

  let guard = 0;
  while (!fs.existsSync(ancestor)) {
    missing = path.basename(ancestor);
    const up = path.dirname(ancestor);
    if (up === ancestor || guard >= 32) return null;
    ancestor = up;
    guard += 1;
  }

  let entries: import('node:fs').Dirent[];
  try {
    entries = fs.readdirSync(ancestor, { withFileTypes: true });
  } catch {
    return null;
  }
  const dirs = entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  if (dirs.length === 0) return null;

  // #2710：不再只列字母序前 5 个同级目录；按名称相似度（编辑距离/前缀/子串）
  // 排序，并在最近存在祖先下做有界递归搜索（如 http → infrastructure/http）。
  const MAX_SHOWN = 5;
  const levenshtein = (a: string, b: string): number => {
    if (a === b) return 0;
    const m = a.length;
    const n = b.length;
    if (m === 0) return n;
    if (n === 0) return m;
    let prev = Array.from({ length: n + 1 }, (_, i) => i);
    for (let i = 1; i <= m; i++) {
      const cur = [i];
      for (let j = 1; j <= n; j++) {
        cur[j] = Math.min(
          prev[j]! + 1,
          cur[j - 1]! + 1,
          prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)
        );
      }
      prev = cur;
    }
    return prev[n]!;
  };
  const q = missing.toLowerCase();
  const nameScore = (name: string): number => {
    const n = name.toLowerCase();
    if (n === q) return 0;
    const dist = levenshtein(q, n);
    const normalized = dist / Math.max(q.length, n.length, 1);
    let score = normalized;
    if (n.startsWith(q) || q.startsWith(n)) score -= 0.35;
    if (n.includes(q) || q.includes(n)) score -= 0.25;
    return score;
  };
  const scored: Array<{ rel: string; score: number; depth: number }> = [];
  for (const dir of dirs) {
    scored.push({ rel: `./${dir}`, score: nameScore(dir), depth: 1 });
  }
  // 有界递归搜索：只在最近存在祖先以下找同名/高相似目录，跳过噪声目录
  const ANCESTOR_SKIP_DIRS = new Set([
    'node_modules',
    '.git',
    'dist',
    'build',
    '.next',
  ]);
  let scanned = 0;
  const MAX_SCANNED = 2000;
  const ANCESTOR_MAX_DEPTH = 4;
  const walk = (dir: string, relParts: string[], depth: number): void => {
    if (depth > ANCESTOR_MAX_DEPTH || scanned >= MAX_SCANNED) return;
    let children: import('node:fs').Dirent[];
    try {
      children = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      // @ignore-catch — 目录不可读时跳过该子树（路径候选建议为尽力而为，不阻断可访问性检查）
      return;
    }
    for (const child of children) {
      if (!child.isDirectory() || ANCESTOR_SKIP_DIRS.has(child.name)) continue;
      scanned += 1;
      if (scanned > MAX_SCANNED) return;
      const nextParts = [...relParts, child.name];
      const rel = `./${nextParts.join('/')}`;
      const score = nameScore(child.name);
      if (score < 0.55 || child.name.toLowerCase() === q) {
        scored.push({
          rel,
          score: score + depth * 0.02,
          depth,
        });
      }
      walk(path.join(dir, child.name), nextParts, depth + 1);
    }
  };
  walk(ancestor, [], 1);
  const unique = new Map<
    string,
    { rel: string; score: number; depth: number }
  >();
  for (const c of scored) {
    const prev = unique.get(c.rel);
    if (!prev || c.score < prev.score) unique.set(c.rel, c);
  }
  const ranked = [...unique.values()]
    .sort((a, b) =>
      a.score === b.score
        ? a.depth === b.depth
          ? a.rel.localeCompare(b.rel)
          : a.depth - b.depth
        : a.score - b.score
    )
    .slice(0, MAX_SHOWN);
  const more =
    dirs.length > MAX_SHOWN ? `（共 ${dirs.length} 个同级目录）` : '';
  const candidateLabel = ranked.some((c) => c.depth > 1)
    ? '相近候选路径'
    : '同级现有目录';
  return `目录 "${missing}" 在 "${ancestor}" 下不存在；${candidateLabel}: ${ranked
    .map((c) => c.rel)
    .join(
      ', '
    )}${more}；可用 glob(pattern="**/${missing}*") 或先查看候选父目录`;
}

/**
 * BUG-D（2026-10-27 真机长程任务）：**写前**检查的目标目录不要求已存在。
 *
 * 背景：写入类工具（`file_write` / `write_project_file`）落盘时会**递归建目录**，
 * 但写前却用 `checkPathAccessibility(父目录)` 要求父目录**已经存在** ⇒ 新建子目录的
 * 写入被 `写入目录不存在` 拒绝（实测长程任务里新建 `js/` 就被卡死）。
 *
 * 口径：向上找到**最近已存在的祖先目录**作为探针 —— 它必须是目录（否则路径中某段是
 * 文件，需明确报错），并交由调用方对该探针做可访问性检查。
 *
 * @returns `{ probeDir, missing }`；`missing` 为需要新建的目录层数（0 = 目标目录已存在）
 */
export function resolveWritableProbeDir(dirPath: string): {
  probeDir: string;
  missing: number;
  blockedByFile?: string;
} {
  const resolved = path.resolve(dirPath.replace(/\\/g, '/'));
  let probe = resolved;
  let missing = 0;
  let guard = 0;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe || guard >= 32) break;
    probe = parent;
    missing += 1;
    guard += 1;
  }
  // 探针存在但不是目录 ⇒ 路径中某一段是文件（无法在此建目录）
  try {
    if (fs.existsSync(probe) && !fs.statSync(probe).isDirectory()) {
      return { probeDir: probe, missing, blockedByFile: probe };
    }
  } catch {
    // 无法 stat ⇒ 交给后续可访问性检查给原因
  }
  return { probeDir: probe, missing };
}

/**
 * 检查目标路径是否可访问
 * 在执行文件操作前调用，可避免跨磁盘或路径缺失导致的静默失败
 *
 * @param targetPath 用户传入的原始路径
 * @param label 路径用途描述（如"工作目录"、"搜索目录"），用于错误提示
 * @returns 检查结果
 */
export function checkPathAccessibility(
  targetPath: string,
  label: string = '路径'
): PathAccessResult {
  // 先归一化路径（反斜杠 → 正斜杠），修复可能的 JSON 转义损坏
  const normalized = targetPath.replace(/\\/g, '/');
  const resolved = path.resolve(normalized);

  if (fs.existsSync(resolved)) {
    return { accessible: true, resolvedPath: resolved };
  }

  const suggestions: string[] = [];

  const projectDir = getRuntimeConfig<string>('paths.projectDir') || process.cwd();
  const resolvedProject = path.resolve(projectDir);

  if (
    resolvedProject &&
    path.dirname(resolvedProject)[0] !== path.dirname(resolved)[0]
  ) {
    if (
      path.dirname(resolvedProject).toLowerCase().charAt(0) !==
      path.dirname(resolved).toLowerCase().charAt(0)
    ) {
      suggestions.push(
        `目标路径位于 ${path.dirname(resolved).charAt(0).toUpperCase()}: 盘，项目根目录位于 ${path.dirname(resolvedProject).charAt(0).toUpperCase()}: 盘`
      );
      suggestions.push(
        '可尝试通过 --project-dir 或 LIRI_PROJECT_DIR 指定正确路径'
      );
    }
  }

  const parentDir = path.dirname(resolved);
  if (!fs.existsSync(parentDir)) {
    // 尝试诊断：检查父目录的父目录是否存在
    const grandParent = path.dirname(parentDir);
    if (fs.existsSync(grandParent)) {
      // 祖父目录存在但父目录不存在 → 可能是路径中缺少了一层分隔符
      const siblings = fs.readdirSync(grandParent).filter((name) => {
        const parentBase = path.basename(parentDir).toLowerCase();
        return (
          name.toLowerCase().includes(parentBase) ||
          parentBase.includes(name.toLowerCase())
        );
      });
      if (siblings.length > 0) {
        suggestions.push(
          `上级目录 "${parentDir}" 不存在，但 "${grandParent}" 中存在相似目录: ${siblings.join(', ')}`
        );
      }
    }
    suggestions.push(`上级目录不存在: ${parentDir}`);
    suggestions.push('请确认项目源码已同步到当前磁盘');
  } else {
    // 2026-11-09：此分支**父目录存在** ⇒ 路径写法本身没有问题，不再断言"JSON 转义损坏"
    //（归一化已在入口完成）。真机 `pdca_mw8txe5r` 中该误导文案诱发了 4 次重复读取。
    suggestions.push(
      '请确认路径拼写正确；可用相对路径（相对当前工作区根目录）'
    );
  }

  // F7：无论父目录是否存在，都尝试给出"同级候选目录"——这是模型能直接据以改正的信息
  const candidateHint = buildMissingSegmentCandidateHint(resolved);
  if (candidateHint) suggestions.push(candidateHint);

  return {
    accessible: false,
    resolvedPath: resolved,
    reason: `${label}不存在: ${resolved}`,
    suggestions,
  };
}

/**
 * P0（2026-11-03）：路径是否为**已存在的目录**（`false` = 不存在 / 是文件 / 无法 stat）。
 *
 * 与 `checkPathAccessibility` 的分工：后者判"存在"，本函数判"能用作 cwd"。
 * spawn 类工具必须两者都过 —— 目录不存在 ⇒ `ENOENT`（且误导为可执行文件缺失）；
 * 是文件 ⇒ `ENOTDIR`。
 */
export function isDirectoryPath(targetPath: string): boolean {
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 异步检查目标路径是否可访问（不阻塞事件循环）
 *
 * 用于批量路径校验等异步场景。与同步版本相比，仅将 fs.existsSync 替换为
 * fsp.access(F_OK)，其余逻辑（盘符检测、友好提示）保持一致。
 *
 * @param targetPath 用户传入的原始路径
 * @param label 路径用途描述
 * @returns 检查结果
 */
export async function checkPathAccessibilityAsync(
  targetPath: string,
  label: string = '路径'
): Promise<PathAccessResult> {
  const resolved = path.resolve(targetPath);

  try {
    await fsp.access(resolved, fs.constants.F_OK);
    return { accessible: true, resolvedPath: resolved };
  } catch (err) {
    handleError(err, {
      module: 'tools:utils',
      action: 'checkPathAccessibility',
    });
  }

  const suggestions: string[] = [];

  const projectDir = getRuntimeConfig<string>('paths.projectDir') || process.cwd();
  const resolvedProject = path.resolve(projectDir);

  if (
    resolvedProject &&
    path.dirname(resolvedProject)[0] !== path.dirname(resolved)[0]
  ) {
    if (
      path.dirname(resolvedProject).toLowerCase().charAt(0) !==
      path.dirname(resolved).toLowerCase().charAt(0)
    ) {
      suggestions.push(
        `目标路径位于 ${path.dirname(resolved).charAt(0).toUpperCase()}: 盘，项目根目录位于 ${path.dirname(resolvedProject).charAt(0).toUpperCase()}: 盘`
      );
      suggestions.push(
        '可尝试通过 --project-dir 或 LIRI_PROJECT_DIR 指定正确路径'
      );
    }
  }

  const parentDir = path.dirname(resolved);
  if (!fs.existsSync(parentDir)) {
    suggestions.push(`上级目录不存在: ${parentDir}`);
    suggestions.push('请确认项目源码已同步到当前磁盘');
  } else {
    suggestions.push('请确认路径拼写正确');
  }

  return {
    accessible: false,
    resolvedPath: resolved,
    reason: `${label}不存在: ${resolved}`,
    suggestions,
  };
}

/**
 * 工具类别
 */
export const ToolCategories = {
  /** 内置工具 */
  BUILTIN: 'builtin',
  /** 自定义工具 */
  CUSTOM: 'custom',
  /** 第三方工具 */
  THIRD_PARTY: 'third_party',
};
