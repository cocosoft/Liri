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
 * 「路径语义」入参键集合（**单一事实源**）。
 *
 * 2026-10-20（U-02 v2 / P3）由 `query/tool-constants.ts` **下沉**到 infra：
 * 消费方横跨 `query/PathGuard`（app）、`tasks/lro`（app）与
 * `chat/services/ToolExecutionService`（app），而后两者反向依赖 `query` 会与
 * 「`query → chat`」（`ChatManagerTAORAdapter`）成环 ⇒ 落到无出向依赖的 utils。
 * 原取用路径 `@modules/query` 仍可用（`query/tool-constants.ts` 再导出）。
 *
 * 消费方：`PathGuard._extractPath()`（静态名单分支直接使用；**运行期注册表分支**用它对
 * "注册表声明的入参名"做**求交过滤**）；`findWorkspaceEscape()`（隔离区越界判定）。
 *
 * 为什么必须收窄（2026-09-29，spec `pathguard-registry-driven-args.md` §3.2）：
 * 注册表能给出某工具的**全部**入参名，但"某个入参是不是路径"无法从注册表得知；
 * 若把全部字符串入参都当路径，会误拦 URL / 提示词里形似 `.env` 通配模式的值 ⇒ **必须**收窄。
 */
export const PATH_ARG_KEYS: readonly string[] = [
  'file_path',
  'notebook_path',
  'path',
  'searchPath',
  'directory',
  'target_directory',
  'filePath',
  // P0-9（2026-10-04）：`write_project_file` 的路径入参键（相对项目文件夹）
  'relativePath',
  // 2026-12-30（issue #1880）：shell 类工具允许显式指定执行目录
  // （BashTool.cwd / PowerShellTool.workingDirectory）；纳入单一事实源，
  // 否则严格工作区边界与 auto-local 判定看不到该路径、可绕出工作区。
  'cwd',
  'workingDirectory',
  // 2026-12-30（issue #2288）：补齐媒体/生成类工具的 input/output 路径入参键
  'inputPath',
  'outputPath',
  'input_path',
  'output_path',
  'filepath',
  'target_path',
  'source_path',
  'sourcePath',
  'targetPath',
  'new_path',
  'destination',
];

/** 一次命中的路径入参；`key` 为**嵌套路径**（如 `operations[0].outputPath`） */
export interface PathArgMatch {
  key: string;
  value: string;
}

export interface CollectPathArgValuesOptions {
  /** 递归深度上限（顶层键为 0），默认 6；到上限停止深入，已命中的键照常返回 */
  maxDepth?: number;
  /**
   * 键名判定（缺省 = 与 `keys` **完全相等**、大小写敏感）。
   * 提供时**覆盖** `keys` —— 供执行层用 `path|file` 子串口径复用同一遍历骨架。
   */
  match?: (key: string) => boolean;
}

const DEFAULT_PATH_ARG_MAX_DEPTH = 6;

/**
 * 只遍历普通对象 / 数组：`Buffer`、TypedArray、`Date`、函数等直接跳过
 * （它们的可枚举属性不是"工具入参"，遍历既无意义又昂贵）。
 */
function isTraversable(
  value: unknown
): value is Record<string, unknown> | unknown[] {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return true;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * **递归**收集入参里的路径字符串（单一遍历骨架，四个消费方共用）。
 *
 * 语义：
 * - 递归遍历对象与数组，`key` 用点号 / 下标表示嵌套位置（`operations[0].outputPath`）；
 * - 只收**键名命中**且值是非空字符串（trim 后长度 > 0）的项；数组元素本身是字符串时，
 *   只有父键命中才收集整组（`paths[0]` / `paths[1]` …）；
 * - 防循环引用（`WeakSet`）+ 深度上限（默认 6），到上限即停止深入；
 * - 跳过非普通对象；结果按 `key + value` 去重。
 *
 * 为什么必须递归：媒体 / 批量工具把真正的落点放在 `operations[]` 里
 * （issue #2288），只读顶层的实现看不见 ⇒ 边界判定与权限闸可被嵌套入参绕过。
 */
export function collectPathArgValues(
  input: Record<string, unknown>,
  keys: readonly string[] = PATH_ARG_KEYS,
  options: CollectPathArgValuesOptions = {}
): PathArgMatch[] {
  const maxDepth = options.maxDepth ?? DEFAULT_PATH_ARG_MAX_DEPTH;
  const keySet = new Set(keys);
  const isPathKey =
    options.match ?? ((key: string): boolean => keySet.has(key));

  const matches: PathArgMatch[] = [];
  const seenEntries = new Set<string>();
  const seenObjects = new WeakSet<object>();

  const push = (key: string, raw: string): void => {
    const value = raw.trim();
    if (!value) return;
    const dedupeKey = `${key}\u0000${value}`;
    if (seenEntries.has(dedupeKey)) return;
    seenEntries.add(dedupeKey);
    matches.push({ key, value });
  };

  const walk = (
    node: unknown,
    prefix: string,
    depth: number,
    parentIsPathKey: boolean
  ): void => {
    if (!isTraversable(node)) return;
    if (seenObjects.has(node)) return; // 防循环引用
    seenObjects.add(node);

    if (Array.isArray(node)) {
      for (let index = 0; index < node.length; index += 1) {
        const item = node[index] as unknown;
        const itemKey = `${prefix}[${index}]`;
        if (typeof item === 'string') {
          if (parentIsPathKey) push(itemKey, item);
          continue;
        }
        if (depth >= maxDepth) continue;
        walk(item, itemKey, depth + 1, false);
      }
      return;
    }

    for (const [key, value] of Object.entries(node)) {
      const childKey = prefix ? `${prefix}.${key}` : key;
      const hit = isPathKey(key);
      if (typeof value === 'string') {
        if (hit) push(childKey, value);
        continue;
      }
      if (depth >= maxDepth) continue;
      walk(value, childKey, depth + 1, hit);
    }
  };

  walk(input, '', 0, false);
  return matches;
}
