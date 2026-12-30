/**
 * Git Safety
 * 对标CC源码 utils/bash/gitSafety.ts
 * 提供git命令安全验证，包括子命令分类、危险操作检测、仓库安全策略
 */

import type { RiskLevel, SecurityBehavior } from '../types';

export type GitSubcommandCategory =
  | 'read'
  | 'write'
  | 'destructive'
  | 'admin'
  | 'network'
  | 'unknown';

export interface GitSubcommandInfo {
  name: string;
  category: GitSubcommandCategory;
  riskLevel: RiskLevel;
  description: string;
  requiresConfirmation: boolean;
}

export interface GitSafetyOptions {
  allowForcePush: boolean;
  allowHardReset: boolean;
  allowDestructiveClean: boolean;
  allowRewriteHistory: boolean;
  allowAdminOperations: boolean;
  allowNetworkOperations: boolean;
  protectedBranches: string[];
  blockedRemoteHosts: string[];
  requireGpgSignature: boolean;
  denySubcommands: string[];
  askSubcommands: string[];
}

export const DEFAULT_GIT_OPTIONS: GitSafetyOptions = {
  allowForcePush: false,
  allowHardReset: false,
  allowDestructiveClean: false,
  allowRewriteHistory: false,
  allowAdminOperations: false,
  allowNetworkOperations: true,
  protectedBranches: ['main', 'master', 'develop', 'production', 'release/*'],
  blockedRemoteHosts: [],
  requireGpgSignature: false,
  denySubcommands: [],
  askSubcommands: [],
};

export interface GitValidationResult {
  safe: boolean;
  riskLevel: RiskLevel;
  behavior: SecurityBehavior;
  issues: GitSafetyIssue[];
  subcommandInfo?: GitSubcommandInfo;
  parsedCommand: ParsedGitCommand;
}

export interface GitSafetyIssue {
  type: GitSafetyIssueType;
  severity: 'low' | 'medium' | 'high' | 'critical';
  message: string;
}

export type GitSafetyIssueType =
  | 'destructive-operation'
  | 'force-push'
  | 'hard-reset'
  | 'history-rewrite'
  | 'protected-branch'
  | 'admin-operation'
  | 'blocked-remote'
  | 'network-operation'
  | 'unknown-subcommand'
  | 'denied-subcommand'
  | 'explicit-ask'
  | 'gpg-signature-required'
  | 'unsafe-invocation';

export interface ParsedGitCommand {
  fullCommand: string;
  subcommand: string;
  args: string[];
  flags: string[];
  hasForceFlag: boolean;
  hasHardFlag: boolean;
  targetBranch?: string;
  targetBranches?: string[];
  remoteUrl?: string;
}

const GIT_SUBCOMMANDS: GitSubcommandInfo[] = [
  {
    name: 'status',
    category: 'read',
    riskLevel: 'low',
    description: 'Show working tree status',
    requiresConfirmation: false,
  },
  {
    name: 'log',
    category: 'read',
    riskLevel: 'low',
    description: 'Show commit logs',
    requiresConfirmation: false,
  },
  {
    name: 'diff',
    category: 'read',
    riskLevel: 'low',
    description: 'Show changes between commits',
    requiresConfirmation: false,
  },
  {
    name: 'show',
    category: 'read',
    riskLevel: 'low',
    description: 'Show various types of objects',
    requiresConfirmation: false,
  },
  {
    name: 'branch',
    category: 'read',
    riskLevel: 'low',
    description: 'List branches',
    requiresConfirmation: false,
  },
  {
    name: 'tag',
    category: 'read',
    riskLevel: 'low',
    description: 'Create/list/delete tags',
    requiresConfirmation: false,
  },
  {
    name: 'blame',
    category: 'read',
    riskLevel: 'low',
    description: 'Show file blame info',
    requiresConfirmation: false,
  },
  {
    name: 'grep',
    category: 'read',
    riskLevel: 'low',
    description: 'Search repository',
    requiresConfirmation: false,
  },
  {
    name: 'ls-tree',
    category: 'read',
    riskLevel: 'low',
    description: 'List tree contents',
    requiresConfirmation: false,
  },
  {
    name: 'rev-parse',
    category: 'read',
    riskLevel: 'low',
    description: 'Parse revision strings',
    requiresConfirmation: false,
  },
  {
    name: 'rev-list',
    category: 'read',
    riskLevel: 'low',
    description: 'List commit objects',
    requiresConfirmation: false,
  },
  {
    name: 'reflog',
    category: 'read',
    riskLevel: 'low',
    description: 'Manage reflog',
    requiresConfirmation: false,
  },
  {
    name: 'describe',
    category: 'read',
    riskLevel: 'low',
    description: 'Describe commit',
    requiresConfirmation: false,
  },
  {
    name: 'shortlog',
    category: 'read',
    riskLevel: 'low',
    description: 'Summarize git log',
    requiresConfirmation: false,
  },
  {
    name: 'remote',
    category: 'read',
    riskLevel: 'low',
    description: 'Manage tracked repositories',
    requiresConfirmation: false,
  },
  {
    name: 'config',
    category: 'read',
    riskLevel: 'low',
    description: 'Get/set config',
    requiresConfirmation: false,
  },
  {
    name: 'ls-files',
    category: 'read',
    riskLevel: 'low',
    description: 'List tracked files',
    requiresConfirmation: false,
  },
  {
    name: 'help',
    category: 'read',
    riskLevel: 'low',
    description: 'Show help',
    requiresConfirmation: false,
  },

  {
    name: 'add',
    category: 'write',
    riskLevel: 'low',
    description: 'Add file contents to index',
    requiresConfirmation: false,
  },
  {
    name: 'commit',
    category: 'write',
    riskLevel: 'low',
    description: 'Record changes to repository',
    requiresConfirmation: false,
  },
  {
    name: 'checkout',
    category: 'write',
    riskLevel: 'medium',
    description: 'Switch branches or restore files',
    requiresConfirmation: false,
  },
  {
    name: 'switch',
    category: 'write',
    riskLevel: 'medium',
    description: 'Switch branches',
    requiresConfirmation: false,
  },
  {
    name: 'restore',
    category: 'write',
    riskLevel: 'medium',
    description: 'Restore working tree files',
    requiresConfirmation: false,
  },
  {
    name: 'merge',
    category: 'write',
    riskLevel: 'medium',
    description: 'Merge branches',
    requiresConfirmation: true,
  },
  {
    name: 'rebase',
    category: 'write',
    riskLevel: 'medium',
    description: 'Forward-port local commits',
    requiresConfirmation: true,
  },
  {
    name: 'stash',
    category: 'write',
    riskLevel: 'low',
    description: 'Stash changes',
    requiresConfirmation: false,
  },
  {
    name: 'rm',
    category: 'write',
    riskLevel: 'medium',
    description: 'Remove files from repo',
    requiresConfirmation: true,
  },
  {
    name: 'mv',
    category: 'write',
    riskLevel: 'low',
    description: 'Move/rename files in repo',
    requiresConfirmation: false,
  },
  {
    name: 'fetch',
    category: 'network',
    riskLevel: 'low',
    description: 'Fetch from remote',
    requiresConfirmation: false,
  },
  {
    name: 'pull',
    category: 'network',
    riskLevel: 'medium',
    description: 'Fetch and merge',
    requiresConfirmation: false,
  },
  {
    name: 'push',
    category: 'network',
    riskLevel: 'medium',
    description: 'Push to remote',
    requiresConfirmation: true,
  },
  {
    name: 'clone',
    category: 'network',
    riskLevel: 'medium',
    description: 'Clone a repository',
    requiresConfirmation: true,
  },
  {
    name: 'submodule',
    category: 'write',
    riskLevel: 'medium',
    description: 'Manage submodules',
    requiresConfirmation: true,
  },

  {
    name: 'reset',
    category: 'destructive',
    riskLevel: 'high',
    description: 'Reset current HEAD',
    requiresConfirmation: true,
  },
  {
    name: 'clean',
    category: 'destructive',
    riskLevel: 'high',
    description: 'Remove untracked files',
    requiresConfirmation: true,
  },
  {
    name: 'revert',
    category: 'destructive',
    riskLevel: 'high',
    description: 'Revert commits',
    requiresConfirmation: true,
  },
  {
    name: 'cherry-pick',
    category: 'destructive',
    riskLevel: 'high',
    description: 'Cherry-pick commits',
    requiresConfirmation: true,
  },
  {
    name: 'filter-branch',
    category: 'destructive',
    riskLevel: 'high',
    description: 'Rewrite branches',
    requiresConfirmation: true,
  },
  {
    name: 'update-ref',
    category: 'destructive',
    riskLevel: 'high',
    description: 'Update reference',
    requiresConfirmation: true,
  },
  {
    name: 'gc',
    category: 'destructive',
    riskLevel: 'medium',
    description: 'Garbage collection',
    requiresConfirmation: true,
  },
  {
    name: 'prune',
    category: 'destructive',
    riskLevel: 'medium',
    description: 'Prune unreachable objects',
    requiresConfirmation: true,
  },
  {
    name: 'notes',
    category: 'write',
    riskLevel: 'low',
    description: 'Add/inspect notes',
    requiresConfirmation: false,
  },

  {
    name: 'init',
    category: 'admin',
    riskLevel: 'medium',
    description: 'Initialize repository',
    requiresConfirmation: true,
  },
  {
    name: 'fsck',
    category: 'admin',
    riskLevel: 'low',
    description: 'Filesystem checks',
    requiresConfirmation: false,
  },
  {
    name: 'repack',
    category: 'admin',
    riskLevel: 'medium',
    description: 'Pack objects',
    requiresConfirmation: true,
  },
  {
    name: 'archive',
    category: 'read',
    riskLevel: 'low',
    description: 'Create archive',
    requiresConfirmation: false,
  },
  {
    name: 'bundle',
    category: 'network',
    riskLevel: 'medium',
    description: 'Bundle objects',
    requiresConfirmation: false,
  },
  {
    name: 'worktree',
    category: 'write',
    riskLevel: 'medium',
    description: 'Manage worktrees',
    requiresConfirmation: true,
  },
  {
    name: 'sparse-checkout',
    category: 'write',
    riskLevel: 'medium',
    description: 'Initialize sparse checkout',
    requiresConfirmation: false,
  },
  {
    name: 'maintenance',
    category: 'admin',
    riskLevel: 'low',
    description: 'Repository maintenance',
    requiresConfirmation: false,
  },
];

const GIT_GLOBAL_OPTIONS_WITH_VALUE = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
  '--attr-source',
]);

function isForceFlagToken(token: string): boolean {
  if (token.startsWith('--forc')) {
    return true;
  }
  if (token.startsWith('-') && !token.startsWith('--')) {
    const body = token.slice(1);
    return /^[a-zA-Z]+$/.test(body) && body.includes('f');
  }
  return false;
}

function isHardFlagToken(token: string): boolean {
  return token.startsWith('--har');
}

function hasShortFlag(flags: readonly string[], flag: string): boolean {
  return flags.some(
    (f) => f.startsWith('-') && !f.startsWith('--') && f.slice(1).includes(flag)
  );
}

function extractRefspecTarget(refspec: string): string {
  let target = refspec.startsWith('+') ? refspec.slice(1) : refspec;
  const colon = target.lastIndexOf(':');
  if (colon !== -1) {
    target = target.slice(colon + 1);
  }
  if (target.startsWith('refs/heads/')) {
    target = target.slice('refs/heads/'.length);
  }
  return target;
}

export function parseGitCommand(command: string): ParsedGitCommand {
  const trimmed = command.trim();
  const tokens = tokenize(trimmed);
  const gitIdx = tokens.findIndex((t) => isGitExecutableToken(t));
  if (gitIdx === -1) {
    return {
      fullCommand: trimmed,
      subcommand: '',
      args: [],
      flags: [],
      hasForceFlag: false,
      hasHardFlag: false,
    };
  }

  const remaining = tokens.slice(gitIdx + 1);
  const args: string[] = [];
  const flags: string[] = [];
  let subcommand = '';
  let hasForceFlag = false;
  let hasHardFlag = false;
  let targetBranch: string | undefined;
  let targetBranches: string[] | undefined;
  let remoteUrl: string | undefined;

  let i = 0;
  // 全局选项（-C <path> / -c <k=v> 等）不是子命令，且带值选项要连同值一起跳过
  while (i < remaining.length) {
    const token = remaining[i];
    if (!token.startsWith('-')) {
      break;
    }
    flags.push(token);
    if (isForceFlagToken(token)) {
      hasForceFlag = true;
    }
    if (isHardFlagToken(token)) {
      hasHardFlag = true;
    }
    if (GIT_GLOBAL_OPTIONS_WITH_VALUE.has(token) && i + 1 < remaining.length) {
      i += 2;
    } else {
      i += 1;
    }
  }

  if (i < remaining.length) {
    subcommand = remaining[i];
    i += 1;
  }

  for (; i < remaining.length; i++) {
    const token = remaining[i];
    if (token.startsWith('-')) {
      flags.push(token);
      if (isForceFlagToken(token)) {
        hasForceFlag = true;
      }
      if (isHardFlagToken(token)) {
        hasHardFlag = true;
      }
      continue;
    }
    args.push(token);
  }

  if (subcommand === 'push') {
    remoteUrl = args[0];
    const refspecs = args.slice(1);
    if (refspecs.length > 0) {
      targetBranches = refspecs.map(extractRefspecTarget).filter(Boolean);
      targetBranch = targetBranches[0];
      if (refspecs.some((refspec) => refspec.startsWith('+'))) {
        hasForceFlag = true;
      }
    }
  } else if (
    subcommand === 'clone' ||
    subcommand === 'pull' ||
    subcommand === 'fetch'
  ) {
    remoteUrl = args[0];
  } else if (subcommand === 'checkout' || subcommand === 'switch') {
    targetBranch = args[0];
  }

  return {
    fullCommand: trimmed,
    subcommand,
    args,
    flags,
    hasForceFlag,
    hasHardFlag,
    targetBranch,
    targetBranches,
    remoteUrl,
  };
}

export function classifyGitSubcommand(
  subcommand: string
): GitSubcommandInfo | undefined {
  return GIT_SUBCOMMANDS.find((s) => s.name === subcommand);
}

const GIT_WRAPPER_COMMANDS = new Set([
  'sudo',
  'doas',
  'env',
  'command',
  'builtin',
  'exec',
  'nohup',
  'time',
  'nice',
]);

function isGitExecutableToken(token: string): boolean {
  const unquoted = token.replace(/^["']|["']$/g, '');
  const base =
    unquoted.split(/[\\/]/).filter(Boolean).pop()?.toLowerCase() ?? '';
  return (
    base === 'git' ||
    base === 'git.exe' ||
    base === 'git.cmd' ||
    base === 'git.bat'
  );
}

/** issue #2045：识别 sudo/env/command/绝对路径/git.exe 包装的 git 命令 */
function isWrappedGitCommand(tokens: string[]): boolean {
  let i = 0;
  while (i < tokens.length) {
    const raw = tokens[i]!;
    const lower = raw.toLowerCase();
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(raw)) {
      i++;
      continue;
    }
    if (GIT_WRAPPER_COMMANDS.has(lower)) {
      i++;
      if (lower === 'env') {
        while (
          i < tokens.length &&
          (tokens[i]!.startsWith('-') ||
            /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!))
        ) {
          i++;
        }
      } else {
        while (i < tokens.length && tokens[i]!.startsWith('-')) {
          const flag = tokens[i]!.toLowerCase();
          i++;
          if (
            (lower === 'sudo' || lower === 'doas') &&
            ['-u', '-g', '-h', '-p', '-c'].includes(flag) &&
            i < tokens.length
          ) {
            i++;
          }
        }
      }
      continue;
    }
    break;
  }
  return i < tokens.length && isGitExecutableToken(tokens[i]!);
}

export function isGitCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (/^git(?:\s|$)/i.test(trimmed)) return true;
  try {
    return isWrappedGitCommand(tokenize(trimmed));
  } catch {
    return false;
  }
}

function buildValidationResult(
  parsed: ParsedGitCommand,
  subcommandInfo: GitSubcommandInfo | undefined,
  issues: GitSafetyIssue[]
): GitValidationResult {
  if (issues.length === 0 && subcommandInfo) {
    return {
      safe: true,
      riskLevel: subcommandInfo.riskLevel,
      behavior: subcommandInfo.requiresConfirmation ? 'ask' : 'allow',
      issues,
      subcommandInfo,
      parsedCommand: parsed,
    };
  }

  const hasCritical = issues.some((i) => i.severity === 'critical');
  const hasHigh = issues.some((i) => i.severity === 'high');
  const hasMedium = issues.some((i) => i.severity === 'medium');

  return {
    safe: !hasCritical,
    riskLevel: hasCritical ? 'high' : hasHigh || hasMedium ? 'medium' : 'low',
    behavior: hasCritical ? 'deny' : 'ask',
    issues,
    subcommandInfo,
    parsedCommand: parsed,
  };
}

export function validateGitCommand(
  command: string,
  options: Partial<GitSafetyOptions> = {}
): GitValidationResult {
  const opts = { ...DEFAULT_GIT_OPTIONS, ...options };
  const issues: GitSafetyIssue[] = [];

  if (!isGitCommand(command)) {
    return {
      safe: true,
      riskLevel: 'low',
      behavior: 'allow',
      issues: [],
      parsedCommand: parseGitCommand(command),
    };
  }

  const parsed = parseGitCommand(command);
  const subcommandInfo = classifyGitSubcommand(parsed.subcommand);

  if (opts.denySubcommands.includes(parsed.subcommand)) {
    issues.push({
      type: 'denied-subcommand',
      severity: 'critical',
      message: `Git subcommand '${parsed.subcommand}' is explicitly denied`,
    });
  }

  if (opts.askSubcommands.includes(parsed.subcommand)) {
    issues.push({
      type: 'explicit-ask',
      severity: 'medium',
      message: `Git subcommand '${parsed.subcommand}' requires confirmation`,
    });
  }

  if (!subcommandInfo) {
    if (
      !issues.some(
        (i) => i.type === 'denied-subcommand' || i.type === 'explicit-ask'
      )
    ) {
      issues.push({
        type: 'unknown-subcommand',
        severity: 'medium',
        message: `Unknown git subcommand '${parsed.subcommand}' needs confirmation`,
      });
    }
    return buildValidationResult(parsed, undefined, issues);
  }

  if (subcommandInfo.category === 'read' && !isGitSafeSubcommand(command)) {
    issues.push({
      type: 'unsafe-invocation',
      severity: 'high',
      message: `Git subcommand '${parsed.subcommand}' is invoked in a mutating or unsafe form`,
    });
  }

  if (parsed.subcommand === 'push') {
    collectPushPolicyIssues(parsed, opts, issues);
  }
  if (parsed.subcommand === 'reset' && parsed.hasHardFlag) {
    collectResetPolicyIssues(parsed, opts, issues);
  }
  if (parsed.subcommand === 'clean') {
    collectCleanPolicyIssues(parsed, opts, issues);
  }
  if (parsed.subcommand === 'filter-branch' || parsed.subcommand === 'rebase') {
    collectRewritePolicyIssues(parsed, opts, issues);
  }
  if (subcommandInfo.category === 'admin' && !opts.allowAdminOperations) {
    issues.push({
      type: 'admin-operation',
      severity: 'high',
      message: `Admin operation '${parsed.subcommand}' is not allowed`,
    });
  }
  if (subcommandInfo.category === 'network') {
    collectNetworkPolicyIssues(parsed, opts, issues);
  }
  collectGpgSignatureIssues(parsed, opts, issues);

  return buildValidationResult(parsed, subcommandInfo, issues);
}

const COMMIT_CREATING_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'commit',
  'tag',
  'merge',
  'cherry-pick',
  'revert',
  'am',
  'rebase',
]);

const GPG_SIGN_FLAGS: ReadonlySet<string> = new Set([
  '-S',
  '--gpg-sign',
  '-s',
  '--sign',
  '-u',
  '--local-user',
]);

function hasGpgSignFlag(flags: readonly string[]): boolean {
  return flags.some((flag) => {
    if (GPG_SIGN_FLAGS.has(flag)) {
      return true;
    }
    return (
      flag.startsWith('-S') ||
      flag.startsWith('--gpg-sign=') ||
      flag.startsWith('--local-user=')
    );
  });
}

function collectGpgSignatureIssues(
  parsed: ParsedGitCommand,
  opts: GitSafetyOptions,
  issues: GitSafetyIssue[]
): void {
  if (!opts.requireGpgSignature) {
    return;
  }
  if (!COMMIT_CREATING_SUBCOMMANDS.has(parsed.subcommand)) {
    return;
  }
  if (isGitSafeSubcommand(parsed.fullCommand)) {
    return;
  }
  if (hasGpgSignFlag(parsed.flags)) {
    return;
  }
  issues.push({
    type: 'gpg-signature-required',
    severity: 'high',
    message: `Git subcommand '${parsed.subcommand}' must be GPG-signed (-S/--gpg-sign) by current policy`,
  });
}

function collectPushPolicyIssues(
  parsed: ParsedGitCommand,
  opts: GitSafetyOptions,
  issues: GitSafetyIssue[]
): void {
  const pushTargets = parsed.targetBranches ?? [];
  const isDeletePush =
    parsed.flags.includes('--delete') ||
    hasShortFlag(parsed.flags, 'd') ||
    parsed.args.slice(1).some((arg) => arg.startsWith(':'));
  const isMirrorPush = parsed.flags.includes('--mirror');

  if (parsed.hasForceFlag) {
    if (!opts.allowForcePush) {
      issues.push({
        type: 'force-push',
        severity: 'critical',
        message: 'Force push is not allowed by current policy',
      });
    }
    if (pushTargets.length === 0) {
      if (
        (parsed.flags.includes('--all') || parsed.flags.includes('--mirror')) &&
        opts.protectedBranches.length > 0
      ) {
        issues.push({
          type: 'protected-branch',
          severity: 'critical',
          message:
            'Force push with --all/--mirror may overwrite protected branches',
        });
      }
    } else {
      for (const branch of pushTargets) {
        if (isProtectedBranch(branch, opts.protectedBranches)) {
          issues.push({
            type: 'protected-branch',
            severity: 'critical',
            message: `Branch '${branch}' is protected from force push`,
          });
        }
      }
    }
  }

  if (isDeletePush) {
    for (const branch of pushTargets) {
      if (isProtectedBranch(branch, opts.protectedBranches)) {
        issues.push({
          type: 'protected-branch',
          severity: 'critical',
          message: `Branch '${branch}' is protected from deletion`,
        });
      }
    }
  }

  if (
    isMirrorPush &&
    opts.protectedBranches.length > 0 &&
    !issues.some((issue) => issue.type === 'protected-branch')
  ) {
    issues.push({
      type: 'protected-branch',
      severity: 'critical',
      message: 'Push with --mirror may overwrite/delete protected branches',
    });
  }
}

function collectResetPolicyIssues(
  parsed: ParsedGitCommand,
  opts: GitSafetyOptions,
  issues: GitSafetyIssue[]
): void {
  if (!opts.allowHardReset) {
    issues.push({
      type: 'hard-reset',
      severity: 'critical',
      message: 'Hard reset is not allowed by current policy',
    });
  }
  const rawBranch = parsed.args[0];
  const normalizeResetBranch = (value: string): string => {
    let branch = value.replace(/^\+/, '');
    if (branch.startsWith('refs/heads/'))
      branch = branch.slice('refs/heads/'.length);
    if (branch.startsWith('refs/remotes/')) {
      const rest = branch.slice('refs/remotes/'.length);
      const slash = rest.indexOf('/');
      return slash >= 0 ? rest.slice(slash + 1) : rest;
    }
    const slash = branch.indexOf('/');
    return slash > 0 ? branch.slice(slash + 1) : branch;
  };
  const branch = rawBranch ? normalizeResetBranch(rawBranch) : undefined;
  if (branch && isProtectedBranch(branch, opts.protectedBranches)) {
    issues.push({
      type: 'protected-branch',
      severity: 'critical',
      message: `Branch '${branch}' is protected from hard reset`,
    });
  }
}

function collectCleanPolicyIssues(
  parsed: ParsedGitCommand,
  opts: GitSafetyOptions,
  issues: GitSafetyIssue[]
): void {
  const isDryRun = parsed.flags.some(
    (f) =>
      f === '--dry-run' ||
      (f.startsWith('-') && !f.startsWith('--') && f.slice(1).includes('n'))
  );
  const destructive =
    parsed.hasForceFlag ||
    hasShortFlag(parsed.flags, 'd') ||
    hasShortFlag(parsed.flags, 'x');
  if (!isDryRun && destructive && !opts.allowDestructiveClean) {
    issues.push({
      type: 'history-rewrite',
      severity: 'high',
      message: 'Destructive clean is not allowed by current policy',
    });
  }
}

function collectRewritePolicyIssues(
  parsed: ParsedGitCommand,
  opts: GitSafetyOptions,
  issues: GitSafetyIssue[]
): void {
  const isInteractive =
    parsed.subcommand === 'rebase' &&
    (parsed.flags.some(
      (f) => f === '--interactive' || f.startsWith('--interactiv')
    ) ||
      hasShortFlag(parsed.flags, 'i'));
  const isOnto =
    parsed.subcommand === 'rebase' &&
    parsed.flags.some((f) => f.startsWith('--onto'));
  const isRewrite =
    parsed.subcommand === 'filter-branch' || isInteractive || isOnto;
  if (isRewrite && !opts.allowRewriteHistory) {
    issues.push({
      type: 'history-rewrite',
      severity: 'critical',
      message: `History rewrite via '${parsed.subcommand}' is not allowed`,
    });
  }
}

function collectNetworkPolicyIssues(
  parsed: ParsedGitCommand,
  opts: GitSafetyOptions,
  issues: GitSafetyIssue[]
): void {
  if (!opts.allowNetworkOperations) {
    issues.push({
      type: 'network-operation',
      severity: 'medium',
      message: 'Network operations are not allowed',
    });
  }
  if (
    parsed.subcommand !== 'clone' &&
    parsed.subcommand !== 'push' &&
    parsed.subcommand !== 'pull' &&
    parsed.subcommand !== 'fetch'
  ) {
    return;
  }
  const url = parsed.remoteUrl || parsed.args[0] || '';
  if (!url) return;
  const lowerUrl = url.toLowerCase();
  const blockedHost = opts.blockedRemoteHosts.find((host) =>
    lowerUrl.includes(host.toLowerCase())
  );
  if (blockedHost) {
    issues.push({
      type: 'blocked-remote',
      severity: 'critical',
      message: `Remote host '${blockedHost}' is blocked`,
    });
  }
}

export function getGitSubcommand(command: string): string | undefined {
  const parsed = parseGitCommand(command);
  return parsed.subcommand || undefined;
}

const READ_ONLY_BRANCH_FLAGS: ReadonlySet<string> = new Set([
  '--list',
  '-a',
  '--all',
  '-r',
  '--remotes',
  '-v',
  '-vv',
  '--verbose',
  '--show-current',
]);

const READ_ONLY_TAG_FLAGS: ReadonlySet<string> = new Set([
  '--list',
  '-l',
  '-n',
  '--contains',
  '--no-contains',
  '--points-at',
  '--merged',
  '--no-merged',
  '--sort',
  '--format',
  '--column',
  '--no-column',
  '-i',
  '--ignore-case',
]);

const READ_ONLY_CONFIG_FLAGS: ReadonlySet<string> = new Set([
  '--get',
  '--get-all',
  '--get-regexp',
  '--list',
  '-l',
]);

const WRITE_CONFIG_FLAGS: ReadonlySet<string> = new Set([
  '--add',
  '--replace-all',
  '--unset',
  '--unset-all',
  '--rename-section',
  '--remove-section',
  '--edit',
  '-e',
]);

const FORBIDDEN_READ_ONLY_FLAGS = [
  '--output',
  '--ext-diff',
  '--paginate',
  '--open-files-in-pager',
  '--exec-path',
  '--config-env',
  '--textconv',
  '--filters',
  '-c',
];

function hasForbiddenReadOnlyFlag(flags: readonly string[]): boolean {
  return flags.some((f) =>
    FORBIDDEN_READ_ONLY_FLAGS.some((forbidden) => {
      if (f === forbidden || f.startsWith(`${forbidden}=`)) {
        return true;
      }
      return forbidden === '-c' && f.startsWith('-c') && !f.startsWith('--');
    })
  );
}

export function isGitSafeSubcommand(command: string): boolean {
  const parsed = parseGitCommand(command);
  const info = classifyGitSubcommand(parsed.subcommand);
  if (!info || info.category !== 'read') {
    return false;
  }
  if (hasForbiddenReadOnlyFlag(parsed.flags)) {
    return false;
  }

  switch (parsed.subcommand) {
    case 'branch':
      // 只读白名单全满足才放过：混入 -d/-D/-m/-M/--delete 等写标志一律不安全
      if (!parsed.flags.every((f) => READ_ONLY_BRANCH_FLAGS.has(f))) {
        return false;
      }
      return parsed.args.length === 0 || parsed.flags.includes('--list');
    case 'tag':
      if (!parsed.flags.every((f) => READ_ONLY_TAG_FLAGS.has(f))) {
        return false;
      }
      return parsed.args.length === 0 || parsed.flags.includes('--list');
    case 'remote':
      if (parsed.args.length === 0) {
        return parsed.flags.every((f) => f === '-v' || f === '--verbose');
      }
      return parsed.args[0] === 'show' || parsed.args[0] === 'get-url';
    case 'config':
      if (
        parsed.flags.some((f) => WRITE_CONFIG_FLAGS.has(f)) ||
        hasShortFlag(parsed.flags, 'e')
      ) {
        return false;
      }
      if (parsed.flags.some((f) => READ_ONLY_CONFIG_FLAGS.has(f))) {
        return true;
      }
      return parsed.args.length <= 1;
    case 'reflog':
      return !parsed.args.some((a) =>
        ['expire', 'delete', 'drop', 'remove'].includes(a)
      );
    case 'archive':
      // archive 带 -o / --output 会写文件；与 readOnlyCommands 一致，整体不纳入只读
      return false;
    case 'grep':
      // grep 的 --open-files-in-pager / -O 可执行外部程序；主链仅 auto 档放行
      return false;
    default:
      return true;
  }
}

export function isProtectedBranch(
  branch: string,
  protectedBranches: string[]
): boolean {
  for (const protectedBranch of protectedBranches) {
    if (protectedBranch.endsWith('/*')) {
      // `release/*` 只匹配 `release/` 下的分支，不得把 `release-notes` 当受保护
      const prefix = protectedBranch.slice(0, -2);
      if (branch.startsWith(`${prefix}/`)) {
        return true;
      }
    } else if (branch === protectedBranch) {
      return true;
    }
  }
  return false;
}

function tokenize(command: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inQuote = false;
  let quoteChar = '';

  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (inQuote) {
      if (char === quoteChar) {
        inQuote = false;
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      inQuote = true;
      quoteChar = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += char;
  }
  if (current) {
    tokens.push(current);
  }
  return tokens;
}
