/**
 * Gitignore 规则解析
 *
 * 解析 .gitignore 文件规则，支持模式匹配和目录遍历检测
 * 参考 git 官方文档的 gitignore pattern 规范
 */

import { readFile, writeFile, mkdir } from 'fs/promises';
import { basename, dirname, join, relative, normalize, resolve } from 'path';
import { existsSync } from 'fs';
import { resolveGitDir } from './GitFilesystem';
import { readUtilEnv } from '../envAccess';

import { handleError } from '@openliri/kernel/errorHandler';
import { getLogger } from '@openliri/kernel/loggerFacade';
const logger = getLogger('utils:git:GitignoreParser');

export interface IgnoreRule {
  pattern: string;
  negation: boolean;
  isDirectory: boolean;
  anchored: boolean;
  source: string;
  /** 规则来源目录（issue #2575：匹配时相对该目录计算路径） */
  baseDir?: string;
}

const GLOBAL_GITIGNORE_BASE =
  process.platform === 'win32'
    ? (() => {
        const userProfile = readUtilEnv('USERPROFILE');
        if (userProfile && userProfile !== 'C:\\Users\\Default') {
          return join(userProfile, '.config', 'git', 'ignore');
        }
        // 回退：使用项目目录而非 C:\Users\Default（不可写的系统保护目录）
        const { resolveProjectRoot } = require('@openliri/kernel');
        return join(resolveProjectRoot(), '.config', 'git', 'ignore');
      })()
    : join(readUtilEnv('HOME') || '/root', '.config', 'git', 'ignore');

function getGlobalGitignorePath(): string {
  return GLOBAL_GITIGNORE_BASE;
}

export function normalizePattern(pattern: string): string {
  let p = pattern.trim();
  if (p.length === 0) return p;

  const negation = p.startsWith('!');
  if (negation) p = p.slice(1).trim();

  const isDirectory = p.endsWith('/');
  if (isDirectory) p = p.slice(0, -1);

  return (negation ? '!' : '') + p;
}

/** issue #2592：仅去掉未转义的尾随空格（`\ ` 保留为字面空格） */
function stripUnescapedTrailingSpaces(line: string): string {
  let end = line.length;
  while (end > 0 && line[end - 1] === ' ') {
    let backslashes = 0;
    for (let i = end - 2; i >= 0 && line[i] === '\\'; i--) backslashes++;
    if (backslashes % 2 === 1) break;
    end--;
  }
  return line.slice(0, end);
}

export async function parseGitignoreFile(
  filePath: string,
  baseDir?: string | null
): Promise<{ rules: IgnoreRule[]; source: string }> {
  const rules: IgnoreRule[] = [];
  const resolvedBaseDir =
    baseDir === null ? undefined : (baseDir ?? dirname(filePath));
  try {
    const content = await readFile(filePath, 'utf-8');
    for (const rawLine of content.split('\n')) {
      const line = stripUnescapedTrailingSpaces(rawLine.replace(/\r$/, ''));
      if (line.length === 0 || line.startsWith('#')) continue;

      const negation = line.startsWith('!');
      const pattern = negation ? line.slice(1) : line;
      if (pattern.length === 0) continue;

      const isDirectory = pattern.endsWith('/');
      const cleanPattern = isDirectory ? pattern.slice(0, -1) : pattern;
      const anchored = cleanPattern.includes('/');

      rules.push({
        pattern: normalizePattern(line),
        negation,
        isDirectory,
        anchored,
        source: filePath,
        ...(resolvedBaseDir ? { baseDir: resolvedBaseDir } : {}),
      });
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    // issue #2575：ignore 文件不存在属于正常情况，不产生错误日志噪音
    if (code !== 'ENOENT') {
      handleError(err, {
        module: 'utils:git:GitignoreParser',
        action: 'fileNotExist',
      });
    }
  }

  return { rules, source: filePath };
}

export function patternToRegex(pattern: string): RegExp {
  const escapeLiteral = (ch: string): string =>
    /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
  let regexStr = '';

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    switch (ch) {
      case '\\': {
        // issue #2592：反斜杠转义下一字符为字面量
        if (i + 1 < pattern.length) {
          i++;
          regexStr += escapeLiteral(pattern[i]!);
        } else {
          regexStr += '\\\\';
        }
        break;
      }
      case '[': {
        // issue #2592：字符类（含 [!abc] 取反与范围）
        let close = -1;
        for (let j = i + 1; j < pattern.length; j++) {
          if (pattern[j] === '\\') {
            j++;
            continue;
          }
          if (pattern[j] === ']') {
            close = j;
            break;
          }
        }
        if (close > i + 1) {
          let content = pattern.slice(i + 1, close);
          let negated = false;
          if (content.startsWith('!') || content.startsWith('^')) {
            negated = true;
            content = content.slice(1);
          }
          content = content.replace(/\\/g, '\\\\').replace(/^\]/, '\\]');
          regexStr += `[${negated ? '^' : ''}${content}]`;
          i = close;
        } else {
          regexStr += '\\[';
        }
        break;
      }
      case '*':
        if (pattern[i + 1] === '*') {
          i++;
          if (pattern[i + 1] === '/') {
            i++;
            regexStr += '(.*/)?';
          } else {
            regexStr += '.*';
          }
        } else {
          regexStr += '[^/]*';
        }
        break;
      case '?':
        regexStr += '[^/]';
        break;
      case '.':
      case '+':
      case '^':
      case '$':
      case '(':
      case ')':
      case '{':
      case '}':
      case '|':
      case ']':
        regexStr += '\\' + ch;
        break;
      default:
        regexStr += ch;
    }
  }

  return new RegExp(`^${regexStr}$`);
}

function matchesIgnoreRule(
  rule: IgnoreRule,
  filePath: string,
  fallbackBaseDir: string
): boolean {
  const baseDir = rule.baseDir ?? fallbackBaseDir;
  const relPath = relative(baseDir, normalize(filePath)).replace(/\\/g, '/');
  const { pattern, negation, anchored } = rule;
  const cleanPattern = negation ? pattern.slice(1) : pattern;

  // issue #1957：非锚定模式同样需要通配符转换（*.log 等），并匹配任意父目录
  const regex = anchored
    ? patternToRegex(cleanPattern)
    : new RegExp(`(^|/)${patternToRegex(cleanPattern).source.slice(1, -1)}$`);
  if (regex.test(relPath)) return true;
  if (!anchored) {
    const parts = relPath.split('/');
    for (let i = 1; i < parts.length; i++) {
      if (regex.test(parts.slice(0, i).join('/'))) return true;
    }
  }
  return false;
}

/** 寻找包含 .git（目录或 gitfile）的工作树根目录 */
function findWorktreeRoot(start: string): string | null {
  let current = normalize(resolve(start));
  for (;;) {
    if (existsSync(join(current, '.git'))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function isPathIgnored(
  filePath: string,
  rules: IgnoreRule[],
  cwd: string
): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (matchesIgnoreRule(rule, filePath, cwd)) {
      ignored = !rule.negation;
    }
  }
  return ignored;
}

export async function loadAllGitignoreRules(
  cwd: string
): Promise<IgnoreRule[]> {
  const allRules: IgnoreRule[] = [];

  // Load global gitignore（全局规则保持按调用方 cwd 相对匹配）
  const globalPath = getGlobalGitignorePath();
  const { rules: globalRules } = await parseGitignoreFile(globalPath, null);
  allRules.push(...globalRules);

  // issue #1957：解析工作树根（兼容 worktree/submodule 的 .git gitfile）
  const gitDir = await resolveGitDir(cwd);
  if (!gitDir) return allRules;

  const worktreeRoot = findWorktreeRoot(cwd) ?? dirname(gitDir);
  // linked worktree 的 gitDir 指向 common/.git/worktrees/<name>，info/exclude 在 common 下
  const commonGitDir =
    basename(dirname(gitDir)) === 'worktrees'
      ? dirname(dirname(gitDir))
      : gitDir;
  const excludePath = join(commonGitDir, 'info', 'exclude');
  const { rules: excludeRules } = await parseGitignoreFile(
    excludePath,
    worktreeRoot
  );
  allRules.push(...excludeRules);

  // 按优先级从低到高收集 .gitignore：根 → 更深目录（越具体越后匹配覆盖）
  const dirs: string[] = [];
  let current = normalize(resolve(cwd));
  for (;;) {
    dirs.push(current);
    if (current === worktreeRoot) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const dir of dirs.reverse()) {
    const ignoreFile = join(dir, '.gitignore');
    const { rules } = await parseGitignoreFile(ignoreFile, dir);
    allRules.push(...rules);
  }

  return allRules;
}

export async function isFileGitignored(
  filePath: string,
  cwd: string
): Promise<boolean> {
  const rules = await loadAllGitignoreRules(cwd);
  return isPathIgnored(filePath, rules, cwd);
}

let globalGitignoreWriteQueue: Promise<boolean> = Promise.resolve(true);

export async function addToGlobalGitignore(pattern: string): Promise<boolean> {
  const globalPath = getGlobalGitignorePath();
  const gitignoreEntry = pattern.includes('/') ? pattern : `**/${pattern}`;

  // issue #2592：串行化读改写，避免并发写丢失条目
  const task = globalGitignoreWriteQueue.then(async (): Promise<boolean> => {
    try {
      await mkdir(dirname(globalPath), { recursive: true });
    } catch (err) {
      // directory already exists or cannot create
      handleError(err, {
        module: 'utils:git:GitignoreParser',
        action: 'dirCreateFailed',
      });
    }

    try {
      if (existsSync(globalPath)) {
        const content = await readFile(globalPath, 'utf-8');
        // issue #2592：按完整行去重，避免子串误判
        const exists = content
          .split(/\r?\n/)
          .some((line) => line.trim() === gitignoreEntry);
        if (exists) return true;
        const newContent = content.endsWith('\n')
          ? `${content}${gitignoreEntry}\n`
          : `${content}\n${gitignoreEntry}\n`;
        await writeFile(globalPath, newContent, 'utf-8');
      } else {
        await writeFile(globalPath, `${gitignoreEntry}\n`, 'utf-8');
      }
      return true;
    } catch {
      return false;
    }
  });
  globalGitignoreWriteQueue = task.then(
    () => true,
    () => false
  );
  return task;
}

export async function checkGitignoreStatus(
  filePath: string,
  cwd: string
): Promise<{
  isIgnored: boolean;
  matchingRules: string[];
  globalIgnoreExists: boolean;
}> {
  const rules = await loadAllGitignoreRules(cwd);

  const matchingRules: string[] = [];
  let isIgnored = false;

  for (const rule of rules) {
    if (matchesIgnoreRule(rule, filePath, cwd)) {
      if (rule.negation) {
        isIgnored = false;
      } else {
        isIgnored = true;
        matchingRules.push(rule.source);
      }
    }
  }

  return {
    isIgnored,
    matchingRules: [...new Set(matchingRules)],
    globalIgnoreExists: existsSync(getGlobalGitignorePath()),
  };
}
