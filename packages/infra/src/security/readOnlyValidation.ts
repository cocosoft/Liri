import { getRuntimeConfig } from '@openliri/infra/config';
import type { SecurityAnalysisResult, RiskLevel } from './types';
// P2-3（2026-11-03）：git 只读子命令收敛到 `readOnlyCommands.ts`（单一来源）
// #2507：只读判定改用**参数级**单一事实源（原 `tokens.some` 会把 `git commit -m status`、
// `git push origin status` 判只读，且 `git branch -D` 因 token 命中而放行）
import { isGitReadOnlyCommand } from './readOnlyCommands';

export interface ReadOnlyValidationOptions {
  enforceReadOnly: boolean;
  allowGitReadOnly: boolean;
  allowPackageManagerReadOnly: boolean;
  allowedCommands: string[];
  blockedCommands: string[];
}

export const DEFAULT_READONLY_CONFIG: ReadOnlyValidationOptions = {
  enforceReadOnly: getRuntimeConfig<string>('security.readOnlyMode') === 'true',
  allowGitReadOnly: true,
  allowPackageManagerReadOnly: false,
  allowedCommands: [
    'ls',
    'cat',
    'head',
    'tail',
    'less',
    'grep',
    'awk',
    'sed',
    'find',
    'wc',
    'sort',
    'uniq',
    'cut',
    'echo',
    'date',
    'env',
    'ps',
    'top',
    'free',
    'df',
    'du',
    'stat',
    'file',
    'which',
    'type',
    'test',
    '[',
    'true',
    'false',
    'printf',
    'dirname',
    'basename',
    'realpath',
    'readlink',
    'ln',
    'pwd',
  ],
  blockedCommands: [
    'rm',
    'rmdir',
    'unlink',
    'shred',
    'wipe',
    'chmod',
    'chown',
    'chgrp',
    'mkfs',
    'dd',
    'fdisk',
    'parted',
    'mkswap',
    'kill',
    'killall',
    'pkill',
    'shutdown',
    'reboot',
    'halt',
    'poweroff',
    'systemctl',
    'iptables',
    'firewall-cmd',
    'ufw',
    'nft',
    'useradd',
    'userdel',
    'usermod',
    'groupadd',
    'groupdel',
    'passwd',
    'crontab',
    'at',
    'batch',
  ],
};

// P2-3：`GIT_READ_ONLY_SUBCOMMANDS` 由 `./readOnlyCommands` 统一提供

export class ReadOnlyValidator {
  private config: ReadOnlyValidationOptions;

  constructor(config?: Partial<ReadOnlyValidationOptions>) {
    this.config = { ...DEFAULT_READONLY_CONFIG, ...config };
  }

  get isEnforcing(): boolean {
    return this.config.enforceReadOnly;
  }

  setEnforceReadOnly(value: boolean): void {
    this.config.enforceReadOnly = value;
  }

  validate(command: string): SecurityAnalysisResult {
    if (!this.config.enforceReadOnly) {
      return {
        safe: true,
        behavior: 'allow',
        riskLevel: 'low',
        matchedPatterns: [],
      };
    }

    if (!command || !command.trim()) {
      return {
        safe: true,
        behavior: 'allow',
        riskLevel: 'low',
        matchedPatterns: [],
      };
    }

    const trimmed = command.trim();
    const tokens = this.simpleTokenize(trimmed);
    const baseCommand = tokens[0] || '';

    if (this.config.allowedCommands.includes(baseCommand)) {
      return {
        safe: true,
        behavior: 'allow',
        riskLevel: 'low',
        matchedPatterns: [],
      };
    }

    if (this.config.blockedCommands.includes(baseCommand)) {
      return {
        safe: false,
        behavior: 'deny',
        riskLevel: 'high',
        matchedPatterns: ['read_only_blocked'],
        message: `Command "${baseCommand}" is blocked in read-only mode`,
      };
    }

    if (this.config.allowGitReadOnly && baseCommand === 'git') {
      if (isGitReadOnlyCommand(trimmed)) {
        return {
          safe: true,
          behavior: 'allow',
          riskLevel: 'low',
          matchedPatterns: ['git_read_only'],
        };
      }
      return {
        safe: false,
        behavior: 'deny',
        riskLevel: 'medium',
        matchedPatterns: ['read_only_git_write'],
        message: `Git write operation blocked in read-only mode: "${trimmed}"`,
      };
    }

    if (
      this.config.allowPackageManagerReadOnly &&
      ['npm', 'yarn', 'pnpm', 'pip'].includes(baseCommand)
    ) {
      const subCmd = tokens[1] || '';
      // #2507：`run` / `exec` 可执行任意 npm 脚本或命令，不属于只读子命令
      const readOnlyPm = [
        'info',
        'view',
        'list',
        'ls',
        'why',
        'explain',
        'outdated',
        'audit',
      ];
      if (readOnlyPm.includes(subCmd)) {
        return {
          safe: true,
          behavior: 'allow',
          riskLevel: 'low',
          matchedPatterns: ['pm_read_only'],
        };
      }
    }

    return {
      safe: false,
      behavior: 'ask',
      riskLevel: 'medium',
      matchedPatterns: ['read_only_unknown'],
      message: `Unknown command in read-only mode: "${trimmed}"`,
    };
  }

  private simpleTokenize(command: string): string[] {
    const tokens: string[] = [];
    let current = '';
    let inQuote = false;
    let quoteChar = '';

    for (let i = 0; i < command.length; i++) {
      const char = command[i];
      if (inQuote) {
        if (char === quoteChar) inQuote = false;
        else current += char;
        continue;
      }
      if (char === '"' || char === "'") {
        inQuote = true;
        quoteChar = char;
        continue;
      }
      if (char === ' ') {
        if (current) {
          tokens.push(current);
          current = '';
        }
        continue;
      }
      current += char;
    }
    if (current) tokens.push(current);
    return tokens;
  }

  addAllowedCommand(command: string): void {
    if (!this.config.allowedCommands.includes(command)) {
      this.config.allowedCommands.push(command);
    }
  }

  removeAllowedCommand(command: string): void {
    this.config.allowedCommands = this.config.allowedCommands.filter(
      (c) => c !== command
    );
  }

  addBlockedCommand(command: string): void {
    if (!this.config.blockedCommands.includes(command)) {
      this.config.blockedCommands.push(command);
    }
  }

  removeBlockedCommand(command: string): void {
    this.config.blockedCommands = this.config.blockedCommands.filter(
      (c) => c !== command
    );
  }
}
