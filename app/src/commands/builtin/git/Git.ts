/**
 * Git命令
 * 提供Git操作封装
 * * 核心功能：
 * 1. 常用的git操作（status, log, branch, diff等）
 * 2. 工作树（worktree）支持
 * 3. 子模块支持
 * 4. 安全性验证（execFile 数组参数，不经 shell）
 * 5. 缓存和性能优化
 */
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join, resolve, dirname } from 'node:path';
import type { CommandContext } from '@modules/commands';
import { isSafeRefName } from '@openliri/infra/utils/git/GitFilesystem';

const execFileAsync = promisify(execFile);

interface GitResult {
  type: 'text' | 'error';
  value: string;
}

interface GitExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

interface GitStatus {
  branch: string;
  isDetached: boolean;
  staged: string[];
  modified: string[];
  untracked: string[];
  ahead: number;
  behind: number;
  sha?: string;
}

interface ParsedGitArgs {
  subcommand: string;
  options: Record<string, string>;
  positionals: string[];
}

/** issue #1933：支持的无值 long 选项（不吞后续位置参数） */
const BOOLEAN_LONG_OPTIONS = new Set([
  'a',
  'add',
  'all',
  'apply',
  'cached',
  'd',
  'delete',
  'drop',
  'graph',
  'init',
  'prune',
  'r',
  'remotes',
  'remove',
  'rename',
  's',
  'short',
  'staged',
  'stat',
  'sync',
  'tag',
  'update',
  'v',
  'verbose',
  'pop',
  'force',
  'f',
  'help',
  'h',
  'list',
  'detached',
  'merged',
  'no-merged',
  'contains',
  'points-at',
  'left-right',
  'color',
  'no-color',
  'quiet',
  'q',
  'recursive',
  'recurse-submodules',
  'untracked',
  'ignored',
  'porcelain',
  'no-verify',
  'dry-run',
  'oneline',
  'decorate',
]);
const VALUE_LONG_OPTIONS = new Set([
  'file',
  'format',
  'limit',
  'n',
  'save',
  'message',
  'name',
  'branch',
  'pattern',
  'path',
  'remote',
  'email',
  'date',
  'author',
  'sort',
  'count',
  'depth',
  'm',
]);
const BOOLEAN_SHORT_OPTIONS = new Set([
  'a',
  'd',
  'r',
  's',
  'v',
  'f',
  'h',
  'l',
  'p',
  'q',
]);
const VALUE_SHORT_OPTIONS = new Set(['n', 'm']);

function findGitRoot(startPath: string): string | null {
  let current = resolve(startPath);
  while (true) {
    if (existsSync(join(current, '.git'))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

function tokenizeArgs(input: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let hasToken = false;

  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (quote) {
      if (char === quote) {
        quote = null;
      } else if (
        char === '\\' &&
        quote === '"' &&
        i + 1 < input.length &&
        (input[i + 1] === '"' || input[i + 1] === '\\')
      ) {
        current += input[++i];
      } else {
        current += char;
      }
      hasToken = true;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      hasToken = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += char;
    hasToken = true;
  }
  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

function parseStashIndex(raw: string): string | null {
  if (raw === 'true') {
    return '0';
  }
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  return String(parseInt(raw, 10));
}

export class GitCommand {
  async call(args: string, context: CommandContext): Promise<GitResult> {
    try {
      const { subcommand, options, positionals } = this.parseArgs(args);

      if (!subcommand) {
        return this.showHelp();
      }

      const cwd = context.cwd || process.cwd();
      const gitRoot = findGitRoot(cwd);

      if (!gitRoot) {
        return {
          type: 'error',
          value: '错误: 当前目录不是Git仓库',
        };
      }

      switch (subcommand.toLowerCase()) {
        case 'status':
        case 's':
          return await this.showStatus(gitRoot, options);

        case 'branch':
        case 'b':
          return await this.showBranches(gitRoot, options);

        case 'log':
        case 'l':
          return await this.showLog(gitRoot, options);

        case 'diff':
        case 'd':
          return await this.showDiff(gitRoot, options);

        case 'stash':
          return await this.handleStash(gitRoot, options);

        case 'remote':
          return await this.showRemote(gitRoot, options, positionals);

        case 'worktree':
          return await this.handleWorktree(gitRoot, options, positionals);

        case 'submodule':
          return await this.handleSubmodule(gitRoot, options, positionals);

        case 'tag':
          return await this.showTags(gitRoot, options, positionals);

        case 'shortcut':
          return this.showShortcut();

        case 'info':
          return await this.showRepoInfo(gitRoot);

        default:
          return {
            type: 'error',
            value: `未知子命令: ${subcommand}\n\n输入 /git 查看所有可用子命令`,
          };
      }
    } catch (error) {
      return {
        type: 'error',
        value: `错误: ${error instanceof Error ? error.message : '未知错误'}`,
      };
    }
  }

  private parseArgs(args: string): ParsedGitArgs {
    const tokens = tokenizeArgs(args.trim());
    const subcommand = tokens.shift() || '';
    const options: Record<string, string> = {};
    const positionals: string[] = [];
    let endOfOptions = false;

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (endOfOptions) {
        positionals.push(token);
        continue;
      }
      if (token === '--') {
        endOfOptions = true;
        continue;
      }
      if (token.startsWith('--')) {
        const eq = token.indexOf('=');
        if (eq !== -1) {
          const key = token.slice(2, eq);
          if (!VALUE_LONG_OPTIONS.has(key) && !BOOLEAN_LONG_OPTIONS.has(key)) {
            throw new Error(`未知选项: --${key}`);
          }
          options[key] = token.slice(eq + 1);
          continue;
        }
        const key = token.slice(2);
        if (VALUE_LONG_OPTIONS.has(key)) {
          const next = tokens[i + 1];
          if (next !== undefined && !next.startsWith('-')) {
            options[key] = next;
            i++;
          } else {
            options[key] = 'true';
          }
          continue;
        }
        if (BOOLEAN_LONG_OPTIONS.has(key)) {
          options[key] = 'true';
          continue;
        }
        throw new Error(`未知选项: --${key}`);
      }
      if (token.startsWith('-') && token.length > 1) {
        const body = token.slice(1);
        const eq = body.indexOf('=');
        if (eq !== -1) {
          const key = body.slice(0, eq);
          if (
            !VALUE_SHORT_OPTIONS.has(key) &&
            !BOOLEAN_SHORT_OPTIONS.has(key)
          ) {
            throw new Error(`未知选项: -${key}`);
          }
          options[key] = body.slice(eq + 1);
          continue;
        }
        // 贴写短选项值（-n20）
        if (body.length > 1 && VALUE_SHORT_OPTIONS.has(body[0]!)) {
          options[body[0]!] = body.slice(1);
          continue;
        }
        if (body.length > 1 && /^[a-zA-Z]+$/.test(body)) {
          for (const char of body) {
            if (!BOOLEAN_SHORT_OPTIONS.has(char)) {
              throw new Error(`未知选项: -${char}`);
            }
            options[char] = 'true';
          }
          continue;
        }
        if (body.length === 1 && VALUE_SHORT_OPTIONS.has(body)) {
          const next = tokens[i + 1];
          if (next !== undefined && !next.startsWith('-')) {
            options[body] = next;
            i++;
          } else {
            options[body] = 'true';
          }
          continue;
        }
        if (body.length === 1 && BOOLEAN_SHORT_OPTIONS.has(body)) {
          options[body] = 'true';
          continue;
        }
        throw new Error(`未知选项: -${body}`);
      }
      positionals.push(token);
    }

    return { subcommand, options, positionals };
  }

  private async execGit(args: string[], cwd: string): Promise<GitExecResult> {
    try {
      const { stdout, stderr } = await execFileAsync('git', args, {
        cwd,
        timeout: 30000,
        encoding: 'utf-8',
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
      });
      return {
        ok: true,
        stdout: String(stdout).trim(),
        stderr: String(stderr).trim(),
      };
    } catch (error) {
      const execErr = error as {
        message?: string;
        stdout?: string;
        stderr?: string;
      };
      return {
        ok: false,
        stdout: typeof execErr.stdout === 'string' ? execErr.stdout.trim() : '',
        stderr: (execErr.stderr || execErr.message || '命令执行失败').trim(),
      };
    }
  }

  private errorResult(result: GitExecResult, fallback: string): GitResult {
    return {
      type: 'error',
      value: result.stderr || fallback,
    };
  }

  private async getGitStatus(gitRoot: string): Promise<GitStatus> {
    const [branchResult, statusResult, logResult] = await Promise.all([
      this.execGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], gitRoot),
      this.execGit(['status', '--porcelain'], gitRoot),
      this.execGit(['log', '-1', '--format=%H'], gitRoot),
    ]);

    if (!statusResult.ok) {
      throw new Error(statusResult.stderr || 'git status 执行失败');
    }

    const isDetached = !branchResult.ok || !branchResult.stdout;
    const branch = isDetached ? '( detached HEAD )' : branchResult.stdout;
    const sha = logResult.ok && logResult.stdout ? logResult.stdout : undefined;

    const staged: string[] = [];
    const modified: string[] = [];
    const untracked: string[] = [];
    let ahead = 0;
    let behind = 0;

    for (const line of statusResult.stdout.split(/\r?\n/)) {
      if (line.length < 3) {
        continue;
      }
      const indexStatus = line[0];
      const workTreeStatus = line[1];
      const file = line.slice(3);

      if (indexStatus === '?' && workTreeStatus === '?') {
        untracked.push(file);
      } else if (indexStatus !== ' ' && indexStatus !== '?') {
        staged.push(file);
      }
      if (workTreeStatus !== ' ' && workTreeStatus !== '?') {
        modified.push(file);
      }
    }

    if (!isDetached) {
      const branchInfoResult = await this.execGit(
        ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'],
        gitRoot
      );
      if (branchInfoResult.ok && branchInfoResult.stdout) {
        const [a, b] = branchInfoResult.stdout.split(/\s+/).map(Number);
        ahead = Number.isFinite(a) ? a : 0;
        behind = Number.isFinite(b) ? b : 0;
      }
    }

    return {
      branch,
      isDetached,
      staged,
      modified,
      untracked,
      ahead,
      behind,
      sha,
    };
  }

  private async showStatus(
    gitRoot: string,
    options: Record<string, string>
  ): Promise<GitResult> {
    const status = await this.getGitStatus(gitRoot);
    const isShort = Boolean(options.short || options.s);

    let output = '';

    output += `分支: ${status.branch}\n`;

    if (status.sha) {
      output += `SHA: ${status.sha.slice(0, 8)}\n`;
    }

    if (status.ahead > 0 || status.behind > 0) {
      output += `同步状态:`;
      if (status.ahead > 0) output += ` ↑${status.ahead}`;
      if (status.behind > 0) output += ` ↓${status.behind}`;
      output += '\n';
    }

    if (!isShort) {
      output += '\n';

      if (status.staged.length > 0) {
        output += '已暂存文件\n\n';
        for (const file of status.staged) {
          output += `  + ${file}\n`;
        }
        output += '\n';
      }

      if (status.modified.length > 0) {
        output += '已修改文件\n\n';
        for (const file of status.modified) {
          output += `  ~ ${file}\n`;
        }
        output += '\n';
      }

      if (status.untracked.length > 0) {
        output += '未跟踪文件\n\n';
        for (const file of status.untracked) {
          output += `  ? ${file}\n`;
        }
        output += '\n';
      }

      if (
        status.staged.length === 0 &&
        status.modified.length === 0 &&
        status.untracked.length === 0
      ) {
        output += '✅ 工作区干净，没有变更\n';
      }
    } else {
      const lines: string[] = [];
      status.staged.forEach((f) => lines.push(`A  ${f}`));
      status.modified.forEach((f) => lines.push(` M ${f}`));
      status.untracked.forEach((f) => lines.push(`?? ${f}`));
      if (lines.length > 0) {
        output += '\n' + lines.join('\n') + '\n';
      } else {
        output += '\n✅ 工作区干净\n';
      }
    }

    return { type: 'text', value: output };
  }

  private async showBranches(
    gitRoot: string,
    options: Record<string, string>
  ): Promise<GitResult> {
    const isAll = Boolean(options.a || options.all);
    const isRemoteOnly = Boolean(options.r || options.remotes) && !isAll;
    const isVerbose = Boolean(options.v || options.verbose);

    const args = ['branch'];
    if (isAll) {
      args.push('-a');
    } else if (isRemoteOnly) {
      args.push('-r');
    }
    if (isVerbose) {
      args.push('-v');
    }

    const result = await this.execGit(args, gitRoot);
    if (!result.ok) {
      return this.errorResult(result, 'git branch 执行失败');
    }

    const localEntries: Array<{ name: string; current: boolean }> = [];
    const remoteEntries: string[] = [];
    for (const line of result.stdout.split(/\r?\n/).filter(Boolean)) {
      const isCurrent = line.startsWith('*');
      const content = line.replace(/^\*?\s*/, '');
      if (isRemoteOnly || content.startsWith('remotes/')) {
        remoteEntries.push(content.replace(/^remotes\//, ''));
      } else if (content && !content.startsWith('(')) {
        localEntries.push({ name: content, current: isCurrent });
      }
    }

    let output = 'Git 分支\n\n';

    if (!isRemoteOnly) {
      output += '本地分支\n\n';
      if (localEntries.length === 0) {
        output += '  (无)\n\n';
      } else {
        for (const entry of localEntries) {
          output += entry.current
            ? `* ${entry.name} (当前分支)\n`
            : `  ${entry.name}\n`;
        }
        output += '\n';
      }
    }

    if (isAll || isRemoteOnly) {
      output += '远程分支\n\n';
      if (remoteEntries.length === 0) {
        output += '  (无)\n\n';
      } else {
        for (const entry of remoteEntries) {
          output += `  ${entry}\n`;
        }
        output += '\n';
      }
    }

    return { type: 'text', value: output };
  }

  private async showLog(
    gitRoot: string,
    options: Record<string, string>
  ): Promise<GitResult> {
    let limit = 10;
    const rawLimit = options.n ?? options.limit;
    if (rawLimit !== undefined) {
      const parsed = /^\d+$/.test(rawLimit) ? parseInt(rawLimit, 10) : NaN;
      if (!Number.isInteger(parsed) || parsed <= 0) {
        return { type: 'error', value: '无效的条数，请输入正整数' };
      }
      limit = parsed;
    }

    const isStat = Boolean(options.stat);
    const isGraph = Boolean(options.graph);
    const format = options.format || '%h %s (%an)';
    if (options.file === 'true') {
      return { type: 'error', value: '缺少文件路径' };
    }
    const file = options.file;

    const args = ['log', '-n', String(limit)];
    if (isStat) args.push('--stat');
    if (isGraph) args.push('--graph', '--all', '--decorate');
    args.push(`--format=${format}`);
    if (file) args.push('--', file);

    const result = await this.execGit(args, gitRoot);
    if (!result.ok) {
      return this.errorResult(result, 'git log 执行失败');
    }

    let output = `Git 提交历史 (最近 ${limit} 条)\n\n`;

    if (file) {
      output += `文件: ${file}\n\n`;
    }

    const commits = result.stdout.split(/\r?\n/).filter(Boolean);
    commits.forEach((commit) => {
      const parts = commit.split(' ');
      const hash = parts[0] || '';
      const message = parts.slice(1).join(' ') || commit;

      output += `- ${hash} ${message}\n`;
    });

    return { type: 'text', value: output };
  }

  private async showDiff(
    gitRoot: string,
    options: Record<string, string>
  ): Promise<GitResult> {
    const isStaged = Boolean(options.cached || options.staged);
    const isStat = Boolean(options.stat);
    if (options.file === 'true') {
      return { type: 'error', value: '缺少文件路径' };
    }
    const file = options.file;

    const args = ['diff'];
    if (isStaged) args.push('--cached');
    if (isStat) args.push('--stat');
    if (file) args.push('--', file);

    const result = await this.execGit(args, gitRoot);
    if (!result.ok) {
      return this.errorResult(result, 'git diff 执行失败');
    }

    let output = isStaged ? '暂存区差异\n\n' : '工作区差异\n\n';

    if (!result.stdout) {
      output += '没有差异\n';
    } else if (isStat) {
      const stats = result.stdout.split(/\r?\n/).filter(Boolean);
      stats.forEach((stat) => {
        output += `  ${stat}\n`;
      });
    } else {
      const allLines = result.stdout.split(/\r?\n/);
      const diffLines = allLines.slice(0, 100);
      output += '```\n' + diffLines.join('\n') + '\n```\n';

      if (allLines.length > 100) {
        output += '\n*（差异过大，仅显示前100行）*';
      }
    }

    return { type: 'text', value: output };
  }

  private async handleStash(
    gitRoot: string,
    options: Record<string, string>
  ): Promise<GitResult> {
    const hasOption = (key: string): boolean =>
      Object.prototype.hasOwnProperty.call(options, key);
    const isList =
      !hasOption('save') &&
      !hasOption('pop') &&
      !hasOption('apply') &&
      !hasOption('drop');

    if (isList) {
      const result = await this.execGit(['stash', 'list'], gitRoot);
      if (!result.ok) {
        return this.errorResult(result, 'git stash list 执行失败');
      }
      let output = 'Git Stash\n\n';

      if (!result.stdout) {
        output += '没有保存的stash\n';
      } else {
        result.stdout
          .split(/\r?\n/)
          .filter(Boolean)
          .forEach((stash) => {
            output += `  ${stash}\n`;
          });
      }

      return { type: 'text', value: output };
    }

    if (hasOption('save')) {
      const message =
        options.save === '' || options.save === 'true'
          ? '未命名stash'
          : options.save;
      const result = await this.execGit(
        ['stash', 'push', '-m', message],
        gitRoot
      );
      if (!result.ok) {
        return this.errorResult(result, 'git stash 执行失败');
      }
      return { type: 'text', value: `✅ 已保存stash: ${message}` };
    }

    if (hasOption('pop')) {
      const result = await this.execGit(['stash', 'pop'], gitRoot);
      if (!result.ok) {
        return this.errorResult(result, 'git stash pop 执行失败');
      }
      return { type: 'text', value: '✅ 已恢复stash并删除' };
    }

    if (hasOption('apply')) {
      const stashIndex = parseStashIndex(options.apply);
      if (stashIndex === null) {
        return { type: 'error', value: '无效的 stash 索引' };
      }
      const result = await this.execGit(
        ['stash', 'apply', `stash@{${stashIndex}}`],
        gitRoot
      );
      if (!result.ok) {
        return this.errorResult(result, 'git stash apply 执行失败');
      }
      return { type: 'text', value: `✅ 已应用stash@{${stashIndex}}` };
    }

    if (hasOption('drop')) {
      const stashIndex = parseStashIndex(options.drop);
      if (stashIndex === null) {
        return { type: 'error', value: '无效的 stash 索引' };
      }
      const result = await this.execGit(
        ['stash', 'drop', `stash@{${stashIndex}}`],
        gitRoot
      );
      if (!result.ok) {
        return this.errorResult(result, 'git stash drop 执行失败');
      }
      return { type: 'text', value: `✅ 已删除stash@{${stashIndex}}` };
    }

    return this.showHelp();
  }

  private async showRemote(
    gitRoot: string,
    options: Record<string, string>,
    positionals: string[] = []
  ): Promise<GitResult> {
    const isList = !options.add && !options.remove && !options.rename;
    const isVerbose = Boolean(options.v || options.verbose);

    if (isList) {
      const args = isVerbose ? ['remote', '-v'] : ['remote'];
      const result = await this.execGit(args, gitRoot);
      if (!result.ok) {
        return this.errorResult(result, 'git remote 执行失败');
      }
      let output = 'Git 远程仓库\n\n';

      if (!result.stdout) {
        output += '没有配置远程仓库\n';
      } else {
        output +=
          result.stdout
            .split(/\r?\n/)
            .filter(Boolean)
            .map((line) => `  ${line}`)
            .join('\n') + '\n';
      }

      return { type: 'text', value: output };
    }

    // issue #1934：实现 remote add/remove/rename（与选项声明一致）
    const safeRemoteName = (name: string | undefined): string | null =>
      name && !name.startsWith('-') && /^[A-Za-z0-9._-]+$/.test(name)
        ? name
        : null;
    if (options.add) {
      const name = safeRemoteName(positionals[0]);
      const url = positionals[1];
      if (!name || !url || url.startsWith('-')) {
        return { type: 'error', value: '用法: /git remote --add <name> <url>' };
      }
      const result = await this.execGit(['remote', 'add', name, url], gitRoot);
      if (!result.ok) {
        return this.errorResult(result, 'git remote add 执行失败');
      }
      return { type: 'text', value: `✅ 已添加远程仓库: ${name} (${url})` };
    }
    if (options.remove) {
      const name = safeRemoteName(positionals[0]);
      if (!name) {
        return { type: 'error', value: '用法: /git remote --remove <name>' };
      }
      const result = await this.execGit(['remote', 'remove', name], gitRoot);
      if (!result.ok) {
        return this.errorResult(result, 'git remote remove 执行失败');
      }
      return { type: 'text', value: `✅ 已删除远程仓库: ${name}` };
    }
    if (options.rename) {
      const oldName = safeRemoteName(positionals[0]);
      const newName = safeRemoteName(positionals[1]);
      if (!oldName || !newName) {
        return {
          type: 'error',
          value: '用法: /git remote --rename <old> <new>',
        };
      }
      const result = await this.execGit(
        ['remote', 'rename', oldName, newName],
        gitRoot
      );
      if (!result.ok) {
        return this.errorResult(result, 'git remote rename 执行失败');
      }
      return {
        type: 'text',
        value: `✅ 已重命名远程仓库: ${oldName} → ${newName}`,
      };
    }

    return this.showHelp();
  }

  private async handleWorktree(
    gitRoot: string,
    options: Record<string, string>,
    positionals: string[] = []
  ): Promise<GitResult> {
    const isList = !options.add && !options.remove && !options.prune;

    if (isList) {
      const result = await this.execGit(['worktree', 'list'], gitRoot);
      if (!result.ok) {
        return this.errorResult(result, 'git worktree list 执行失败');
      }
      let output = 'Git Worktree\n\n';

      result.stdout
        .split(/\r?\n/)
        .filter(Boolean)
        .forEach((tree) => {
          output += `  ${tree}\n`;
        });

      return { type: 'text', value: output };
    }

    if (options.prune) {
      const result = await this.execGit(['worktree', 'prune'], gitRoot);
      if (!result.ok) {
        return this.errorResult(result, 'git worktree prune 执行失败');
      }
      return { type: 'text', value: '✅ 已清理失效 worktree 记录' };
    }
    if (options.add) {
      if (positionals.length === 0) {
        return {
          type: 'error',
          value: '用法: /git worktree --add <path> [branch]',
        };
      }
      const result = await this.execGit(
        ['worktree', 'add', ...positionals],
        gitRoot
      );
      if (!result.ok) {
        return this.errorResult(result, 'git worktree add 执行失败');
      }
      return {
        type: 'text',
        value: result.stdout
          ? `✅ 已创建 worktree\n${result.stdout}`
          : '✅ 已创建 worktree',
      };
    }
    if (options.remove) {
      if (positionals.length === 0) {
        return { type: 'error', value: '用法: /git worktree --remove <path>' };
      }
      const args = ['worktree', 'remove'];
      if (options.force) args.push('--force');
      args.push(...positionals);
      const result = await this.execGit(args, gitRoot);
      if (!result.ok) {
        return this.errorResult(result, 'git worktree remove 执行失败');
      }
      return { type: 'text', value: `✅ 已删除 worktree: ${positionals[0]}` };
    }

    return this.showHelp();
  }

  private async handleSubmodule(
    gitRoot: string,
    options: Record<string, string>,
    positionals: string[] = []
  ): Promise<GitResult> {
    const isInit = Boolean(options.init);
    const isUpdate = Boolean(options.update);
    const isSync = Boolean(options.sync);
    const isStatus = !isInit && !isUpdate && !isSync && !options.add;

    if (options.add) {
      if (positionals.length === 0) {
        return {
          type: 'error',
          value: '用法: /git submodule --add <repository> [path]',
        };
      }
      const result = await this.execGit(
        ['submodule', 'add', ...positionals],
        gitRoot
      );
      if (!result.ok) {
        return this.errorResult(result, 'git submodule add 执行失败');
      }
      return {
        type: 'text',
        value: result.stdout
          ? `✅ 已添加子模块\n${result.stdout}`
          : '✅ 已添加子模块',
      };
    }
    if (isStatus || isInit || isUpdate || isSync) {
      const action = isStatus
        ? 'status'
        : isInit
          ? 'init'
          : isUpdate
            ? 'update'
            : 'sync';
      const extraPositionals = isStatus
        ? positionals[0] === 'status'
          ? positionals.slice(1)
          : positionals
        : positionals;
      const result = await this.execGit(
        ['submodule', action, ...extraPositionals],
        gitRoot
      );

      if (!result.ok) {
        return this.errorResult(result, `git submodule ${action} 执行失败`);
      }

      const title = isStatus
        ? '子模块状态'
        : isInit
          ? '初始化子模块'
          : isUpdate
            ? '更新子模块'
            : '同步子模块';
      let output = `${title}\n\n`;
      if (result.stdout) {
        output +=
          result.stdout
            .split(/\r?\n/)
            .map((line) => `  ${line}`)
            .join('\n') + '\n';
      }

      return { type: 'text', value: output };
    }

    return this.showHelp();
  }

  private async showTags(
    gitRoot: string,
    options: Record<string, string>,
    positionals: string[]
  ): Promise<GitResult> {
    const isDelete = Boolean(options.d || options.delete);

    if (isDelete) {
      const tagName =
        options.d && options.d !== 'true'
          ? options.d
          : options.delete && options.delete !== 'true'
            ? options.delete
            : options.tag && options.tag !== 'true'
              ? options.tag
              : positionals[0];
      if (!tagName) {
        return { type: 'error', value: '请指定要删除的标签名' };
      }
      if (!isSafeRefName(tagName)) {
        return { type: 'error', value: '无效的标签名' };
      }
      const result = await this.execGit(['tag', '-d', tagName], gitRoot);
      if (!result.ok) {
        return this.errorResult(result, 'git tag 删除失败');
      }
      return { type: 'text', value: `✅ 已删除标签: ${tagName}` };
    }

    const result = await this.execGit(['tag', '--list'], gitRoot);
    if (!result.ok) {
      return this.errorResult(result, 'git tag 执行失败');
    }
    let output = 'Git 标签\n\n';

    if (!result.stdout) {
      output += '没有标签\n';
    } else {
      result.stdout
        .split(/\r?\n/)
        .filter(Boolean)
        .forEach((tag) => {
          output += `  ${tag}\n`;
        });
    }

    return { type: 'text', value: output };
  }

  private async showRepoInfo(gitRoot: string): Promise<GitResult> {
    const [branchResult, remoteResult, rootResult] = await Promise.all([
      this.execGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], gitRoot),
      this.execGit(['remote', 'get-url', 'origin'], gitRoot),
      this.execGit(['rev-parse', '--show-toplevel'], gitRoot),
    ]);

    let output = 'Git 仓库信息\n\n';
    output += `分支: ${
      branchResult.ok && branchResult.stdout
        ? branchResult.stdout
        : '( detached HEAD )'
    }\n`;
    output += `仓库根目录: ${
      rootResult.ok && rootResult.stdout ? rootResult.stdout : gitRoot
    }\n`;

    if (remoteResult.ok && remoteResult.stdout) {
      output += `远程仓库: ${remoteResult.stdout}\n`;
    }

    const [tagResult, commitResult] = await Promise.all([
      this.execGit(['describe', '--tags', '--always'], gitRoot),
      this.execGit(['rev-parse', '--short', 'HEAD'], gitRoot),
    ]);

    if (tagResult.ok && tagResult.stdout) {
      output += `版本标签: ${tagResult.stdout}\n`;
    }
    output += `当前Commit: ${
      commitResult.ok ? commitResult.stdout || '(无提交)' : '(无提交)'
    }\n`;

    return { type: 'text', value: output };
  }

  private showShortcut(): GitResult {
    let output = 'Git 常用命令快捷方式\n\n';
    output += '| 快捷方式 | 完整命令 | 说明 |\n';
    output += '|---------|---------|------|\n';
    output += '| /git s  | /git status | 显示状态 |\n';
    output += '| /git b  | /git branch | 显示分支 |\n';
    output += '| /git l  | /git log | 显示日志 |\n';
    output += '| /git d  | /git diff | 显示差异 |\n';

    return { type: 'text', value: output };
  }

  private showHelp(): GitResult {
    let output = `/git 命令 - Git操作封装


子命令

| 子命令 | 说明 |
|--------|------|
| status | 显示工作区状态 |
| branch | 显示/管理分支 |
| log | 显示提交历史 |
| diff | 显示文件差异 |
| stash | 管理stash |
| remote | 管理远程仓库 |
| worktree | 管理工作树 |
| submodule | 管理子模块 |
| tag | 管理标签 |
| info | 显示仓库信息 |
| shortcut | 显示快捷方式 |

选项

通用选项:
  --short, -s    简洁输出
  --verbose, -v  详细输出
  --stat         显示统计信息
  --file=<文件>  指定文件
  -n <条数>      指定log条数

使用示例

/git status           - 查看工作区状态
/git status --short   - 简洁模式
/git branch -a        - 查看所有分支
/git log -n 20        - 查看最近20条提交
/git diff --cached    - 查看暂存区差异
/git log --file=src/index.ts  - 查看文件历史
/git stash --save "msg" - 保存stash并命名
/git tag -d v1.0.0    - 删除标签
/git submodule status - 查看子模块状态
/git info             - 显示仓库信息
/git shortcut         - 显示快捷方式

快捷方式

/git s  = /git status
/git b  = /git branch
/git l  = /git log
/git d  = /git diff

`;

    return { type: 'text', value: output };
  }
}

export default new GitCommand();
