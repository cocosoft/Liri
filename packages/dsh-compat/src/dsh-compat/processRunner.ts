/** 通用子进程执行器（一次跑完收集输出；带超时与进程树终止）。 */

import { spawn } from 'node:child_process';

import { DshCompatError } from './errors';
import { terminateProcessTree } from './processControl';
import { readUtilEnvSnapshot } from '@openliri/infra/utils/envAccess';

export interface ProcessRunRequest {
  command: string;
  args: string[];
  env?: Record<string, string | undefined>;
  cwd?: string;
  timeoutMs?: number;
}

export interface ProcessRunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export type ProcessRunner = (
  request: ProcessRunRequest
) => Promise<ProcessRunResult>;

export const defaultProcessRunner: ProcessRunner = (
  request: ProcessRunRequest
): Promise<ProcessRunResult> =>
  new Promise((resolve, reject) => {
    const child = spawn(request.command, request.args, {
      cwd: request.cwd,
      env: (request.env ?? readUtilEnvSnapshot()) as NodeJS.ProcessEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let timedOut = false;

    const timer =
      request.timeoutMs && request.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            if (child.pid) {
              void terminateProcessTree(child.pid, 'force');
            }
          }, request.timeoutMs)
        : null;

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutChunks.push(Buffer.from(chunk));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrChunks.push(Buffer.from(chunk));
    });

    child.on('error', (error: unknown) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(
        new DshCompatError('CLI_FAILED', `进程启动失败：${request.command}`, {
          cause: error,
        })
      );
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const result: ProcessRunResult = {
        exitCode: code,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      };
      if (timedOut) {
        reject(
          new DshCompatError('CLI_FAILED', `进程执行超时：${request.command}`, {
            cause: result,
          })
        );
        return;
      }
      resolve(result);
    });
  });
