//
/**
 * Branch命令实现
 * 分支管理：创建/切换/删除分支（#1953：execFile argv + 分支名校验 + 显式强删）
 */
import type {
  CommandImplementation,
  CommandResult,
  CommandContext,
} from '@modules/commands';
import { execFile } from 'child_process';
import { promisify } from 'util';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('commands:builtin:branch:Branch');
const execFileAsync = promisify(execFile);

function validateBranchName(name: string): string | null {
  const value = name.trim();
  if (!value) return 'Branch name is required';
  if (
    value.startsWith('-') ||
    /\s/.test(value) ||
    /[~^:?*[\\;&|`$()<>"']/.test(value) ||
    value.includes('..') ||
    value.includes('@{') ||
    value.includes('//') ||
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.endsWith('.lock')
  ) {
    return 'Invalid branch name';
  }
  return null;
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    encoding: 'utf-8',
    timeout: 15_000,
    windowsHide: true,
  });
  return stdout;
}

export class Branch implements CommandImplementation {
  async execute(args: string, context: CommandContext): Promise<CommandResult> {
    try {
      const params = this.parseArgs(args);
      if (params.create)
        return await this.createBranch(params.branchName, context);
      if (params.switch)
        return await this.switchBranch(params.branchName, context);
      if (params.delete) {
        return await this.deleteBranch(
          params.branchName,
          context,
          params.force
        );
      }
      if (params.list) return await this.listBranches(context);
      return await this.listBranches(context);
    } catch (error) {
      return {
        success: false,
        error: `Failed to execute branch command: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  private parseArgs(args: string): {
    create: boolean;
    switch: boolean;
    delete: boolean;
    list: boolean;
    force: boolean;
    branchName: string;
  } {
    const params = {
      create: false,
      switch: false,
      delete: false,
      list: false,
      force: false,
      branchName: '',
    };
    if (!args) {
      params.list = true;
      return params;
    }
    const argsList = args.split(/\s+/).filter((arg) => arg.trim());
    for (let i = 0; i < argsList.length; i++) {
      const arg = argsList[i]!;
      const lower = arg.toLowerCase();
      if (lower === '--force' || lower === '-f') {
        params.force = true;
        continue;
      }
      if (['create', '-c', '--create'].includes(lower)) {
        params.create = true;
        params.branchName = argsList[i + 1] || '';
      } else if (['switch', 'checkout', '-s', '--switch'].includes(lower)) {
        params.switch = true;
        params.branchName = argsList[i + 1] || '';
      } else if (['delete', 'remove', '-d', '--delete'].includes(lower)) {
        params.delete = true;
        params.branchName = argsList[i + 1] || '';
      } else if (['list', '-l', '--list'].includes(lower)) {
        params.list = true;
      } else if (
        i === 0 &&
        !params.create &&
        !params.switch &&
        !params.delete &&
        !params.list
      ) {
        params.switch = true;
        params.branchName = arg;
      }
    }
    return params;
  }

  private async createBranch(
    branchName: string,
    context: any
  ): Promise<CommandResult> {
    const invalid = validateBranchName(branchName);
    if (invalid) return { success: false, error: invalid };
    try {
      await runGit(context.cwd || process.cwd(), [
        'checkout',
        '-b',
        branchName.trim(),
      ]);
      return {
        success: true,
        message: `Branch '${branchName.trim()}' created successfully`,
      };
    } catch (error) {
      return {
        success: false,
        error: `Failed to create branch: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  private async switchBranch(
    branchName: string,
    context: any
  ): Promise<CommandResult> {
    const invalid = validateBranchName(branchName);
    if (invalid) return { success: false, error: invalid };
    try {
      await runGit(context.cwd || process.cwd(), [
        'checkout',
        branchName.trim(),
      ]);
      return {
        success: true,
        message: `Switched to branch '${branchName.trim()}'`,
      };
    } catch (error) {
      return {
        success: false,
        error: `Failed to switch branch: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  private async deleteBranch(
    branchName: string,
    context: any,
    force = false
  ): Promise<CommandResult> {
    const invalid = validateBranchName(branchName);
    if (invalid) return { success: false, error: invalid };
    try {
      // 默认仅安全删除 -d；未合并分支须显式 --force 才允许 -D
      await runGit(context.cwd || process.cwd(), [
        'branch',
        force ? '-D' : '-d',
        branchName.trim(),
      ]);
      return {
        success: true,
        message: force
          ? `Branch '${branchName.trim()}' deleted forcefully`
          : `Branch '${branchName.trim()}' deleted successfully`,
      };
    } catch (error) {
      return {
        success: false,
        error: `Failed to delete branch: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  private async listBranches(context: any): Promise<CommandResult> {
    try {
      const stdout = await runGit(context.cwd || process.cwd(), [
        'branch',
        '--list',
      ]);
      const branches = stdout
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => {
          const isCurrent = line.startsWith('*');
          return { isCurrent, branchName: line.replace('*', '').trim() };
        });
      const currentBranch = branches.find((b) => b.isCurrent);
      const otherBranches = branches.filter((b) => !b.isCurrent);
      let message = `Current branch: ${currentBranch?.branchName || 'unknown'}\n\n`;
      if (otherBranches.length > 0) {
        message += 'Other branches:\n';
        otherBranches.forEach((branch) => {
          message += `  ${branch.branchName}\n`;
        });
      } else {
        message += 'No other branches found';
      }
      return { success: true, message };
    } catch (error) {
      return {
        success: false,
        error: `Failed to list branches: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  getPromptForCommand(args: string): string {
    return `Manage git branches: ${args || 'list branches'}`;
  }
}
