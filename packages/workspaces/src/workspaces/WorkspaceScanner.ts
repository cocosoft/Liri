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
 * 工作空间文件扫描器
 * 扫描 AGENTS.md / TOOLS.md / AGENTS 目录文件
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  resolveContainedRealPath,
  workspacePathKey,
} from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getPromptInjectionDetector } from '@openliri/infra/security';
import type { WorkspaceFile, WorkspaceFiles } from './types';

export type { WorkspaceFile, WorkspaceFiles };

const logger = getLogger('workspaces:scanner');

const WORKSPACE_FILE_MAX_CHARS = 12_000;
const MAX_TOTAL_CHARS = 60_000;

const AGENTS_FILE_NAMES = ['AGENTS.md', 'agents.md', 'Agents.md'];
const TOOLS_FILE_NAMES = ['TOOLS.md', 'tools.md', 'Tools.md'];
const AGENTS_DIR_NAMES = ['AGENTS', 'agents', 'Agents'];

const fileCache = new Map<string, { content: string; mtimeMs: number }>();

function readCached(filePath: string): WorkspaceFile | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const stat = fs.statSync(filePath);
    if (stat.isDirectory()) return null;

    const cached = fileCache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs) {
      return {
        name: path.basename(filePath),
        content: cached.content,
        filePath,
        mtimeMs: cached.mtimeMs,
        truncated: false,
      };
    }

    const content = fs.readFileSync(filePath, 'utf-8');
    const { content: safeContent, truncated } = headTailTruncate(
      content,
      WORKSPACE_FILE_MAX_CHARS
    );

    fileCache.set(filePath, { content: safeContent, mtimeMs: stat.mtimeMs });

    return {
      name: path.basename(filePath),
      content: safeContent,
      filePath,
      mtimeMs: stat.mtimeMs,
      truncated,
    };
  } catch (_err) {
    void handleError(new Error('readCached'), {
      module: 'workspaces:scanner',
      action: 'readCached',
    });
    return null;
  }
}

function findFirstFile(
  dir: string,
  names: string[],
  rootDir: string
): string | null {
  for (const name of names) {
    // #2546：真实路径包含校验（拒绝符号链接/junction 指向工作区外）
    const fp = resolveContainedRealPath(rootDir, path.join(dir, name));
    if (fp && fs.statSync(fp).isFile()) {
      return fp;
    }
  }
  return null;
}

function findFirstDir(
  dir: string,
  names: string[],
  rootDir: string
): string | null {
  for (const name of names) {
    const dp = resolveContainedRealPath(rootDir, path.join(dir, name));
    if (dp && fs.statSync(dp).isDirectory()) {
      return dp;
    }
  }
  return null;
}

function readAgentsDir(dir: string, rootDir: string): WorkspaceFile[] {
  const files: WorkspaceFile[] = [];
  try {
    const entries = fs.readdirSync(dir);
    for (const entry of entries) {
      if (!entry.endsWith('.md')) continue;
      // #2546：目录内每个文件同样做真实路径包含校验
      const fp = resolveContainedRealPath(rootDir, path.join(dir, entry));
      if (!fp) continue;
      const file = readCached(fp);
      if (file) files.push(file);
    }
  } catch (_err) {
    void handleError(new Error('readAgentsDir'), {
      module: 'workspaces:scanner',
      action: 'readAgentsDir',
    });
    // directory not accessible
  }
  return files;
}

function applyTotalBudget(files: WorkspaceFile[]): WorkspaceFile[] {
  let total = 0;
  const result: WorkspaceFile[] = [];
  for (const f of files) {
    if (total + f.content.length > MAX_TOTAL_CHARS) {
      const remaining = MAX_TOTAL_CHARS - total;
      if (remaining > 0) {
        result.push({
          ...f,
          content: f.content.substring(0, remaining) + '\n...(truncated total)',
          truncated: true,
        });
      }
      break;
    }
    result.push(f);
    total += f.content.length;
  }
  return result;
}

export function scanWorkspaceFiles(cwd: string): WorkspaceFiles {
  const agentsMdPath = findFirstFile(cwd, AGENTS_FILE_NAMES, cwd);
  const toolsMdPath = findFirstFile(cwd, TOOLS_FILE_NAMES, cwd);
  const agentsDirPath = findFirstDir(cwd, AGENTS_DIR_NAMES, cwd);

  const agentsMd = agentsMdPath ? readCached(agentsMdPath) : null;
  const toolsMd = toolsMdPath ? readCached(toolsMdPath) : null;
  const agentsDirFiles = agentsDirPath
    ? applyTotalBudget(readAgentsDir(agentsDirPath, cwd))
    : [];

  return { agentsMd, toolsMd, agentsDirFiles };
}

/**
 * 剥离 Markdown 文件的 YAML frontmatter
 */
export function stripFrontmatter(content: string): string {
  return content.replace(/^---\n[\s\S]*?\n---\n/, '');
}

/**
 * head(70%) + tail(30%) 截断策略
 */
export function headTailTruncate(
  content: string,
  maxChars: number
): { content: string; truncated: boolean } {
  if (content.length <= maxChars) return { content, truncated: false };

  const headChars = Math.floor(maxChars * 0.7);
  const tailChars = maxChars - headChars;
  const removed = content.length - maxChars;
  const marker = `\n... (truncated, ${removed} chars removed) ...\n`;

  return {
    content:
      content.substring(0, headChars) +
      marker +
      content.substring(content.length - tailChars),
    truncated: true,
  };
}

/**
 * 扫描上下文文件内容中的注入威胁
 * 检测到威胁时替换为 [BLOCKED: ...] 标记
 */
export function scanContextContent(content: string, source: string): string {
  const detector = getPromptInjectionDetector();
  const matches = detector.scan(content);

  if (matches.length === 0) return content;

  const blocked = matches.filter((m) => m.severity !== 'low');
  if (blocked.length === 0) return content;

  logger.warn(`扫描到 ${blocked.length} 个注入威胁，已从 ${source} 中屏蔽`, {
    patterns: blocked.map((m) => m.pattern),
  });

  let result = content;
  const sorted = [...blocked].sort((a, b) => b.index - a.index);
  for (const m of sorted) {
    const before = result.slice(0, m.index);
    const after = result.slice(m.index + m.match.length);
    result = `${before}[BLOCKED: ${m.pattern}]${after}`;
  }

  return result;
}

/** 解析 cwd → 工作区根之间的目录链（根在前、cwd 在后；根外/未给根 ⇒ 仅 cwd） */
function resolveInstructionDirs(cwd: string, workspaceRoot?: string): string[] {
  if (!workspaceRoot) return [cwd];
  const root = path.resolve(workspaceRoot);
  const rootKey = workspacePathKey(root);
  let current = path.resolve(cwd);
  const rel = path.relative(root, current);
  // issue #2514：按路径段判界，允许 root/..cache 等合法目录
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return [cwd];
  }
  const dirs: string[] = [];
  while (true) {
    dirs.unshift(current);
    // P0（issue #2597）：Windows 上 `path.relative` 大小写不敏感，而字符串相等敏感 ——
    // 大小写变体的工作区根会越过根继续向上，读到工作区外的祖先 AGENTS.md / TOOLS.md。
    // 统一用 `workspacePathKey`（canonical + Windows 小写）判「已到根」。
    if (workspacePathKey(current) === rootKey) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return dirs;
}

export function readAgentsMd(
  cwd: string,
  workspaceRoot?: string
): string | null {
  const parts: string[] = [];
  for (const dir of resolveInstructionDirs(cwd, workspaceRoot)) {
    const files = scanWorkspaceFiles(dir);
    if (files.agentsMd) {
      parts.push(stripFrontmatter(files.agentsMd.content));
    }
    for (const f of files.agentsDirFiles) {
      parts.push(`\n---\n\n# ${f.name}\n\n${stripFrontmatter(f.content)}`);
    }
  }
  if (parts.length === 0) return null;
  const merged = parts.join('\n');
  return scanContextContent(merged, 'AGENTS');
}

export function readToolsMd(
  cwd: string,
  workspaceRoot?: string
): string | null {
  const parts: string[] = [];
  for (const dir of resolveInstructionDirs(cwd, workspaceRoot)) {
    const file = scanWorkspaceFiles(dir).toolsMd;
    if (file?.content) parts.push(stripFrontmatter(file.content));
  }
  if (parts.length === 0) return null;
  return scanContextContent(parts.join('\n'), 'TOOLS');
}

export function clearWorkspaceCache(): void {
  fileCache.clear();
  logger.debug('Workspace file cache cleared');
}
