/** 嵌入 DSH 运行时子进程监督：启动、就绪解析、日志脱敏、进程树停止。 */

import { LOOPBACK_HOST } from '@openliri/infra/constants';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';

import { createDshEnv } from './dshCli';
import { DshCompatError } from './errors';
import { terminateProcessTree } from './processControl';
import type { DshRuntimePaths } from './runtimePaths';
import { StateMachine } from '@openliri/infra/state/engine/StateMachine';
import { StateMachineRegistry } from '@openliri/infra/state/engine/StateMachineRegistry';
import type { TransitionRules } from '@openliri/infra/state/engine/types';

export type DshRuntimeStatus =
  | 'stopped'
  | 'starting'
  | 'running'
  | 'stopping'
  | 'failed';

/** DSH 运行时监督状态转移规则表（唯一转移事实源，2027-01-02 迁移） */
export const DSH_RUNTIME_TRANSITIONS: TransitionRules<DshRuntimeStatus> = {
  stopped: ['starting', 'failed', 'stopping'],
  starting: ['running', 'failed', 'stopped', 'stopping'],
  running: ['stopping', 'failed', 'stopped'],
  stopping: ['stopped', 'failed', 'starting'],
  failed: ['starting', 'stopped', 'failed', 'stopping'],
};

let dshRuntimeSupervisorSeq = 0;

export interface DshRuntimeLogEntry {
  at: number;
  stream: 'stdout' | 'stderr' | 'system';
  line: string;
}

export interface DshRuntimeConnectInfo {
  baseUrl: string;
  url: string;
  token: string;
  port: number;
  profileName: string;
}

export interface DshRuntimeSupervisorOptions {
  paths: DshRuntimePaths;
  workspaceRoot?: string;
  host?: string;
  port?: number;
  /** 传给 DSH CLI 的 `--patch <file>` 覆盖层（按顺序附加在 profile 层之后）。 */
  patches?: string[];
  startupTimeoutMs?: number;
  stopTimeoutMs?: number;
  maxLogLines?: number;
  env?: Record<string, string | undefined>;
  onLog?: (entry: DshRuntimeLogEntry) => void;
}

export interface DshRuntimeState {
  status: DshRuntimeStatus;
  baseUrl: string | null;
  url: string | null;
  lastError: string | null;
  logs: DshRuntimeLogEntry[];
}

const READY_PATTERN = /dsh web:\s*(https?:\/\/\S+)/u;
const SECRET_QUERY_PATTERN = /token=[^&\s"'<>]+/giu;

/** 从 DSH web 启动输出解析就绪 URL。 */
export function parseDshWebReadyUrl(line: string): string | null {
  const match = READY_PATTERN.exec(line);
  return match ? match[1]! : null;
}

/** 脱敏文本中的所有 `token=...` 查询参数值。 */
export function redactSecrets(text: string): string {
  return text.replace(SECRET_QUERY_PATTERN, 'token=[redacted]');
}

function parseConnectInfo(
  url: string,
  profileName: string
): DshRuntimeConnectInfo | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const token = parsed.searchParams.get('token') ?? '';
  if (!token) return null;
  const defaultPort = parsed.protocol === 'https:' ? 443 : 80;
  return {
    baseUrl: parsed.origin,
    url,
    token,
    port: parsed.port ? Number(parsed.port) : defaultPort,
    profileName,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class DshRuntimeSupervisor {
  private readonly paths: DshRuntimePaths;
  private readonly workspaceRoot: string;
  private readonly host: string;
  private readonly port: number;
  private readonly patches: string[];
  private readonly startupTimeoutMs: number;
  private readonly stopTimeoutMs: number;
  private readonly maxLogLines: number;
  private readonly env: Record<string, string | undefined>;
  private readonly onLog?: (entry: DshRuntimeLogEntry) => void;

  private child: ChildProcess | null = null;
  private readonly machine: StateMachine<DshRuntimeStatus>;
  private readonly registryId: string;
  private connectInfo: DshRuntimeConnectInfo | null = null;
  private logs: DshRuntimeLogEntry[] = [];
  private lastError: string | null = null;
  private starting: Promise<DshRuntimeConnectInfo> | null = null;
  private expectedExit = false;

  constructor(options: DshRuntimeSupervisorOptions) {
    this.paths = options.paths;
    this.workspaceRoot = options.workspaceRoot ?? process.cwd();
    this.host = options.host ?? LOOPBACK_HOST;
    this.port = options.port ?? 0;
    this.patches = options.patches ? [...options.patches] : [];
    this.startupTimeoutMs = options.startupTimeoutMs ?? 60000;
    this.stopTimeoutMs = options.stopTimeoutMs ?? 5000;
    this.maxLogLines = options.maxLogLines ?? 500;
    this.env = options.env ?? process.env;
    this.onLog = options.onLog;
    this.registryId = `dsh:runtime:${++dshRuntimeSupervisorSeq}`;
    this.machine = new StateMachine<DshRuntimeStatus>({
      initialState: 'stopped',
      rules: DSH_RUNTIME_TRANSITIONS,
      contextId: this.registryId,
      criticalStates: ['failed'],
    });
    StateMachineRegistry.getInstance().register(
      this.registryId,
      this.machine as unknown as StateMachine<string>
    );
  }

  /** 获取状态机实例（R09-002：注册到 StateMachineRegistry） */
  getStateMachine(): StateMachine<DshRuntimeStatus> {
    const registry = StateMachineRegistry.getInstance();
    if (
      registry.find(this.registryId) !==
      (this.machine as unknown as StateMachine<string>)
    ) {
      registry.register(
        this.registryId,
        this.machine as unknown as StateMachine<string>
      );
    }
    return this.machine;
  }

  private get status(): DshRuntimeStatus {
    return this.getStateMachine().getState();
  }

  private set status(next: DshRuntimeStatus) {
    this.getStateMachine().transition(next, 'runtime-status');
  }

  async start(): Promise<DshRuntimeConnectInfo> {
    if (this.status === 'running' && this.connectInfo) {
      return { ...this.connectInfo };
    }
    if (this.starting) return this.starting;
    const promise = this.startInternal();
    this.starting = promise;
    try {
      return await promise;
    } finally {
      if (this.starting === promise) this.starting = null;
    }
  }

  private failStartup(error: DshCompatError): never {
    this.status = 'failed';
    this.lastError = redactSecrets(error.message);
    this.connectInfo = null;
    throw error;
  }

  private appendLog(
    stream: DshRuntimeLogEntry['stream'],
    rawLine: string
  ): void {
    const entry: DshRuntimeLogEntry = {
      at: Date.now(),
      stream,
      line: redactSecrets(rawLine),
    };
    this.logs.push(entry);
    if (this.logs.length > this.maxLogLines) {
      this.logs.splice(0, this.logs.length - this.maxLogLines);
    }
    try {
      this.onLog?.(entry);
    } catch {
      // 监听方异常不影响运行时监督
    }
  }

  private startInternal(): Promise<DshRuntimeConnectInfo> {
    this.lastError = null;
    this.logs = [];
    this.connectInfo = null;
    this.expectedExit = false;

    if (!existsSync(this.paths.nodeBin)) {
      return Promise.reject(
        this.toStartupFailure(
          'RUNTIME_MISSING',
          `托管 Node 可执行文件缺失：${this.paths.nodeBin}`
        )
      );
    }
    if (!existsSync(this.paths.dshBin)) {
      return Promise.reject(
        this.toStartupFailure(
          'RUNTIME_MISSING',
          `托管 DSH 运行时缺失：${this.paths.dshBin}`
        )
      );
    }

    this.status = 'starting';
    return new Promise<DshRuntimeConnectInfo>((resolve, reject) => {
      let settled = false;
      let stdoutBuffer = '';
      let stderrBuffer = '';
      let timer: ReturnType<typeof setTimeout> | null = null;

      const rejectStartup = (error: DshCompatError): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        this.status = 'failed';
        this.lastError = redactSecrets(error.message);
        this.connectInfo = null;
        reject(error);
      };

      let child: ChildProcess;
      try {
        child = spawn(
          this.paths.nodeBin,
          [
            this.paths.dshBin,
            '--profile',
            this.paths.profileName,
            ...this.patches.flatMap((patch) => ['--patch', patch]),
            '--no-open',
            '--host',
            this.host,
            '--port',
            String(this.port),
          ],
          {
            cwd: this.workspaceRoot,
            env: createDshEnv(this.paths, this.env),
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            detached: process.platform !== 'win32',
          }
        );
      } catch (error) {
        rejectStartup(
          new DshCompatError(
            'STARTUP_FAILED',
            `无法启动 DSH 运行时：${errorMessage(error)}`,
            { cause: error }
          )
        );
        return;
      }
      this.child = child;

      timer = setTimeout(() => {
        if (child.pid) {
          void terminateProcessTree(child.pid, 'force');
        }
        rejectStartup(
          new DshCompatError(
            'STARTUP_TIMEOUT',
            `DSH 运行时启动超时（${this.startupTimeoutMs}ms）`
          )
        );
      }, this.startupTimeoutMs);

      const handleLine = (stream: 'stdout' | 'stderr', line: string): void => {
        if (!line.trim()) return;
        this.appendLog(stream, line);
        if (stream !== 'stdout' || this.connectInfo) return;
        const url = parseDshWebReadyUrl(line);
        if (!url) return;
        const info = parseConnectInfo(url, this.paths.profileName);
        if (!info) return;
        this.connectInfo = info;
        this.status = 'running';
        if (!settled) {
          settled = true;
          if (timer) clearTimeout(timer);
          resolve({ ...info });
        }
      };

      const handleChunk = (
        stream: 'stdout' | 'stderr',
        chunk: Buffer
      ): void => {
        const combined =
          (stream === 'stdout' ? stdoutBuffer : stderrBuffer) +
          chunk.toString('utf8');
        const lines = combined.split(/\r?\n/u);
        const rest = lines.pop() ?? '';
        if (stream === 'stdout') stdoutBuffer = rest;
        else stderrBuffer = rest;
        for (const line of lines) handleLine(stream, line);
      };

      child.stdout?.on('data', (chunk: Buffer) => handleChunk('stdout', chunk));
      child.stderr?.on('data', (chunk: Buffer) => handleChunk('stderr', chunk));

      child.on('error', (error: unknown) => {
        this.appendLog('system', `进程错误：${errorMessage(error)}`);
        rejectStartup(
          new DshCompatError(
            'STARTUP_FAILED',
            `DSH 运行时启动失败：${errorMessage(error)}`,
            { cause: error }
          )
        );
      });

      child.on('close', (code, signal) => {
        if (stdoutBuffer) handleLine('stdout', stdoutBuffer);
        if (stderrBuffer) handleLine('stderr', stderrBuffer);
        stdoutBuffer = '';
        stderrBuffer = '';
        this.child = null;
        this.connectInfo = null;
        if (!settled) {
          rejectStartup(
            new DshCompatError(
              'STARTUP_FAILED',
              `DSH 运行时在就绪前退出（code=${String(code)}, signal=${String(signal)}）`
            )
          );
          return;
        }
        if (this.expectedExit) {
          this.status = 'stopped';
        } else {
          this.status = 'failed';
          this.lastError = `DSH 运行时异常退出（code=${String(code)}, signal=${String(signal)}）`;
        }
      });
    });
  }

  private toStartupFailure(
    code: 'RUNTIME_MISSING',
    message: string
  ): DshCompatError {
    this.status = 'failed';
    this.lastError = redactSecrets(message);
    this.connectInfo = null;
    return new DshCompatError(code, message);
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) {
      if (this.status !== 'failed') this.status = 'stopped';
      this.connectInfo = null;
      return;
    }
    this.expectedExit = true;
    this.status = 'stopping';
    const pid = child.pid;

    const exited = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      child.once('close', () => resolve());
    });

    if (pid) await terminateProcessTree(pid, 'graceful');

    const timeout = new Promise<'timeout'>((resolveTimeout) => {
      const handle = setTimeout(
        () => resolveTimeout('timeout'),
        this.stopTimeoutMs
      );
      void exited.then(() => clearTimeout(handle));
    });
    const outcome = await Promise.race([
      exited.then(() => 'exited' as const),
      timeout,
    ]);
    if (outcome === 'timeout' && pid) {
      await terminateProcessTree(pid, 'force');
      await Promise.race([
        exited,
        new Promise<void>((resolveTimeout) => setTimeout(resolveTimeout, 200)),
      ]);
    }
    this.child = null;
    this.connectInfo = null;
    this.status = 'stopped';
  }

  getConnectInfo(): DshRuntimeConnectInfo | null {
    return this.connectInfo ? { ...this.connectInfo } : null;
  }

  getLogs(): DshRuntimeLogEntry[] {
    return this.logs.map((entry) => ({ ...entry }));
  }

  getState(): DshRuntimeState {
    return {
      status: this.status,
      baseUrl: this.connectInfo?.baseUrl ?? null,
      url: this.connectInfo ? redactSecrets(this.connectInfo.url) : null,
      lastError: this.lastError,
      logs: this.getLogs(),
    };
  }
}
