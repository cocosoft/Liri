/**
 * W2：`.liri-pack` 全栈包格式 —— 目录布局校验、摘要与 `liri-pack.yaml` 解析。
 *
 * 纯函数、无 IO：安装器把解包后的文件映射传入校验；实际落盘/提权/进程由宿主负责。
 */

import { createHash } from 'node:crypto';

import {
  WORKBENCH_EXTENSION_CAPABILITY_SET,
  isValidExtensionPermission,
  validateWorkbenchExtensionManifest,
  type WorkbenchExtensionManifest,
} from '@openliri/workbench-sdk';

export * from './scaffold';

export const LIRI_PACK_FORMAT_VERSION = 1;
export const PACK_MANIFEST_FILE = 'workbench.manifest.json';
export const PACK_YAML_FILE = 'liri-pack.yaml';

export type LiriPackFileContent = string | Uint8Array;

export interface LiriPackValidationResult {
  ok: boolean;
  errors: string[];
  manifest?: WorkbenchExtensionManifest;
  digest?: string;
}

function isSafePackPath(path: string): boolean {
  if (!path || path.trim() !== path) return false;
  if (path.includes('\\') || path.includes('\0')) return false;
  if (/^[A-Za-z]:/u.test(path) || path.startsWith('/')) return false;
  const segments = path.split('/');
  if (
    segments.some((segment) => !segment || segment === '.' || segment === '..')
  ) {
    return false;
  }
  return true;
}

function normalizeFiles(files: Record<string, LiriPackFileContent>): {
  errors: string[];
  normalized: Map<string, LiriPackFileContent>;
} {
  const errors: string[] = [];
  const normalized = new Map<string, LiriPackFileContent>();
  const caseSeen = new Map<string, string>();
  for (const [rawPath, content] of Object.entries(files)) {
    if (!isSafePackPath(rawPath)) {
      errors.push(`unsafe pack path: ${rawPath}`);
      continue;
    }
    const key = rawPath.toLowerCase();
    const previous = caseSeen.get(key);
    if (previous) {
      errors.push(
        `duplicate pack path (case-insensitive): ${rawPath} / ${previous}`
      );
      continue;
    }
    caseSeen.set(key, rawPath);
    normalized.set(rawPath, content);
  }
  return { errors, normalized };
}

/** 计算规范化文件布局的稳定 sha256 摘要（路径排序，顺序无关）。 */
export function computeLiriPackDigest(
  files: Record<string, LiriPackFileContent>
): string {
  const { normalized } = normalizeFiles(files);
  const hash = createHash('sha256');
  for (const path of [...normalized.keys()].sort()) {
    const content = normalized.get(path)!;
    const bytes =
      typeof content === 'string'
        ? Buffer.from(content, 'utf8')
        : Buffer.from(content);
    hash.update(path, 'utf8');
    hash.update('\0');
    hash.update(bytes);
    hash.update('\0');
  }
  return `sha256:${hash.digest('hex')}`;
}

/**
 * 校验解包后的 `.liri-pack` 文件映射：
 * - 路径安全（拒绝绝对路径/反斜杠/`..`/大小写冲突）；
 * - 必有 workbench.manifest.json 且通过 SDK fail-closed 校验；
 * - iframe/webview 的 `/ui/...` entry 必须存在于包内；
 * - 生产 requireSignature 时要求 integrity.signature + publisher。
 */
export function validateLiriPackLayout(
  files: Record<string, LiriPackFileContent>,
  options: { requireSignature?: boolean } = {}
): LiriPackValidationResult {
  const { errors, normalized } = normalizeFiles(files);
  const rawManifest = normalized.get(PACK_MANIFEST_FILE);
  if (typeof rawManifest !== 'string') {
    errors.push(`missing ${PACK_MANIFEST_FILE}`);
    return { ok: false, errors };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawManifest);
  } catch (error) {
    errors.push(
      `invalid ${PACK_MANIFEST_FILE}: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    return { ok: false, errors };
  }
  const validated = validateWorkbenchExtensionManifest(parsed);
  if (!validated.ok || !validated.manifest) {
    errors.push(...validated.errors);
    return { ok: false, errors };
  }
  const manifest = validated.manifest;
  if (options.requireSignature) {
    if (!manifest.integrity?.signature || !manifest.integrity?.publisher) {
      errors.push('pack requires integrity.signature and integrity.publisher');
    }
  }
  const ui = manifest.workbench.ui;
  if (
    (ui.mode === 'iframe' || ui.mode === 'webview') &&
    typeof ui.entry === 'string' &&
    ui.entry.startsWith('/')
  ) {
    const entryPath = ui.entry.slice(1);
    if (!normalized.has(entryPath)) {
      errors.push(`ui entry file missing in pack: ${entryPath}`);
    }
  }
  return {
    ok: errors.length === 0,
    errors,
    manifest,
    digest: computeLiriPackDigest(files),
  };
}

export type LiriPackSource =
  | { kind: 'github'; owner: string; repo: string; ref?: string }
  | { kind: 'local'; path: string };

/**
 * 解析扩展包来源：
 * - `github:owner/repo` / `github:owner/repo#ref`
 * - `file:<path>` / 本地目录路径
 * 其他 scheme 一律拒绝（不默认信任外部 URL）。
 */
export function parsePackSource(source: string): LiriPackSource {
  const raw = source.trim();
  if (!raw) throw new Error('empty pack source');
  if (raw.startsWith('github:')) {
    const rest = raw.slice('github:'.length);
    const [repoPart, ref, ...extra] = rest.split('#');
    if (extra.length > 0) throw new Error('invalid github pack source');
    const match = repoPart.match(
      /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]+)$/u
    );
    if (!match) throw new Error('invalid github pack source');
    if (match[2] === '.' || match[2] === '..' || match[2].includes('..')) {
      throw new Error('invalid github pack source');
    }
    return {
      kind: 'github',
      owner: match[1]!,
      repo: match[2]!,
      ref: ref && ref.trim() ? ref.trim() : undefined,
    };
  }
  if (raw.startsWith('file:')) {
    const path = raw.slice('file:'.length).trim();
    if (!path || path.includes('\0'))
      throw new Error('invalid local pack source');
    return { kind: 'local', path };
  }
  if (
    raw.startsWith('/') ||
    raw.startsWith('./') ||
    raw.startsWith('../') ||
    /^[A-Za-z]:[\\/]/u.test(raw)
  ) {
    return { kind: 'local', path: raw };
  }
  throw new Error('unsupported pack source');
}

export interface LiriPackMcpServer {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface LiriPackDescriptor {
  id: string;
  name: string;
  version: string;
  prompt?: string;
  skills?: string[];
  mcpServers?: LiriPackMcpServer[];
  capabilities?: string[];
  permissions?: string[];
}

interface YamlLine {
  indent: number;
  content: string;
}

function tokenizeYaml(text: string): YamlLine[] {
  const lines: YamlLine[] = [];
  for (const raw of text.split(/\r?\n/u)) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    lines.push({ indent, content: trimmed });
  }
  return lines;
}

function parseScalar(raw: string): unknown {
  const value = raw.trim();
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null' || value === '~') return null;
  if (/^-?\d+(?:\.\d+)?$/u.test(value)) return Number(value);
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(',').map((item) => parseScalar(item));
  }
  return value;
}

function parseBlock(
  lines: YamlLine[],
  start: number,
  indent: number
): { value: unknown; next: number } {
  if (lines[start]?.content.startsWith('- ')) {
    const items: unknown[] = [];
    let i = start;
    while (
      i < lines.length &&
      lines[i]!.indent === indent &&
      lines[i]!.content.startsWith('- ')
    ) {
      const rest = lines[i]!.content.slice(2).trim();
      if (!rest) {
        i += 1;
        continue;
      }
      const colon = rest.indexOf(':');
      const isMappingItem =
        colon > 0 &&
        (colon === rest.length - 1 || /\s/u.test(rest[colon + 1] ?? '')) &&
        !rest.startsWith('"') &&
        !rest.startsWith("'");
      if (isMappingItem) {
        const map: Record<string, unknown> = {};
        map[rest.slice(0, colon).trim()] = parseScalar(rest.slice(colon + 1));
        i += 1;
        while (i < lines.length && lines[i]!.indent > indent) {
          const childIndent = lines[i]!.indent;
          if (lines[i]!.content.startsWith('- ')) {
            const nested = parseBlock(lines, i, childIndent);
            const lastKey = Object.keys(map).pop();
            if (lastKey) map[lastKey] = nested.value;
            i = nested.next;
            continue;
          }
          const childColon = lines[i]!.content.indexOf(':');
          if (childColon <= 0) break;
          const key = lines[i]!.content.slice(0, childColon).trim();
          const childRest = lines[i]!.content.slice(childColon + 1).trim();
          if (childRest) {
            map[key] = parseScalar(childRest);
            i += 1;
          } else {
            const nested = parseBlock(
              lines,
              i + 1,
              lines[i + 1]?.indent ?? childIndent + 2
            );
            map[key] = nested.value;
            i = nested.next;
          }
        }
        items.push(map);
      } else {
        items.push(parseScalar(rest));
        i += 1;
      }
    }
    return { value: items, next: i };
  }

  const map: Record<string, unknown> = {};
  let i = start;
  while (i < lines.length && lines[i]!.indent === indent) {
    const line = lines[i]!;
    if (line.content.startsWith('- ')) break;
    const colon = line.content.indexOf(':');
    if (colon <= 0) {
      i += 1;
      continue;
    }
    const key = line.content.slice(0, colon).trim();
    const rest = line.content.slice(colon + 1).trim();
    if (rest === '|' || rest === '>') {
      const collected: string[] = [];
      const baseIndent = lines[i + 1]?.indent ?? indent + 2;
      i += 1;
      while (i < lines.length && lines[i]!.indent >= baseIndent) {
        collected.push(lines[i]!.content);
        i += 1;
      }
      map[key] = collected.join('\n');
      continue;
    }
    if (rest) {
      map[key] = parseScalar(rest);
      i += 1;
      continue;
    }
    const nextLine = lines[i + 1];
    if (!nextLine || nextLine.indent <= indent) {
      map[key] = null;
      i += 1;
      continue;
    }
    const nested = parseBlock(lines, i + 1, nextLine.indent);
    map[key] = nested.value;
    i = nested.next;
  }
  return { value: map, next: i };
}

/** 解析零代码 `liri-pack.yaml` 的最小子集（标量/列表/映射/`|` 块）。 */
export function parseLiriPackYaml(text: string): LiriPackDescriptor {
  const lines = tokenizeYaml(text);
  const parsed = parseBlock(lines, 0, lines[0]?.indent ?? 0).value;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('liri-pack.yaml must be a mapping');
  }
  const raw = parsed as Record<string, unknown>;
  for (const field of ['id', 'name', 'version'] as const) {
    if (typeof raw[field] !== 'string' || !(raw[field] as string).trim()) {
      throw new Error(`liri-pack.yaml requires ${field}`);
    }
  }
  const capabilities = raw.capabilities;
  if (capabilities !== undefined) {
    if (
      !Array.isArray(capabilities) ||
      capabilities.some((item) => typeof item !== 'string')
    ) {
      throw new Error('liri-pack.yaml capabilities must be a string list');
    }
    for (const capability of capabilities) {
      if (!WORKBENCH_EXTENSION_CAPABILITY_SET.includes(capability as string)) {
        throw new Error(
          `unknown capability in liri-pack.yaml: ${String(capability)}`
        );
      }
    }
  }
  const permissions = raw.permissions;
  if (permissions !== undefined) {
    if (
      !Array.isArray(permissions) ||
      permissions.some((item) => typeof item !== 'string')
    ) {
      throw new Error('liri-pack.yaml permissions must be a string list');
    }
    for (const permission of permissions) {
      if (!isValidExtensionPermission(permission as string)) {
        throw new Error(
          `malformed permission in liri-pack.yaml: ${String(permission)}`
        );
      }
    }
  }
  const mcpServers = raw.mcpServers;
  if (mcpServers !== undefined) {
    if (!Array.isArray(mcpServers)) {
      throw new Error('liri-pack.yaml mcpServers must be a list');
    }
    for (const server of mcpServers) {
      if (
        !server ||
        typeof server !== 'object' ||
        typeof (server as { name?: unknown }).name !== 'string' ||
        typeof (server as { command?: unknown }).command !== 'string'
      ) {
        throw new Error(
          'liri-pack.yaml mcpServers entries require name and command'
        );
      }
    }
  }
  const skills = raw.skills;
  if (
    skills !== undefined &&
    (!Array.isArray(skills) || skills.some((item) => typeof item !== 'string'))
  ) {
    throw new Error('liri-pack.yaml skills must be a string list');
  }
  return {
    id: raw.id as string,
    name: raw.name as string,
    version: raw.version as string,
    ...(typeof raw.prompt === 'string' ? { prompt: raw.prompt } : {}),
    ...(skills ? { skills: skills as string[] } : {}),
    ...(mcpServers ? { mcpServers: mcpServers as LiriPackMcpServer[] } : {}),
    ...(capabilities ? { capabilities: capabilities as string[] } : {}),
    ...(permissions ? { permissions: permissions as string[] } : {}),
  };
}
