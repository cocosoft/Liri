/**
 * Phase 4.3：应用内目录选择器（后端兜底）。
 *
 * 仅提供：列出指定目录的子目录 + 在指定父目录内新建目录；不删除/移动文件。
 * 供浏览器/远程环境在 Tauri 原生目录对话框不可用时使用。
 */
import { existsSync } from 'node:fs';
import { mkdir, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { isPathWithin } from '@openliri/infra/environment';

export type DirectoryPickerErrorCode =
  | 'invalid-request'
  | 'not-found'
  | 'not-directory'
  | 'conflict'
  | 'forbidden';

export class DirectoryPickerError extends AppError {
  constructor(code: DirectoryPickerErrorCode, message: string) {
    super(message, ErrorCategory.OPERATION, ErrorSeverity.LOW, code);
    this.name = 'DirectoryPickerError';
  }
}

export interface DirectoryPickerEntry {
  name: string;
  path: string;
}

export interface DirectoryPickerListing {
  path: string;
  parent: string | null;
  entries: DirectoryPickerEntry[];
  roots: DirectoryPickerEntry[];
  truncated: boolean;
}

const MAX_DIRECTORY_ENTRIES = 500;

/**
 * 已认证身份的目录选择根；本地身份返回 undefined（保持原有全盘选择行为）。
 * 2026-12-30（issue #2355）：目录选择器不能按宿主机根/盘符枚举。
 */
async function scopedRoot(): Promise<string | undefined> {
  const { getRequestPrincipal, isLocalPrincipal } =
    await import('@openliri/kernel/identity/requestScope');
  const principal = getRequestPrincipal();
  if (isLocalPrincipal(principal)) return undefined;
  const { resolveScopedWorkspaceRoot, canonicalizeWorkspacePath } =
    await import('@openliri/infra/environment');
  return canonicalizeWorkspacePath(resolveScopedWorkspaceRoot(principal));
}

function buildRoots(root?: string): DirectoryPickerEntry[] {
  if (root) return [{ name: '工作区', path: root }];
  const home = homedir();
  const roots: DirectoryPickerEntry[] = [{ name: '~', path: home }];
  if (process.platform === 'win32') {
    for (let code = 65; code <= 90; code++) {
      const drive = `${String.fromCharCode(code)}:\\`;
      if (existsSync(drive)) {
        roots.push({ name: drive, path: drive });
      }
    }
  } else {
    roots.push({ name: '/', path: '/' });
  }
  return roots;
}

function validatePathInput(targetPath: unknown): string {
  if (typeof targetPath !== 'string' || targetPath.trim().length === 0) {
    throw new DirectoryPickerError('invalid-request', '路径不能为空');
  }
  if (targetPath.includes('\0')) {
    throw new DirectoryPickerError('invalid-request', '路径包含 NUL');
  }
  if (!isAbsolute(targetPath)) {
    throw new DirectoryPickerError('invalid-request', '路径必须是绝对路径');
  }
  return resolve(targetPath);
}

export async function listDirectories(
  targetPath?: string
): Promise<DirectoryPickerListing> {
  const root = await scopedRoot();
  if (root) await mkdir(root, { recursive: true });
  const actualPath =
    targetPath === undefined || targetPath === ''
      ? (root ?? homedir())
      : validatePathInput(targetPath);
  if (root && !isPathWithin(root, actualPath)) {
    throw new DirectoryPickerError(
      'forbidden',
      `目录必须位于当前身份的工作区根内: ${root}`
    );
  }
  let st;
  try {
    st = await stat(actualPath);
  } catch {
    // @ignore-catch — 转为类型化 not-found 错误
    throw new DirectoryPickerError('not-found', `目录不存在: ${actualPath}`);
  }
  if (!st.isDirectory()) {
    throw new DirectoryPickerError('not-directory', `不是目录: ${actualPath}`);
  }
  const dirents = await readdir(actualPath, { withFileTypes: true });
  // issue #2291：解析符号链接/junction 目标类型，避免链接目录被过滤
  const entries: DirectoryPickerEntry[] = [];
  for (const d of dirents) {
    let isDirectory = d.isDirectory();
    if (!isDirectory && d.isSymbolicLink()) {
      try {
        const targetStat = await stat(join(actualPath, d.name));
        isDirectory = targetStat.isDirectory();
      } catch {
        // @ignore-catch — 悬空链接不列出
        isDirectory = false;
      }
    }
    if (isDirectory) {
      entries.push({ name: d.name, path: join(actualPath, d.name) });
    }
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const truncated = entries.length > MAX_DIRECTORY_ENTRIES;
  const parentPath = dirname(actualPath);
  const parentAllowed =
    parentPath !== actualPath && (!root || isPathWithin(root, parentPath));
  return {
    path: actualPath,
    parent: parentAllowed ? parentPath : null,
    entries: truncated ? entries.slice(0, MAX_DIRECTORY_ENTRIES) : entries,
    roots: buildRoots(root),
    truncated,
  };
}

export async function createDirectory(
  parentPath: string,
  name: string
): Promise<{ path: string }> {
  const root = await scopedRoot();
  if (root) await mkdir(root, { recursive: true });
  const parent = validatePathInput(parentPath);
  if (root && !isPathWithin(root, parent)) {
    throw new DirectoryPickerError(
      'forbidden',
      `父目录必须位于当前身份的工作区根内: ${root}`
    );
  }
  if (typeof name !== 'string') {
    throw new DirectoryPickerError('invalid-request', '目录名必须是字符串');
  }
  const trimmed = name.trim();
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed === '..' ||
    /[\\/:*?"<>|\0]/.test(trimmed)
  ) {
    throw new DirectoryPickerError('invalid-request', '目录名不合法');
  }
  let st;
  try {
    st = await stat(parent);
  } catch {
    // @ignore-catch — 转为类型化 not-found 错误
    throw new DirectoryPickerError('not-found', `父目录不存在: ${parent}`);
  }
  if (!st.isDirectory()) {
    throw new DirectoryPickerError(
      'not-directory',
      `父路径不是目录: ${parent}`
    );
  }
  const target = join(parent, trimmed);
  if (root && !isPathWithin(root, target)) {
    throw new DirectoryPickerError(
      'forbidden',
      `新目录必须位于当前身份的工作区根内: ${root}`
    );
  }
  if (existsSync(target)) {
    throw new DirectoryPickerError('conflict', `目录已存在: ${target}`);
  }
  await mkdir(target);
  return { path: target };
}
