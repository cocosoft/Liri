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

export type DirectoryPickerErrorCode =
  | 'invalid-request'
  | 'not-found'
  | 'not-directory'
  | 'conflict';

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

function buildRoots(): DirectoryPickerEntry[] {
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
  const actualPath =
    targetPath === undefined || targetPath === ''
      ? homedir()
      : validatePathInput(targetPath);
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
  const entries = dirents
    .filter((d) => d.isDirectory())
    .map((d) => ({ name: d.name, path: join(actualPath, d.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const truncated = entries.length > MAX_DIRECTORY_ENTRIES;
  const parentPath = dirname(actualPath);
  return {
    path: actualPath,
    parent: parentPath === actualPath ? null : parentPath,
    entries: truncated ? entries.slice(0, MAX_DIRECTORY_ENTRIES) : entries,
    roots: buildRoots(),
    truncated,
  };
}

export async function createDirectory(
  parentPath: string,
  name: string
): Promise<{ path: string }> {
  const parent = validatePathInput(parentPath);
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
  if (existsSync(target)) {
    throw new DirectoryPickerError('conflict', `目录已存在: ${target}`);
  }
  await mkdir(target);
  return { path: target };
}
