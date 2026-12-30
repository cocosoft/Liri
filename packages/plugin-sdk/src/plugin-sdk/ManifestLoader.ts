/**
 * PluginManifestLoader - 插件清单加载器
 *
 * 支持从 package.json（pyapp 字段）、plugin.json、plugin.yaml 加载插件清单。
 * 对标 Hermes plugin.yaml 规范。
 */

import { readFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';

import type {
  PluginManifest,
  PluginSkillManifest,
  PluginHookManifest,
  PluginValidationResult,
  PluginValidationError,
  PluginValidationWarning,
} from './types';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('plugin-sdk:ManifestLoader');

/** 支持的清单文件名（按优先级排序） */
const MANIFEST_FILENAMES = [
  'plugin.yaml',
  'plugin.yml',
  'plugin.json',
  'package.json',
];

/** YAML 键值对解析（极简实现，仅支持 plugin.yaml 常用结构） */
function parseYamlScalar(raw: string): unknown {
  const value = raw.trim();
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null' || value === '~') return null;
  if (/^-?\d+$/.test(value)) return parseInt(value, 10);
  if (/^-?\d+\.\d+$/.test(value)) return parseFloat(value);
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1).trim();
    if (!inner) return [];
    return inner
      .split(',')
      .map((item) => parseYamlScalar(item.trim()))
      .filter((item) => item !== '');
  }
  return value;
}

/**
 * issue #2285：极简 YAML 解析按缩进层级构建 map/list，列表项只在所属 key 下写入，
 * 不再把列表项写到父对象所有字段。
 */
function parseSimpleYaml(text: string): Record<string, unknown> {
  const lines: Array<{ indent: number; content: string }> = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const expanded = rawLine.replace(/\t/g, '  ');
    const trimmed = expanded.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = expanded.length - expanded.trimStart().length;
    lines.push({ indent, content: trimmed });
  }
  if (lines.length === 0) return {};
  let idx = 0;

  const parseBlock = (indent: number): unknown => {
    const first = lines[idx];
    if (!first) return {};
    const isList = first.content.startsWith('- ') || first.content === '-';
    if (isList) {
      const arr: unknown[] = [];
      while (idx < lines.length) {
        const line = lines[idx]!;
        if (
          line.indent !== indent ||
          !(line.content.startsWith('- ') || line.content === '-')
        ) {
          break;
        }
        const rest = line.content === '-' ? '' : line.content.slice(2).trim();
        idx++;
        if (rest === '') {
          if (idx < lines.length && lines[idx]!.indent > indent) {
            arr.push(parseBlock(lines[idx]!.indent));
          } else {
            arr.push(null);
          }
        } else if (rest.includes(':')) {
          const obj: Record<string, unknown> = {};
          const colon = rest.indexOf(':');
          const key = rest.slice(0, colon).trim();
          const val = rest.slice(colon + 1).trim();
          if (key) {
            if (val !== '') obj[key] = parseYamlScalar(val);
            else if (idx < lines.length && lines[idx]!.indent > indent) {
              obj[key] = parseBlock(lines[idx]!.indent);
            } else {
              obj[key] = {};
            }
          }
          if (idx < lines.length && lines[idx]!.indent > indent) {
            const nested = parseBlock(lines[idx]!.indent);
            if (
              nested &&
              typeof nested === 'object' &&
              !Array.isArray(nested)
            ) {
              Object.assign(obj, nested as Record<string, unknown>);
            }
          }
          arr.push(obj);
        } else {
          arr.push(parseYamlScalar(rest));
        }
      }
      return arr;
    }

    const map: Record<string, unknown> = {};
    while (idx < lines.length) {
      const line = lines[idx]!;
      if (line.indent !== indent) break;
      if (line.content.startsWith('- ') || line.content === '-') break;
      const colon = line.content.indexOf(':');
      if (colon <= 0) {
        idx++;
        continue;
      }
      const key = line.content.slice(0, colon).trim();
      const rest = line.content.slice(colon + 1).trim();
      idx++;
      if (rest !== '') {
        map[key] = parseYamlScalar(rest);
      } else if (idx < lines.length && lines[idx]!.indent > indent) {
        map[key] = parseBlock(lines[idx]!.indent);
      } else {
        map[key] = {};
      }
    }
    return map;
  };

  const parsed = parseBlock(lines[0]!.indent);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

/** 查找清单文件路径 */
function findManifestFile(
  dir: string
): { path: string; format: 'json' | 'yaml' | 'package' } | null {
  for (const filename of MANIFEST_FILENAMES) {
    const fullPath = join(dir, filename);
    if (existsSync(fullPath)) {
      if (filename === 'package.json')
        return { path: fullPath, format: 'package' };
      if (filename.endsWith('.yaml') || filename.endsWith('.yml'))
        return { path: fullPath, format: 'yaml' };
      return { path: fullPath, format: 'json' };
    }
  }
  return null;
}

/** 从 JSON 对象中提取 plugin manifest */
function extractFromJson(
  data: Record<string, unknown>,
  format: 'json' | 'yaml' | 'package'
): Partial<PluginManifest> | null {
  if (format === 'package') {
    const pyapp = data['pyapp'];
    if (!pyapp || typeof pyapp !== 'object') return null;
    return pyapp as unknown as PluginManifest;
  }
  return data as unknown as PluginManifest;
}

/** 验证必填字段 */
function validateManifest(
  manifest: Partial<PluginManifest>,
  source: string
): PluginValidationResult {
  const errors: PluginValidationError[] = [];
  const warnings: PluginValidationWarning[] = [];

  const requiredFields: Array<{ field: keyof PluginManifest; label: string }> =
    [
      { field: 'id', label: 'id' },
      { field: 'name', label: 'name' },
      { field: 'version', label: 'version' },
      { field: 'description', label: 'description' },
      { field: 'author', label: 'author' },
      { field: 'type', label: 'type' },
    ];

  for (const { field, label } of requiredFields) {
    if (!manifest[field]) {
      errors.push({
        field: label,
        message: `缺少必填字段: ${label}`,
        code: 'MISSING_REQUIRED_FIELD',
      });
    }
  }

  // PY-4：main 与 entry.python 二选一（Python 插件可省略 main）
  const hasMain = typeof manifest.main === 'string' && manifest.main.length > 0;
  const hasPythonEntry =
    typeof manifest.entry?.python === 'string' &&
    manifest.entry.python.length > 0;
  if (!hasMain && !hasPythonEntry) {
    errors.push({
      field: 'main',
      message: '插件入口不能为空：需提供 main 或 entry.python（至少其一）',
      code: 'MISSING_ENTRY',
    });
  }

  if (typeof manifest.engine === 'string' && manifest.version) {
    const validEngines = ['>=1.0.0', '>=2.0.0', '>=3.0.0'];
    if (!validEngines.includes(manifest.engine)) {
      warnings.push({
        field: 'engine',
        message: `引擎版本 "${manifest.engine}" 不在推荐范围内`,
        code: 'UNSUPPORTED_ENGINE',
      });
    }
  }

  if (manifest.skills && Array.isArray(manifest.skills)) {
    for (const skill of manifest.skills as PluginSkillManifest[]) {
      if (!skill.id || !skill.name) {
        errors.push({
          field: 'skills',
          message: '技能缺少 id 或 name',
          code: 'INVALID_SKILL',
        });
      }
    }
  }

  // 声明式服务注入（inject）字段校验：必须是字符串数组
  for (const field of ['inject', 'injectOptional'] as const) {
    const value = manifest[field];
    if (value !== undefined) {
      if (
        !Array.isArray(value) ||
        !value.every((item) => typeof item === 'string')
      ) {
        errors.push({
          field,
          message: `字段 "${field}" 必须是字符串数组（服务名列表）`,
          code: 'INVALID_INJECT_FIELD',
        });
      }
    }
  }

  // A2b：声明式服务提供（provides）字段校验
  if (manifest.provides !== undefined) {
    if (
      !Array.isArray(manifest.provides) ||
      !manifest.provides.every((item) => typeof item === 'string')
    ) {
      errors.push({
        field: 'provides',
        message: '字段 "provides" 必须是字符串数组（服务名列表）',
        code: 'INVALID_PROVIDES_FIELD',
      });
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

/** 加载插件清单 */
export function loadPluginManifest(dir: string): {
  manifest: PluginManifest | null;
  validation: PluginValidationResult;
  source: string;
} {
  const found = findManifestFile(dir);

  if (!found) {
    return {
      manifest: null,
      validation: {
        valid: false,
        errors: [
          {
            field: 'file',
            message: '未找到插件清单文件',
            code: 'MANIFEST_NOT_FOUND',
          },
        ],
        warnings: [],
      },
      source: dir,
    };
  }

  try {
    const content = readFileSync(found.path, 'utf-8');
    let raw: Record<string, unknown>;

    if (found.format === 'yaml') {
      raw = parseSimpleYaml(content);
    } else {
      raw = JSON.parse(content) as Record<string, unknown>;
    }

    const partial = extractFromJson(raw, found.format);
    if (!partial) {
      return {
        manifest: null,
        validation: {
          valid: false,
          errors: [
            {
              field: 'pyapp',
              message: 'package.json 中缺少 "pyapp" 字段',
              code: 'MISSING_PYAPP_FIELD',
            },
          ],
          warnings: [],
        },
        source: found.path,
      };
    }

    const validation = validateManifest(partial, found.path);

    return {
      manifest: validation.valid ? (partial as PluginManifest) : null,
      validation,
      source: found.path,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      manifest: null,
      validation: {
        valid: false,
        errors: [
          {
            field: 'file',
            message: `解析清单失败: ${message}`,
            code: 'PARSE_ERROR',
          },
        ],
        warnings: [],
      },
      source: found.path,
    };
  }
}

/** 批量加载目录中的插件清单 */
export function loadPluginManifests(dirs: string[]): Array<{
  manifest: PluginManifest | null;
  validation: PluginValidationResult;
  source: string;
}> {
  return dirs.map((dir) => loadPluginManifest(dir));
}

/** 获取清单中的技能列表 */
export function getPluginSkills(
  manifest: PluginManifest
): PluginSkillManifest[] {
  return manifest.skills || [];
}

/** 获取清单中的钩子列表 */
export function getPluginHooks(manifest: PluginManifest): PluginHookManifest[] {
  return manifest.hooks || [];
}
