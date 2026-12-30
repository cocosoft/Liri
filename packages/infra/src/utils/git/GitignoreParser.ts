/**
 * Gitignore 规则解析
 *
 * 解析 .gitignore 文件规则，支持模式匹配和目录遍历检测
 * 参考 git 官方文档的 gitignore pattern 规范
 */

import { readFile, writeFile, mkdir } from 'fs/promises';
import { dirname, join, relative, normalize } from 'path';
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
      const line = rawLine.trim();
      if (line.length === 0 || line.startsWith('#')) continue;

      const negation = line.startsWith('!');
      const pattern = negation ? line.slice(1).trim() : line;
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
  let regexStr = '';

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    switch (ch) {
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
      case '[':
      case ']':
      case '\\':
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

  const regex = anchored
    ? patternToRegex(cleanPattern)
    : new RegExp(
        `(^|/)${cleanPattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`
      );
  return regex.test(relPath);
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

  // Walk up from cwd to git root collecting .gitignore files
  const gitDir = await resolveGitDir(cwd);
  if (!gitDir) return allRules;

  // Load .git/info/exclude（规则相对仓库根）
  const gitRoot = dirname(gitDir);
  const excludePath = join(gitDir, 'info', 'exclude');
  const { rules: excludeRules } = await parseGitignoreFile(
    excludePath,
    gitRoot
  );
  allRules.push(...excludeRules);

  // Walk directory tree collecting .gitignore
  let current = normalize(cwd);
  while (current.startsWith(gitRoot) && current !== gitRoot) {
    const ignoreFile = join(current, '.gitignore');
    const { rules } = await parseGitignoreFile(ignoreFile, current);
    allRules.push(...rules);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  // Root .gitignore
  const rootIgnore = join(gitRoot, '.gitignore');
  const { rules: rootRules } = await parseGitignoreFile(rootIgnore, gitRoot);
  allRules.push(...rootRules);

  return allRules;
}

export async function isFileGitignored(
  filePath: string,
  cwd: string
): Promise<boolean> {
  const rules = await loadAllGitignoreRules(cwd);
  return isPathIgnored(filePath, rules, cwd);
}

export async function addToGlobalGitignore(pattern: string): Promise<boolean> {
  const globalPath = getGlobalGitignorePath();
  const gitignoreEntry = pattern.includes('/') ? pattern : `**/${pattern}`;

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
      if (content.includes(gitignoreEntry)) return true;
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
