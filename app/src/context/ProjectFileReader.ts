/**
 * 项目文件读取器
 * 读取 Liri.md（项目规则文件）和 MEMORY.md（记忆文件）
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  resolveContainedRealPath,
  resolvePyappHome,
  resolveMemoryDir,
} from '@openliri/infra/environment';
import { configManager } from '@openliri/infra/config';

export interface ProjectFiles {
  pyAppMd: string | null;
  memoryMd: string | null;
  readme: string | null;
}

const PROJECT_FILE_MAX_CHARS = 10_000;

function safeReadFile(filePath: string, rootDir: string): string | null {
  try {
    // #2546：先做真实路径包含校验 —— 工作区内指向根外的符号链接/junction
    // 会把外部文件内容读进提示词；越界一律跳过。
    const real = resolveContainedRealPath(rootDir, filePath);
    if (!real) return null;
    const stat = fs.statSync(real);
    if (stat.isDirectory()) return null;
    if (stat.size > 1024 * 1024) return null;
    const content = fs.readFileSync(real, 'utf-8');
    if (content.length > PROJECT_FILE_MAX_CHARS) {
      return content.substring(0, PROJECT_FILE_MAX_CHARS) + '\n...(truncated)';
    }
    return content;
  } catch {
    // @ignore-catch: file read failure
    return null;
  }
}

const Liri_MD_PATHS = [
  'Liri.md',
  path.join('docs', 'Liri.md'),
  '.github/Liri.md',
];

const MEMORY_MD_PATHS = ['MEMORY.md', path.join('docs', 'MEMORY.md')];

export function readProjectFiles(cwd: string): ProjectFiles {
  let pyAppMd: string | null = null;
  for (const relPath of Liri_MD_PATHS) {
    const fullPath = path.join(cwd, relPath);
    const content = safeReadFile(fullPath, cwd);
    if (content) {
      pyAppMd = content;
      break;
    }
  }

  let memoryMd: string | null = null;
  for (const relPath of MEMORY_MD_PATHS) {
    const fullPath = path.join(cwd, relPath);
    const content = safeReadFile(fullPath, cwd);
    if (content) {
      memoryMd = content;
      break;
    }
  }

  const readme = safeReadFile(path.join(cwd, 'README.md'), cwd);

  return { pyAppMd, memoryMd, readme };
}

export function readUserPyAppMd(): string | null {
  const home =
    configManager.env('HOME') || configManager.env('USERPROFILE') || '';
  if (!home) return null;
  return (
    // 用户级规则文件同样按其自身根做包含校验（#2546：拒绝指向根外的链接）
    safeReadFile(
      path.join(resolvePyappHome(), 'Liri.md'),
      resolvePyappHome()
    ) || safeReadFile(path.join(home, 'Liri.md'), home)
  );
}
