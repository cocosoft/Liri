// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Phase 2.1：工作区只读文件服务（对标 DSH workspace-files 的核心读取面）。
 *
 * 约束：
 * - 只读；所有路径限定在工作区根内（lexical + realpath 双重校验，拒绝越界/末端符号链接）；
 * - 文本按行分页、二进制按字节窗口，均有上限并返回类型化错误码；
 * - 目录列举/搜索有界并返回 truncated；搜索支持嵌套 .gitignore 与 .git/info/exclude（不实现完整 rg 语义）。
 */
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import {
  lstat,
  open,
  readdir,
  readFile,
  realpath,
  stat,
} from 'node:fs/promises';
import { constants as fsConstants, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  loadAllGitignoreRules,
  parseGitignoreFile,
  patternToRegex,
} from '@openliri/infra/utils/git/GitignoreParser';

export type WorkspaceFileErrorCode =
  | 'invalid-request'
  | 'outside-workspace'
  | 'not-found'
  | 'not-file'
  | 'not-directory'
  | 'too-large'
  | 'not-text';

export class WorkspaceFileError extends AppError {
  override code: WorkspaceFileErrorCode;
  constructor(code: WorkspaceFileErrorCode, message: string) {
    const category =
      code === 'outside-workspace'
        ? ErrorCategory.PERMISSION
        : code === 'invalid-request'
          ? ErrorCategory.VALIDATION
          : ErrorCategory.DATA;
    super(message, category, ErrorSeverity.LOW, code);
    this.code = code;
    this.name = 'WorkspaceFileError';
  }
}

export const WORKSPACE_FILES_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const WORKSPACE_FILES_MAX_BYTES = 256 * 1024;
export const WORKSPACE_FILES_MAX_LINES = 2000;
export const WORKSPACE_FILES_MAX_LIST_ENTRIES = 1000;
export const WORKSPACE_FILES_MAX_SEARCH_RESULTS = 200;
export const WORKSPACE_FILES_MAX_SEARCH_FILES = 10000;
export const WORKSPACE_FILES_MAX_VERSION_ENTRIES = 5000;

export interface WorkspacePathVersion {
  version: string;
  truncated: boolean;
}

/**
 * Phase 2.1 changes：计算路径版本指纹（目录递归 mtime/size/相对路径；文件 stat），
 * 供客户端轮询 `changes` 判断是否需要刷新；超过条目上限返回 truncated（不假装完整）。
 */
const SEARCH_IGNORED_DIRS = new Set(['.git', 'node_modules']);

export async function getWorkspacePathVersion(
  rootDir: string,
  targetPath = ''
): Promise<WorkspacePathVersion> {
  const { rootReal, absolutePath } = await resolveTarget(rootDir, targetPath);
  let real: string;
  try {
    real = await realpath(absolutePath);
  } catch {
    // @ignore-catch — 路径不存在转为类型化 not-found
    throw new WorkspaceFileError('not-found', `路径不存在: ${targetPath}`);
  }
  if (!isWithinRoot(rootReal, real)) {
    throw new WorkspaceFileError(
      'outside-workspace',
      `路径真实位置超出工作区: ${targetPath}`
    );
  }
  const st = await stat(real, { bigint: true });
  const hash = createHash('sha1');
  if (!st.isDirectory()) {
    if (!st.isFile()) {
      throw new WorkspaceFileError('not-file', `不是普通文件: ${targetPath}`);
    }
    hash.update(`f:${st.size}:${st.mtimeNs}`);
    return { version: hash.digest('hex'), truncated: false };
  }
  let count = 0;
  let truncated = false;
  const walk = async (dir: string, prefix: string): Promise<void> => {
    if (truncated) return;
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    for (const entry of entries) {
      if (truncated) return;
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      count++;
      if (count > WORKSPACE_FILES_MAX_VERSION_ENTRIES) {
        truncated = true;
        return;
      }
      if (entry.isDirectory()) {
        if (SEARCH_IGNORED_DIRS.has(entry.name)) continue;
        hash.update(`d:${rel}\n`);
        await walk(full, rel);
      } else if (entry.isFile()) {
        const est = await stat(full, { bigint: true });
        hash.update(`f:${rel}:${est.size}:${est.mtimeNs}\n`);
      }
    }
  };
  await walk(real, '');
  return { version: hash.digest('hex'), truncated };
}

export interface WorkspaceFileStat {
  absolutePath: string;
  version: string;
  bytes: number;
}

export interface WorkspaceFileText extends WorkspaceFileStat {
  offset: number;
  text: string;
  lines: number;
  eof: boolean;
}

export interface WorkspaceFileBytes extends WorkspaceFileStat {
  offset: number;
  data: Uint8Array;
  eof: boolean;
}

export interface WorkspaceDirectoryEntry {
  name: string;
  kind: 'file' | 'directory' | 'symlink' | 'other';
}

export interface WorkspaceDirectoryListing {
  path: string;
  entries: WorkspaceDirectoryEntry[];
  truncated: boolean;
}

export interface WorkspaceSearchMatch {
  path: string;
  kind: 'file' | 'directory';
}

export interface WorkspaceFileSearchResult {
  matches: WorkspaceSearchMatch[];
  truncated: boolean;
}

function pathKey(p: string): string {
  const normalized = resolve(p);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isWithinRoot(rootReal: string, candidate: string): boolean {
  const rootKey = pathKey(rootReal);
  const candKey = pathKey(candidate);
  if (candKey === rootKey) return true;
  const prefix = rootKey.endsWith(sep) ? rootKey : `${rootKey}${sep}`;
  return candKey.startsWith(prefix);
}

function fileVersion(st: { mtimeMs: number; size: number }): string {
  return `${Math.floor(st.mtimeMs).toString(36)}-${st.size.toString(36)}`;
}

function validateTextPath(targetPath: string): void {
  if (targetPath.includes('\0')) {
    throw new WorkspaceFileError('invalid-request', '路径包含 NUL');
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(targetPath)) {
    throw new WorkspaceFileError('invalid-request', '不支持 URL 路径');
  }
}

async function resolveRoot(rootDir: string): Promise<string> {
  try {
    const rootReal = await realpath(rootDir);
    const st = await stat(rootReal);
    if (!st.isDirectory()) {
      throw new WorkspaceFileError(
        'not-directory',
        `工作区根不是目录: ${rootDir}`
      );
    }
    return rootReal;
  } catch (error) {
    if (error instanceof WorkspaceFileError) throw error;
    throw new WorkspaceFileError('not-found', `工作区根不可用: ${rootDir}`);
  }
}

async function resolveTarget(
  rootDir: string,
  targetPath: string
): Promise<{ rootReal: string; absolutePath: string }> {
  validateTextPath(targetPath);
  const rootReal = await resolveRoot(rootDir);
  const absolutePath = isAbsolute(targetPath)
    ? resolve(targetPath)
    : resolve(rootReal, targetPath);
  if (!isWithinRoot(rootReal, absolutePath)) {
    throw new WorkspaceFileError(
      'outside-workspace',
      `路径超出工作区范围: ${targetPath}`
    );
  }
  return { rootReal, absolutePath };
}

async function resolveReadableFile(
  rootDir: string,
  targetPath: string
): Promise<{
  rootReal: string;
  absolutePath: string;
  realPath: string;
  bytes: number;
  version: string;
}> {
  const { rootReal, absolutePath } = await resolveTarget(rootDir, targetPath);
  let linkStat;
  try {
    linkStat = await lstat(absolutePath);
  } catch {
    throw new WorkspaceFileError('not-found', `文件不存在: ${targetPath}`);
  }
  if (linkStat.isSymbolicLink()) {
    throw new WorkspaceFileError(
      'outside-workspace',
      `拒绝读取符号链接末端: ${targetPath}`
    );
  }
  if (!linkStat.isFile()) {
    throw new WorkspaceFileError('not-file', `不是普通文件: ${targetPath}`);
  }
  const real = await realpath(absolutePath);
  if (!isWithinRoot(rootReal, real)) {
    throw new WorkspaceFileError(
      'outside-workspace',
      `文件真实路径超出工作区: ${targetPath}`
    );
  }
  const st = await stat(real);
  return {
    rootReal,
    absolutePath: real,
    realPath: real,
    bytes: st.size,
    version: fileVersion(st),
  };
}

export async function statWorkspaceFile(
  rootDir: string,
  targetPath: string
): Promise<WorkspaceFileStat> {
  const file = await resolveReadableFile(rootDir, targetPath);
  return {
    absolutePath: file.absolutePath,
    version: file.version,
    bytes: file.bytes,
  };
}

export async function readWorkspaceFileText(
  rootDir: string,
  targetPath: string,
  options?: { offset?: number; limit?: number }
): Promise<WorkspaceFileText> {
  const offset = options?.offset ?? 1;
  const limit = options?.limit ?? WORKSPACE_FILES_MAX_LINES;
  if (!Number.isInteger(offset) || offset < 1) {
    throw new WorkspaceFileError('invalid-request', 'offset 必须是 >=1 的整数');
  }
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > WORKSPACE_FILES_MAX_LINES
  ) {
    throw new WorkspaceFileError(
      'invalid-request',
      `limit 必须是 1..${WORKSPACE_FILES_MAX_LINES} 的整数`
    );
  }
  const file = await resolveReadableFile(rootDir, targetPath);
  if (file.bytes > WORKSPACE_FILES_MAX_FILE_BYTES) {
    throw new WorkspaceFileError(
      'too-large',
      `文件超过文本读取上限 ${WORKSPACE_FILES_MAX_FILE_BYTES} 字节`
    );
  }
  const buffer = await readFile(file.realPath);
  if (buffer.includes(0)) {
    throw new WorkspaceFileError(
      'not-text',
      `文件含 NUL 字节，按文本拒绝: ${targetPath}`
    );
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    throw new WorkspaceFileError(
      'not-text',
      `文件不是合法 UTF-8 文本: ${targetPath}`
    );
  }
  const lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const start = offset - 1;
  const slice = lines.slice(start, start + limit);
  const eof = start + slice.length >= lines.length;
  return {
    absolutePath: file.absolutePath,
    version: file.version,
    bytes: file.bytes,
    offset,
    text: slice.join('\n'),
    lines: slice.length,
    eof,
  };
}

export async function readWorkspaceFileBytes(
  rootDir: string,
  targetPath: string,
  options?: { offset?: number; length?: number }
): Promise<WorkspaceFileBytes> {
  const offset = options?.offset ?? 0;
  const length = options?.length ?? WORKSPACE_FILES_MAX_BYTES;
  if (!Number.isInteger(offset) || offset < 0) {
    throw new WorkspaceFileError('invalid-request', 'offset 必须是 >=0 的整数');
  }
  if (!Number.isInteger(length) || length < 0) {
    throw new WorkspaceFileError('invalid-request', 'length 必须是 >=0 的整数');
  }
  if (length > WORKSPACE_FILES_MAX_BYTES) {
    throw new WorkspaceFileError(
      'too-large',
      `length 超过字节窗口上限 ${WORKSPACE_FILES_MAX_BYTES}`
    );
  }
  const file = await resolveReadableFile(rootDir, targetPath);
  const toRead = Math.max(0, Math.min(length, file.bytes - offset));
  const buffer = Buffer.alloc(toRead);
  if (toRead > 0) {
    const handle = await open(file.realPath, fsConstants.O_RDONLY);
    try {
      await handle.read(buffer, 0, toRead, offset);
    } finally {
      await handle.close();
    }
  }
  return {
    absolutePath: file.absolutePath,
    version: file.version,
    bytes: file.bytes,
    offset,
    data: new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength),
    eof: offset + toRead >= file.bytes,
  };
}

export async function listWorkspaceDirectory(
  rootDir: string,
  targetPath = ''
): Promise<WorkspaceDirectoryListing> {
  const { rootReal, absolutePath } = await resolveTarget(rootDir, targetPath);
  let real: string;
  try {
    real = await realpath(absolutePath);
  } catch {
    throw new WorkspaceFileError('not-found', `目录不存在: ${targetPath}`);
  }
  if (!isWithinRoot(rootReal, real)) {
    throw new WorkspaceFileError(
      'outside-workspace',
      `目录真实路径超出工作区: ${targetPath}`
    );
  }
  const st = await stat(real);
  if (!st.isDirectory()) {
    throw new WorkspaceFileError('not-directory', `不是目录: ${targetPath}`);
  }
  const dirents = await readdir(real, { withFileTypes: true });
  const entries = dirents
    .map(
      (d): WorkspaceDirectoryEntry => ({
        name: d.name,
        kind: d.isDirectory()
          ? 'directory'
          : d.isFile()
            ? 'file'
            : d.isSymbolicLink()
              ? 'symlink'
              : 'other',
      })
    )
    .sort((a, b) => a.name.localeCompare(b.name));
  const truncated = entries.length > WORKSPACE_FILES_MAX_LIST_ENTRIES;
  return {
    path: relative(rootReal, real).replace(/\\/g, '/') || '',
    entries: truncated
      ? entries.slice(0, WORKSPACE_FILES_MAX_LIST_ENTRIES)
      : entries,
    truncated,
  };
}

interface ScopedIgnoreRule {
  baseDir: string;
  pattern: string;
  negation: boolean;
  isDirectory: boolean;
  anchored: boolean;
}

async function loadScopedIgnoreRules(
  baseDir: string,
  filePath: string
): Promise<ScopedIgnoreRule[]> {
  if (!existsSync(filePath)) return [];
  const { rules } = await parseGitignoreFile(filePath);
  return rules.map((rule) => ({
    baseDir,
    pattern: rule.pattern,
    negation: rule.negation,
    isDirectory: rule.isDirectory,
    anchored: rule.anchored,
  }));
}

function isIgnoredByScopedRules(
  fullPath: string,
  isDir: boolean,
  rules: ScopedIgnoreRule[]
): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.isDirectory && !isDir) continue;
    const rel = relative(rule.baseDir, fullPath).replace(/\\/g, '/');
    // issue #2514：按路径段判界，合法 `..cache` 目录不应被当成越界
    if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
      continue;
    }
    const rawPattern = rule.negation
      ? rule.pattern.replace(/^!/, '')
      : rule.pattern;
    const cleanPattern = rawPattern.replace(/^\//, '');
    const regex = rule.anchored
      ? patternToRegex(cleanPattern)
      : new RegExp(`(^|/)${patternToRegex(cleanPattern).source.slice(1, -1)}$`);
    if (regex.test(rel)) ignored = !rule.negation;
  }
  return ignored;
}

export async function searchWorkspaceFiles(
  rootDir: string,
  request: {
    query: string;
    limit?: number;
    includeHidden?: boolean;
    respectGitignore?: boolean;
  }
): Promise<WorkspaceFileSearchResult> {
  const query = typeof request.query === 'string' ? request.query : '';
  const limit = request.limit ?? WORKSPACE_FILES_MAX_SEARCH_RESULTS;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new WorkspaceFileError('invalid-request', 'limit 必须是 >=1 的整数');
  }
  if (limit > WORKSPACE_FILES_MAX_SEARCH_RESULTS) {
    throw new WorkspaceFileError(
      'invalid-request',
      `limit 不能超过 ${WORKSPACE_FILES_MAX_SEARCH_RESULTS}`
    );
  }
  const rootReal = await resolveRoot(rootDir);
  const lowerQuery = query.toLowerCase();
  const matches: WorkspaceSearchMatch[] = [];
  let scanned = 0;
  let truncated = false;
  const respectGitignore = request.respectGitignore !== false;
  // issue #2047：解析真实 gitdir（worktree/submodule）与祖先 .gitignore；
  // 后续 walk 继续加载各目录 .gitignore（根规则重复但幂等）
  const initialRules: ScopedIgnoreRule[] = respectGitignore
    ? (await loadAllGitignoreRules(rootReal)).map((rule) => ({
        baseDir: rule.baseDir ?? rootReal,
        pattern: rule.pattern,
        negation: rule.negation,
        isDirectory: rule.isDirectory,
        anchored: rule.anchored,
      }))
    : [];

  const walk = async (
    dir: string,
    inheritedRules: ScopedIgnoreRule[]
  ): Promise<void> => {
    if (truncated) return;
    const rules = respectGitignore
      ? [
          ...inheritedRules,
          ...(await loadScopedIgnoreRules(dir, join(dir, '.gitignore'))),
        ]
      : [];
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      // @ignore-catch — 搜索跳过不可读目录（与 rg 容错一致）
      return;
    }
    for (const entry of entries) {
      if (truncated) return;
      const name = entry.name;
      if (!request.includeHidden && name.startsWith('.')) continue;
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, name);
      if (
        rules.length > 0 &&
        isIgnoredByScopedRules(full, entry.isDirectory(), rules)
      ) {
        continue;
      }
      const rel = relative(rootReal, full).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        if (SEARCH_IGNORED_DIRS.has(name)) continue;
        scanned++;
        if (scanned > WORKSPACE_FILES_MAX_SEARCH_FILES) {
          truncated = true;
          return;
        }
        if (lowerQuery === '' || rel.toLowerCase().includes(lowerQuery)) {
          matches.push({ path: rel, kind: 'directory' });
          if (matches.length >= limit) {
            truncated = true;
            return;
          }
        }
        await walk(full, rules);
      } else if (entry.isFile()) {
        scanned++;
        if (scanned > WORKSPACE_FILES_MAX_SEARCH_FILES) {
          truncated = true;
          return;
        }
        if (lowerQuery === '' || rel.toLowerCase().includes(lowerQuery)) {
          matches.push({ path: rel, kind: 'file' });
          if (matches.length >= limit) {
            truncated = true;
            return;
          }
        }
      }
    }
  };
  await walk(rootReal, initialRules);
  return { matches, truncated };
}
