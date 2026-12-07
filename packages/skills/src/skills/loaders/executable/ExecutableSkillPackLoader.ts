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
 * ExecutableSkillPackLoader（P2 阶段 1，2026-12-08）
 *
 * **只登记与校验，不执行**：读取 `~/.pyapp/skills-executable/<name>/skill.json`，
 * 严格校验清单后返回结构化描述。入口脚本永远不会在本模块内被运行。
 *
 * 隔离约束：
 * - 目录与 prompt 型技能（`~/.pyapp/skills/`）物理分离；
 * - 结果**不注入** `skillRegistry`，`SkillTool` 仍然只能执行 prompt 型；
 * - 默认关闭（`EXECUTABLE_SKILLS=false`）⇒ 不扫描任何目录。
 *
 * 执行器（沙箱 / 权限授予 / 审计）属后续独立阶段，需单独评审。
 */

import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'fs';
import { extname, join, resolve, sep } from 'path';
import { resolveExecutableSkillsDir } from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';
import { feature } from '@openliri/kernel';
import {
  hasSensitivePermission,
  validateSkillPermissions,
} from '../adapter/SkillPermission';
import type { SkillPermission } from '../adapter/SkillPermission';

const logger = getLogger('skills:executablePacks');

const MANIFEST_FILE = 'skill.json';
const ENTRY_EXTENSIONS: readonly string[] = ['.js', '.mjs', '.cjs', '.ts'];
const RUNTIMES: readonly string[] = ['node', 'bun'];
const PACK_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** 校验通过的可执行技能包（**尚未执行过**） */
export interface ExecutableSkillPack {
  name: string;
  version: string;
  description: string;
  /** 入口脚本的绝对路径（已确认位于包目录内且扩展名受限） */
  entry: string;
  /** 声明式权限（当前仅展示；不授予任何能力） */
  permissions: SkillPermission[];
  /** 资产目录绝对路径列表 */
  assets: string[];
  /**
   * 声明/推断的运行时（仅登记；阶段 2 执行器据此选择解释器）。
   * 缺省规则：`.ts` ⇒ bun，其余 ⇒ node。
   */
  runtime: 'node' | 'bun';
  /** 包根目录绝对路径 */
  rootPath: string;
  /** 是否声明了敏感权限（command / file-write / host-access） */
  sensitive: boolean;
}

/** 非法包：保留目录名与全部错误，便于用户修复 */
export interface ExecutableSkillPackIssue {
  pack: string;
  errors: string[];
}

/** 扫描结果 */
export interface ExecutableSkillPacksResult {
  /** 开关是否开启；关闭时列表恒为空 */
  enabled: boolean;
  packs: ExecutableSkillPack[];
  invalid: ExecutableSkillPackIssue[];
}

function isInsideRoot(root: string, candidate: string): boolean {
  const normalize = (value: string): string =>
    process.platform === 'win32' ? value.toLowerCase() : value;
  const normalizedRoot = normalize(root);
  return (
    normalize(candidate) === normalizedRoot ||
    normalize(candidate).startsWith(normalizedRoot + sep)
  );
}

/**
 * 真实路径校验（防符号链接 / Windows junction 逃逸）。
 *
 * 词法 `resolve` 无法识别链接：包内一个指向外部目录的链接，词法上仍在包内。
 * 因此在**存在性校验通过后**再按 `realpath` 复核一次。
 */
function assertRealPathInsideRoot(
  root: string,
  absolute: string,
  field: string,
  errors: string[]
): boolean {
  try {
    const realRoot = realpathSync(root);
    const realTarget = realpathSync(absolute);
    if (!isInsideRoot(realRoot, realTarget)) {
      errors.push(`${field} 的真实路径越出技能包目录（符号链接/链接目录）`);
      return false;
    }
    return true;
  } catch (error) {
    errors.push(
      `${field} 真实路径解析失败: ${error instanceof Error ? error.message : String(error)}`
    );
    return false;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readManifest(
  manifestPath: string,
  errors: string[]
): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf-8'));
  } catch (error) {
    errors.push(
      `${MANIFEST_FILE} 解析失败: ${error instanceof Error ? error.message : String(error)}`
    );
    return null;
  }
  const manifest = asRecord(parsed);
  if (!manifest) {
    errors.push(`${MANIFEST_FILE} 必须是 JSON 对象`);
  }
  return manifest;
}

function resolveInsideRoot(
  root: string,
  value: unknown,
  field: string,
  errors: string[]
): string | null {
  if (typeof value !== 'string' || value.trim().length === 0) {
    errors.push(`${field} 必须是非空字符串`);
    return null;
  }
  const normalized = value.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    errors.push(`${field} 不能是绝对路径`);
    return null;
  }
  const absolute = resolve(root, normalized);
  if (!isInsideRoot(root, absolute)) {
    errors.push(`${field} 不能越出技能包目录`);
    return null;
  }
  return absolute;
}

function readEntry(
  root: string,
  value: unknown,
  errors: string[]
): string | null {
  const entry = resolveInsideRoot(root, value, 'entry', errors);
  if (!entry) return null;
  if (!ENTRY_EXTENSIONS.includes(extname(entry).toLowerCase())) {
    errors.push(`entry 扩展名必须是 ${ENTRY_EXTENSIONS.join(' / ')}`);
    return null;
  }
  if (!existsSync(entry) || !statSync(entry).isFile()) {
    errors.push('entry 指向的文件不存在');
    return null;
  }
  if (!assertRealPathInsideRoot(root, entry, 'entry', errors)) {
    return null;
  }
  return entry;
}

function readRuntime(
  value: unknown,
  entry: string,
  errors: string[]
): 'node' | 'bun' {
  const fallback: 'node' | 'bun' =
    extname(entry).toLowerCase() === '.ts' ? 'bun' : 'node';
  if (value === undefined) return fallback;
  if (value === 'node' || value === 'bun') return value;
  errors.push(`runtime 必须是 ${RUNTIMES.join(' / ')}`);
  return fallback;
}

function readPermissions(value: unknown, errors: string[]): SkillPermission[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    errors.push('permissions 必须是数组');
    return [];
  }
  const error = validateSkillPermissions(value);
  if (error) {
    errors.push(error);
    return [];
  }
  return value as SkillPermission[];
}

function readAssets(root: string, value: unknown, errors: string[]): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    errors.push('assets 必须是数组');
    return [];
  }
  const assets: string[] = [];
  for (const item of value) {
    const absolute = resolveInsideRoot(root, item, 'assets 条目', errors);
    if (!absolute) continue;
    if (!existsSync(absolute) || !statSync(absolute).isDirectory()) {
      errors.push(`assets 条目不存在或不是目录: ${String(item)}`);
      continue;
    }
    if (!assertRealPathInsideRoot(root, absolute, 'assets 条目', errors)) {
      continue;
    }
    assets.push(absolute);
  }
  return assets;
}

/**
 * 解析并校验单个技能包目录。
 * 导出仅供门禁用例断言；生产入口为 `loadExecutableSkillPacks()`。
 */
export function parseExecutableSkillPack(
  rootPath: string,
  manifestPath: string
): { pack: ExecutableSkillPack | null; errors: string[] } {
  const errors: string[] = [];
  const manifest = readManifest(manifestPath, errors);
  if (!manifest) return { pack: null, errors };

  const name = manifest.name;
  if (typeof name !== 'string' || !PACK_NAME_PATTERN.test(name)) {
    errors.push('name 必须匹配 ^[A-Za-z0-9][A-Za-z0-9._-]*$');
  }
  const version = manifest.version;
  if (typeof version !== 'string' || version.trim().length === 0) {
    errors.push('version 必须是非空字符串');
  }
  const description =
    typeof manifest.description === 'string' ? manifest.description : '';

  const entry = readEntry(rootPath, manifest.entry, errors);
  const runtime = entry ? readRuntime(manifest.runtime, entry, errors) : 'node';
  const permissions = readPermissions(manifest.permissions, errors);
  const assets = readAssets(rootPath, manifest.assets, errors);

  if (
    typeof name !== 'string' ||
    typeof version !== 'string' ||
    !entry ||
    errors.length > 0
  ) {
    return { pack: null, errors };
  }

  return {
    pack: {
      name,
      version,
      description,
      entry,
      permissions,
      assets,
      runtime,
      rootPath,
      sensitive: hasSensitivePermission(permissions),
    },
    errors,
  };
}

/**
 * 扫描可执行技能包目录（默认关闭）。
 * @param rootDir 包根目录（测试可注入；生产用 `resolveExecutableSkillsDir()`）
 */
export function loadExecutableSkillPacks(
  rootDir: string = resolveExecutableSkillsDir()
): ExecutableSkillPacksResult {
  if (!feature('EXECUTABLE_SKILLS')) {
    return { enabled: false, packs: [], invalid: [] };
  }

  const result: ExecutableSkillPacksResult = {
    enabled: true,
    packs: [],
    invalid: [],
  };
  const seenNames = new Set<string>();
  if (!existsSync(rootDir)) return result;

  let entries;
  try {
    entries = readdirSync(rootDir, { withFileTypes: true });
  } catch (error) {
    logger.warn('可执行技能包目录不可读', {
      rootDir,
      error: error instanceof Error ? error.message : String(error),
    });
    return result;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const packDir = join(rootDir, entry.name);
    const manifestPath = join(packDir, MANIFEST_FILE);
    if (!existsSync(manifestPath)) continue;

    const { pack, errors } = parseExecutableSkillPack(packDir, manifestPath);
    if (pack) {
      if (seenNames.has(pack.name)) {
        result.invalid.push({
          pack: entry.name,
          errors: [`name 与已加载技能包重复: ${pack.name}`],
        });
        continue;
      }
      seenNames.add(pack.name);
      result.packs.push(pack);
    } else {
      result.invalid.push({ pack: entry.name, errors });
    }
  }

  return result;
}
