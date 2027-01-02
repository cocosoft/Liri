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
 * Agent CLI Runner
 * 对标OpenClaw agents/cli-runner/
 * bundle-mcp/execute/reliability
 */

import { exec, spawn, type ChildProcess } from 'child_process';
import { promisify } from 'util';
import { configManager } from '@openliri/infra/config';
// G1（2026-11-03）：spawn 前 cwd 判定
import { describeUnusableSpawnCwd } from '@openliri/infra/utils/cwd';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('agent:cli-runner:index');

/**
 * 外部命令执行（**异步**）。
 *
 * 阻塞源收敛（2026-10-04，台账 V-2）：`execute()` 本就是 async，内部却用 `execSync`
 * ⇒ 一次 CLI 调用会把事件循环**同步阻塞到命令结束**（`opts.timeout` 可达长时）。
 * 改为 `promisify(exec)`；错误形状不变（非零退出仍在 error 上带 `stdout`/`stderr`/`status`）。
 */
const execAsync = promisify(exec);

export type CliRunnerMode = 'direct' | 'bundle-mcp' | 'pipe';

export interface CliRunnerOptions {
  mode?: CliRunnerMode;
  timeout?: number;
  cwd?: string;
  env?: Record<string, string>;
  shell?: boolean;
  maxBuffer?: number;
}

export interface CliExecutionResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  duration: number;
  command: string;
}

export interface CliExecutionStats {
  totalExecutions: number;
  successfulExecutions: number;
  failedExecutions: number;
  totalDuration: number;
  avgDuration: number;
}

export class CliRunner {
  private options: Required<CliRunnerOptions>;
  private stats: CliExecutionStats;
  private activeProcesses: Map<string, ChildProcess> = new Map();

  constructor(options?: CliRunnerOptions) {
    this.options = {
      mode: options?.mode ?? 'direct',
      timeout: options?.timeout ?? 30000,
      cwd: options?.cwd ?? process.cwd(),
      env: options?.env ?? {},
      shell: options?.shell ?? true,
      maxBuffer: options?.maxBuffer ?? 10 * 1024 * 1024,
    };

    this.stats = {
      totalExecutions: 0,
      successfulExecutions: 0,
      failedExecutions: 0,
      totalDuration: 0,
      avgDuration: 0,
    };
  }

  async execute(
    command: string,
    options?: Partial<CliRunnerOptions>
  ): Promise<CliExecutionResult> {
    const opts = { ...this.options, ...options };
    const startTime = Date.now();

    this.stats.totalExecutions++;

    // G1（2026-11-03）：cwd 无效 ⇒ 直接给出可操作错误（不再让 exec 把 ENOENT 归因到 shell）
    const cwdError = describeUnusableSpawnCwd(opts.cwd, '子进程工作目录');
    if (cwdError) {
      const duration = Date.now() - startTime;
      this.stats.failedExecutions++;
      this.updateAvgDuration(duration);
      logger.warn('cli-runner: cwd_inaccessible', { cwd: opts.cwd, command });
      return { stdout: '', stderr: cwdError, exitCode: -1, duration, command };
    }

    try {
      const shellPath = opts.shell
        ? configManager.env('ComSpec') ||
          configManager.env('SHELL') ||
          'cmd.exe'
        : undefined;

      const { stdout } = await execAsync(command, {
        cwd: opts.cwd,
        env: { ...configManager.envSnapshot(), ...opts.env },
        timeout: opts.timeout,
        shell: shellPath,
        maxBuffer: opts.maxBuffer,
        encoding: 'utf-8',
      });

      const duration = Date.now() - startTime;
      this.stats.successfulExecutions++;
      this.updateAvgDuration(duration);

      return {
        stdout: stdout.trim(),
        stderr: '',
        exitCode: 0,
        duration,
        command,
      };
    } catch (error: unknown) {
      const execErr = error as {
        stdout?: Buffer | string;
        stderr?: Buffer | string;
        status?: number;
        message?: string;
      };
      const duration = Date.now() - startTime;
      this.stats.failedExecutions++;
      this.updateAvgDuration(duration);

      return {
        stdout: execErr.stdout?.toString().trim() ?? '',
        stderr: execErr.stderr?.toString().trim() ?? execErr.message ?? '',
        exitCode: execErr.status ?? -1,
        duration,
        command,
      };
    }
  }

  async executeBundleMCP(
    toolName: string,
    args: Record<string, unknown>,
    options?: Partial<CliRunnerOptions>
  ): Promise<CliExecutionResult> {
    const argsJson = JSON.stringify(args);
    const command = `bun run mcp ${toolName} --args '${argsJson}'`;
    return this.execute(command, options);
  }

  spawnProcess(
    id: string,
    command: string,
    args: string[],
    options?: { cwd?: string; env?: Record<string, string> }
  ): ChildProcess {
    const proc = spawn(command, args, {
      cwd: options?.cwd ?? this.options.cwd,
      env: { ...configManager.envSnapshot(), ...options?.env },
      shell: this.options.shell,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.activeProcesses.set(id, proc);

    proc.on('exit', () => {
      this.activeProcesses.delete(id);
    });

    return proc;
  }

  async executeWithRetry(
    command: string,
    maxRetries: number = 3,
    options?: Partial<CliRunnerOptions>
  ): Promise<CliExecutionResult> {
    let lastError: CliExecutionResult | null = null;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
      }

      const result = await this.execute(command, options);

      if (result.exitCode === 0) {
        return result;
      }

      lastError = result;
    }

    return lastError!;
  }

  async executeWithTimeout(
    command: string,
    timeoutMs: number,
    options?: Partial<CliRunnerOptions>
  ): Promise<CliExecutionResult> {
    return this.execute(command, { ...options, timeout: timeoutMs });
  }

  async killProcess(id: string): Promise<boolean> {
    const proc = this.activeProcesses.get(id);
    if (!proc || !proc.pid) return false;

    try {
      if (process.platform === 'win32') {
        // 阻塞源收敛（2026-10-04，台账 V-2）：`taskkill` 由 `execSync` 改异步，避免进程清理同步阻塞事件循环
        await execAsync(`taskkill /PID ${proc.pid} /F /T`);
      } else {
        process.kill(-proc.pid, 'SIGTERM');
      }
      this.activeProcesses.delete(id);
      return true;
    } catch {
      return false;
    }
  }

  async killAllProcesses(): Promise<void> {
    for (const id of this.activeProcesses.keys()) {
      await this.killProcess(id);
    }
  }

  getActiveProcessCount(): number {
    return this.activeProcesses.size;
  }

  getStats(): CliExecutionStats {
    return { ...this.stats };
  }

  setCwd(cwd: string): void {
    this.options.cwd = cwd;
  }

  private updateAvgDuration(duration: number): void {
    const total = this.stats.totalExecutions;
    this.stats.totalDuration += duration;
    this.stats.avgDuration = total > 0 ? this.stats.totalDuration / total : 0;
  }
}

export function createCliRunner(options?: CliRunnerOptions): CliRunner {
  return new CliRunner(options);
}
