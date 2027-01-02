// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * PathGuard — 路径安全守卫
 *
 * Phase 1 新增。对标 loop-engineering 的路径拒绝列表机制。
 * 防止 Agent 循环触碰敏感文件路径（.env、auth/、payments/、secrets/ 等）。
 *
 * 配置来源：
 *   - 默认拒绝列表（内置）
 *   - 环境变量 LOOP_PATH_DENY_LIST（JSON 数组，追加到默认列表）
 */

import { getRuntimeConfig } from '@openliri/infra/config';
import { getLogger } from '@openliri/infra/monitoring';
import { isLoopObserveOnly } from './loop-config.js';
import {
  FILE_READ_TOOLS,
  PATH_ARG_KEYS,
  SEARCH_TOOLS as SHARED_SEARCH_TOOLS,
  WRITE_TOOLS as SHARED_WRITE_TOOLS,
} from './tool-constants.js';

const logger = getLogger('query:pathGuard');

/** 默认拒绝的路径模式（glob） */
const DEFAULT_DENY_PATTERNS: string[] = [
  '**/.env',
  '**/.env.*',
  '**/auth/**',
  '**/payments/**',
  '**/secrets/**',
  '**/credentials/**',
  '**/*.pem',
  '**/*.key',
  '**/id_rsa*',
];

/** 默认拒绝的写入路径（更严格） */
const DEFAULT_DENY_WRITE_PATTERNS: string[] = [
  ...DEFAULT_DENY_PATTERNS,
  '**/package-lock.json',
  '**/yarn.lock',
  '**/pnpm-lock.yaml',
  '**/bun.lockb',
  '**/Cargo.lock',
];

// 显式**放行**的路径模式（**非密钥的模板 / 示例文件**）。
//
// 2026-10-08（台账 S27）：deny 模式 `.env.*`（`**` 前缀 glob）会命中 `.env.example` /
// `.env.sample` / `.env.template` / `.env.dist` 等**模板文件** —— 它们**非密钥**、按惯例入库
// （本仓 `.gitignore` 仅忽略 `.env` / `.env.local` / `.env.*.local`）、常被阅读以了解配置项
// ⇒ 属实为**假阳性**（且 `bash` 等无路径入参的工具本就不经本守卫 ⇒ 拦截无实际安全收益）。
//
// 语义：**仅在 deny 命中后**再判定一次 ⇒ 放行面**显式且极窄**（仅列已知模板名），
// 不影响 `.env` / `.env.local` / `.env.production` 等**真实密钥**文件的拒绝。
const DEFAULT_ALLOW_PATTERNS: string[] = [
  '**/.env.example',
  '**/.env.sample',
  '**/.env.template',
  '**/.env.dist',
  '**/.env.defaults',
  '**/.env.tmpl',
];

export interface PathGuardConfig {
  /** 只读操作拒绝的路径模式 */
  denyRead: string[];
  /** 写入操作拒绝的路径模式（继承 denyRead） */
  denyWrite: string[];
}

export interface PathCheckResult {
  allowed: boolean;
  reason?: string;
}

/** 加载环境变量追加配置 */
function loadEnvDenyPatterns(): string[] {
  try {
    const raw = getRuntimeConfig<string>('loops.pathDenyList');
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((p): p is string => typeof p === 'string');
  } catch {
    return [];
  }
}

/**
 * 将 glob 模式转换为正则表达式
 * 支持 **、*、? 等基本 glob 语法
 */
function globToRegex(pattern: string): RegExp {
  let regexStr = '';

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];

    if (ch === '*' && pattern[i + 1] === '*') {
      // ** 匹配任意路径段（包括 /）
      i++; // 跳过第二个 *
      if (pattern[i + 1] === '/') {
        i++; // 跳过 /
        regexStr += '(?:.*/)?';
      } else {
        regexStr += '.*';
      }
    } else if (ch === '*') {
      // * 匹配单段内任意字符（不含 /）
      regexStr += '[^/]*';
    } else if (ch === '?') {
      regexStr += '[^/]';
    } else if (ch === '.') {
      regexStr += '\\.';
    } else {
      // 转义其他正则特殊字符
      regexStr += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }

  return new RegExp('^' + regexStr + '$');
}

/** 缓存已编译的 glob 正则 */
const regexCache = new Map<string, RegExp>();

function getCachedRegex(pattern: string): RegExp {
  let cached = regexCache.get(pattern);
  if (!cached) {
    cached = globToRegex(pattern);
    regexCache.set(pattern, cached);
  }
  return cached;
}

/**
 * 路径提取与读/写分级所用的工具名集合。
 *
 * **真实名来自 `./tool-constants.js`（与 `FileIOLoopDetector` 共享取值 —— 裁定①：不可硬并、共享取值）**；
 * 本文件只在其上**扩展**一类成员：**工具别名** —— 模型可能按别名调用（`read` / `cat` / `write` /
 * `echo` / `find` / …），而别名解析发生在守卫之后，故守卫必须一并容忍（别名取自各工具类的 `aliases` 声明）。
 * `notebook`（写 `.ipynb`，入参键 `notebook_path`）已含于共享写集合，无需另列。
 *
 * ⚠️ 2026-09-26 修复（本仓「名字漂移」家族第 ⑤ 处）：本文件原有**自带内联清单**，且与
 * `tool-constants` 同型地抄了 CC 名（`write_file` / `edit_file` / `replace_in_file` / …）⇒
 * `_extractPath` 恒返回 null（`checkToolCall()` 走「无路径参数」分支**直接放行** ⇒ 守卫完全不生效）、
 * `_isWriteTool` 恒 false（含锁文件的 `checkWrite()` 分支不可达）。
 */

/** 整文件读（入参键 `file_path`）+ 别名 */
const READ_FILE_TOOL_NAMES = new Set([...FILE_READ_TOOLS, 'read', 'cat']);

/** 搜索类读（入参键 `path` / `searchPath`）+ 别名（本地别名集，区别于 `tool-constants` 的注册名清单） */
const SEARCH_TOOL_ALIASES = new Set([
  ...SHARED_SEARCH_TOOLS,
  'find',
  'files',
  'search',
  'regex',
  'find_text',
  'search_files',
  'find_files',
]);

/** 写类（入参键 `file_path` / `notebook_path`）+ 别名（本地别名集，区别于 `tool-constants` 的注册名清单） */
const WRITE_TOOL_ALIASES = new Set([
  ...SHARED_WRITE_TOOLS,
  'write',
  'echo',
  // 2026-11-19：`write_project_file` 已并入共享 `WRITE_TOOLS`（同批补齐 `FileIOLoopDetector`
  // 的项目文件读写循环追踪）⇒ 此处**不再单列**（消除重复登记）。
  // 旧注释所称「共享集会被漂移守卫误判」已失效：守卫的 REGISTERED 现读 `TOOL_NAME_CONSTANTS`
  // （D11-B，2026-10-11），`write_project_file` 本就在生成物与常量表内。
]);

/** 「路径语义」键集合（只读视图；单一事实源见 `tool-constants.ts`） */
const PATH_ARG_KEY_SET = new Set<string>(PATH_ARG_KEYS);

/**
 * PathGuard 可选项（2026-09-29，spec `pathguard-registry-driven-args.md` T1）。
 *
 * `resolvePathArgKeys` 由调用方注入（**运行期注册表**派生），使"哪个入参是路径"的判定
 * **不再绑死静态工具名名单** ⇒ 覆盖外部 MCP 动态注册的工具（`mcp__<server>__<tool>`）。
 *
 * 返回值语义：
 *  - `string[]`：该工具在注册表中声明的入参名（本类会再与 `PATH_ARG_KEYS` 求交）；
 *  - `null`：注册表中**查不到**该工具 ⇒ 回退既有静态名单（G3：零回归）。
 *
 * 未注入 ⇒ 恒走静态名单（与历史行为逐字段一致）。
 */
export interface PathGuardOptions {
  resolvePathArgKeys?: (toolName: string) => string[] | null;
}

/** 按候选顺序取第一个字符串型路径参数 */
function pickPathArg(
  args: Record<string, unknown>,
  keys: string[]
): string | null {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string') return value;
  }
  return null;
}

export class PathGuard {
  private config: PathGuardConfig;
  /** 运行期注册表派生解析器；未注入 ⇒ 恒走静态名单 */
  private readonly resolvePathArgKeys?: (toolName: string) => string[] | null;

  constructor(options?: PathGuardOptions) {
    const envPatterns = loadEnvDenyPatterns();

    this.config = {
      denyRead: [...DEFAULT_DENY_PATTERNS, ...envPatterns],
      denyWrite: [...DEFAULT_DENY_WRITE_PATTERNS, ...envPatterns],
    };
    this.resolvePathArgKeys = options?.resolvePathArgKeys;
  }

  /**
   * 检查读取操作的目标路径是否允许
   */
  checkRead(targetPath: string): PathCheckResult {
    return this._check(targetPath, this.config.denyRead, 'read');
  }

  /**
   * 检查写入操作的目标路径是否允许
   */
  checkWrite(targetPath: string): PathCheckResult {
    return this._check(targetPath, this.config.denyWrite, 'write');
  }

  /**
   * 检查工具调用是否允许（根据 toolName 判断读/写）
   */
  checkToolCall(
    toolName: string,
    args: Record<string, unknown>
  ): PathCheckResult {
    const path = this._extractPath(toolName, args);
    if (!path) return { allowed: true }; // 没有路径参数，放行

    const isWrite = this._isWriteTool(toolName);
    const result = isWrite ? this.checkWrite(path) : this.checkRead(path);

    // observeOnly 模式：降级为警告（不阻断）
    if (!result.allowed && isLoopObserveOnly()) {
      logger.warn(`[OBSERVE] PathGuard 本应拦截工具调用`, {
        tool: toolName,
        path,
        reason: result.reason,
      });
      return { allowed: true };
    }

    return result;
  }

  /**
   * 归一化路径后做 glob 匹配
   *
   * 命中 deny 后**再**过一次**模板白名单**（`DEFAULT_ALLOW_PATTERNS`）—— 见该常量注释（台账 S27）。
   */
  private _check(
    targetPath: string,
    patterns: string[],
    operation: string
  ): PathCheckResult {
    const normalized = targetPath.replace(/\\/g, '/').toLowerCase();

    for (const pattern of patterns) {
      const regex = getCachedRegex(pattern.toLowerCase());
      if (regex.test(normalized)) {
        // 模板白名单：`.env.example` 等非密钥示例文件不拦（仅在 deny 命中后判定 ⇒ 面极窄）
        if (this._matchesAllowList(normalized)) {
          return { allowed: true };
        }
        return {
          allowed: false,
          reason: `路径 "${targetPath}" 命中拒绝列表 (${operation}: ${pattern})`,
        };
      }
    }

    return { allowed: true };
  }

  /** 是否命中**模板白名单**（非密钥的示例 / 模板文件；见 `DEFAULT_ALLOW_PATTERNS` 注释） */
  private _matchesAllowList(normalizedPath: string): boolean {
    for (const pattern of DEFAULT_ALLOW_PATTERNS) {
      if (getCachedRegex(pattern).test(normalizedPath)) {
        return true;
      }
    }
    return false;
  }

  /**
   * 从工具调用 args 中提取路径参数
   *
   * 参数名判据 = 工具类的 `params` 声明（`file_read`/`file_write`/`file_edit` 均为 `file_path`；
   * `notebook` 为 `notebook_path`；`glob` 为 `path`，`grep` 为 `searchPath`）。
   * 旧名 `path`/`filePath` 保留为兜底。
   */
  private _extractPath(
    toolName: string,
    args: Record<string, unknown>
  ): string | null {
    // ① 运行期注册表分支（2026-09-29）—— 仅当调用方注入了解析器；覆盖 MCP 动态工具
    const resolveKeys = this.resolvePathArgKeys;
    if (resolveKeys) {
      const declared = resolveKeys(toolName);
      if (declared) {
        // 与「路径语义」键集合**求交**：注册表"声明了" ≠ "是路径" ⇒ 不收窄会误拦（spec G2）
        const keys = declared.filter((k) => PATH_ARG_KEY_SET.has(k));
        return keys.length > 0 ? pickPathArg(args, keys) : null;
      }
      // ② 注册表查不到 ⇒ 回退静态名单（如实留痕，不静默）
      logger.debug('PathGuard: 注册表未命中，回退静态名单', {
        tool: toolName,
      });
    }

    // ③ 既有静态名单分支（未注入解析器时零行为变化）
    // 整文件读类工具
    if (READ_FILE_TOOL_NAMES.has(toolName)) {
      // 2026-11-19：补 `relativePath` —— `read_project_file`（项目文件夹读）的路径键，
      // 与写侧 P0-9 对称；缺它 ⇒ 静态分支取不到路径 ⇒ 直接放行（fail-open）。
      return pickPathArg(args, [
        'file_path',
        'path',
        'filePath',
        'relativePath',
      ]);
    }
    // 写文件类工具
    if (WRITE_TOOL_ALIASES.has(toolName)) {
      return pickPathArg(args, [
        'file_path',
        'notebook_path',
        'path',
        'filePath',
        // P0-9（2026-10-04）：`write_project_file` 的路径入参键
        'relativePath',
      ]);
    }
    // 搜索/glob 类
    if (SEARCH_TOOL_ALIASES.has(toolName)) {
      return pickPathArg(args, [
        'path',
        'directory',
        'searchPath',
        'target_directory',
      ]);
    }
    return null;
  }

  /**
   * 判断是否写操作工具
   *
   * 与 `_extractPath()` 的写分支共用 `WRITE_TOOL_ALIASES`（其真实名来自 `./tool-constants.js`）。
   *
   * ⚠️ 已知边界（2026-09-29，如实标注）：**写判定仍只用静态名单** —— 注册表分支解析出的
   * 名单外工具（含 MCP 动态工具）会落到此处 ⇒ `false` ⇒ 按**读**处理（只套 `denyRead`）。
   * 这是**保守**选择（现状对它们**完全不检查**）⇒ 属净收紧；若将来要覆盖 `denyWrite`，
   * 需让注册表同时声明"读写语义"（本 spec 未涉及）。
   */
  private _isWriteTool(toolName: string): boolean {
    return WRITE_TOOL_ALIASES.has(toolName);
  }
}

/** 工厂函数 */
export function createPathGuard(options?: PathGuardOptions): PathGuard {
  return new PathGuard(options);
}
