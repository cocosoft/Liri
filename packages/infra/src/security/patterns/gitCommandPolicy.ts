// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * git 危险配置面判定（2026-12-08，git 整体治理补齐）。
 *
 * 背景：`git config` 的写入形态无法用「命令前缀令牌」表达完整：
 * - `git config alias.pwn '!sh'`（点号 + 空格/等号）不在硬拦 token 表；
 * - `git config --global core.sshCommand 'sh -c id'` / `core.pager` / `core.editor`
 *   / `diff.external` / `credential.helper` / `include.path` 都会执行外部程序或读取凭据；
 * - `git -c <dangerous-key>=…` 等价于临时配置注入（pager/alias 可执行任意程序）。
 *
 * 本模块只回答「这条 git 命令是否命中危险配置面」，供三处共用（CS01）：
 * - `AutoModeClassifier`：auto 档硬拦；
 * - `commandPatterns.isDangerousApprovalCommand`：危险命令不得按前缀/会话级放大；
 * - 后续若加 git 预检，复用同一判据。
 *
 * 只读查询（`--get` / `--get-all` / `--get-regexp` / `--list` / `-l`）**不算危险**。
 */

/** 危险配置键（可执行外部程序 / 读取凭据）
 *
 * 2026-12-09 补齐（同一类「写入后由后续命令静默执行」的键）：
 * - `pager.*`：`git log` 等**只读**命令会调用 pager ⇒ 最大风险（一次配置写入 + 一次只读命令即可执行）；
 * - `includeIf.*.path`：`include.path` 的按条件变体，可引入任意配置文件；
 * - `filter.*.(clean|smudge|process)`、`diff.*.(command|textconv)`、`merge.*.driver`、
 *   `mergetool.*.cmd|path`、`difftool.*.cmd`：由 add/checkout/diff/merge 触发外部程序；
 * - `sequence.editor`、`core.askPass`、`core.gitProxy`、`interactive.diffFilter`。
 */
const DANGEROUS_CONFIG_KEY_SOURCE =
  '(?:' +
  [
    // `alias.<name> = "!cmd"` —— 只有 `!` 开头才会执行 shell
    'alias\\.[^\\s=]+(?:\\s+|\\s*=\\s*)["\']?!',
    'pager\\.[^\\s=]+',
    'core\\.(?:sshcommand|pager|editor|fsmonitor|hookspath|askpass|gitproxy)',
    'sequence\\.editor',
    'interactive\\.diffFilter',
    'diff\\.external',
    'diff\\.[^\\s=]+\\.(?:command|textconv)',
    'merge\\.[^\\s=]+\\.driver',
    'merge(?:tool)?\\.[^\\s=]+\\.(?:cmd|path)',
    'difftool\\.[^\\s=]+\\.cmd',
    'filter\\.[^\\s=]+\\.(?:clean|smudge|process)',
    'credential\\.helper',
    'include\\.path',
    'includeif\\.[^\\s=]+\\.path',
  ].join('|') +
  ')';
const DANGEROUS_CONFIG_KEY_RE = new RegExp(
  `(?:^|[\\s"'=])${DANGEROUS_CONFIG_KEY_SOURCE}\\b`,
  'i'
);

/** `git -c <dangerous-key>=…` 临时配置注入 */
const GIT_C_INJECTION_RE = new RegExp(
  `\\bgit\\b[\\s\\S]*?\\s-c\\s+["']?${DANGEROUS_CONFIG_KEY_SOURCE}`,
  'i'
);

/** `git --exec-path=<dir> <cmd>`：改写子命令查找目录 ⇒ 可执行外部程序（裸 `--exec-path` 只打印，不算） */
const GIT_EXEC_PATH_INJECTION_RE = /\bgit\b[\s\S]*?\s--exec-path(?:=|\s+\S)/i;

/** `git config` 的作用域开关（不影响"读 / 写"判定，跳过） */
const CONFIG_SCOPE_FLAGS: ReadonlySet<string> = new Set([
  '--global',
  '--system',
  '--local',
  '--worktree',
]);

/** `git config` 的只读查询开关 */
const CONFIG_READONLY_FLAGS: ReadonlySet<string> = new Set([
  '--get',
  '--get-all',
  '--get-regexp',
  '--list',
  '-l',
]);

/**
 * 按 shell 语义粗略切词（保留引号内空格）。
 *
 * 只用于判断 `config` 后的**第一个非作用域 token** 是否为只读开关 —— 不能用
 * 「整串包含 `--get`」判定，否则 `git config core.pager "sh --get"` 这类**值里含
 * `--get`** 的写配置会被误判成只读查询。
 */
function tokenize(command: string): string[] {
  return tokenizeShellCommand(command) ?? [];
}

/** `git config` 是否为只读查询（首非作用域 token 是 `--get*` / `--list` / `-l`） */
function isReadOnlyConfigQuery(tokens: readonly string[]): boolean {
  const configIndex = tokens.findIndex(
    (token) => token.toLowerCase() === 'config'
  );
  if (configIndex === -1) return false;
  for (let i = configIndex + 1; i < tokens.length; i += 1) {
    const token = tokens[i]!.toLowerCase();
    if (CONFIG_SCOPE_FLAGS.has(token)) continue;
    // `--file <path>` / `-f <path>` 也跳过其值
    if (token === '--file' || token === '-f') {
      i += 1;
      continue;
    }
    return CONFIG_READONLY_FLAGS.has(token);
  }
  return false;
}

import { tokenizeShellCommand } from '../shellTokenize';
// #2560：危险配置面判定前先归一化命令（剥壳 / 去包装 / 可执行名归一）
import { canonicalizeCommandForDanger } from '../shellUnwrap';

/** 是否命中 git 危险配置面（#1994：基于 shell 词法 argv，不再对原始串正则） */
export function isDangerousGitConfigSurface(command: string): boolean {
  // #2560：先归一化（剥壳 / `command` / `sudo` / `git.exe` / 绝对路径 / PowerShell 脚本），
  // 否则 `env git config …`、`C:\…\git.exe config …` 因不以字面 `git` 开头而漏判。
  const trimmed = canonicalizeCommandForDanger(command).trim();
  if (!trimmed || !/^git\b/i.test(trimmed)) return false;
  const tokens = tokenizeShellCommand(trimmed);
  if (!tokens) return true;
  if (tokens[0]?.toLowerCase() !== 'git') return false;
  let i = 1;
  let subcommand = '';
  while (i < tokens.length) {
    const token = tokens[i]!;
    if (token === '--exec-path') {
      if (i + 1 < tokens.length) return true;
      i += 1;
      continue;
    }
    if (token.startsWith('--exec-path=')) return true;
    if (token === '--config-env' || token.startsWith('--config-env='))
      return true;
    if (token === '-c' || /^-c(?!-)/.test(token)) {
      const assignment =
        token === '-c' ? (tokens[i + 1] ?? '') : token.slice(2);
      if (DANGEROUS_CONFIG_KEY_RE.test(assignment)) return true;
      i += token === '-c' ? 2 : 1;
      continue;
    }
    if (token.startsWith('-')) {
      i += 1;
      continue;
    }
    subcommand = token;
    i += 1;
    break;
  }
  if (subcommand.toLowerCase() !== 'config') return false;
  if (isReadOnlyConfigQuery(tokens)) return false;
  return DANGEROUS_CONFIG_KEY_RE.test(tokens.slice(i).join(' '));
}
