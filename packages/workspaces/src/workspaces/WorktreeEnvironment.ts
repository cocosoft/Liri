// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Phase 1.4：工作树环境配置（`.liri/environments/worktree.json`）与 setup/cleanup 执行。
 *
 * 选 JSON 而非 TOML：复用 Node 原生解析、零新增依赖；配置可提交共享。
 * 安全口径：调用方必须显式传 `trusted=true` 才执行脚本；脚本在 worktreePath 内运行，
 * 注入 LIRI_WORKTREE_PATH / LIRI_WORKTREE_PHASE，带超时与输出上限。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { WORKSPACE_CONFIG_DIR_NAME } from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('workspaces:environment');

export type WorktreeEnvironmentCommand =
  | string
  | { posix?: string; windows?: string };

export interface WorktreeEnvironmentConfig {
  setup?: WorktreeEnvironmentCommand;
  cleanup?: WorktreeEnvironmentCommand;
  /** 单个脚本超时（毫秒），默认 300000 */
  timeoutMs?: number;
}

export type WorktreeEnvironmentPhase = 'setup' | 'cleanup';

export interface WorktreeEnvironmentRunResult {
  ran: boolean;
  ok: boolean;
  reason?:
    | 'no_config'
    | 'no_script'
    | 'untrusted'
    | 'invalid_config'
    | 'script_failed'
    | 'timeout';
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
  error?: string;
  script?: string;
  timedOut?: boolean;
}

const WORKTREE_ENV_DEFAULT_TIMEOUT_MS = 300_000;
const MAX_OUTPUT_CHARS = 64 * 1024;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateCommand(
  value: unknown,
  field: string
): WorktreeEnvironmentCommand | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string') return value;
  if (!isPlainRecord(value)) {
    throw new Error(`${field} 必须是字符串或 {posix,windows} 对象`);
  }
  for (const key of ['posix', 'windows'] as const) {
    const v = value[key];
    if (v !== undefined && typeof v !== 'string') {
      throw new Error(`${field}.${key} 必须是字符串`);
    }
  }
  return {
    ...(typeof value.posix === 'string' ? { posix: value.posix } : {}),
    ...(typeof value.windows === 'string' ? { windows: value.windows } : {}),
  };
}

/** 读取工作区工作树环境配置；不存在返回 null；非法配置 fail-loud 抛错 */
export function loadWorktreeEnvironment(
  workspaceRoot: string
): WorktreeEnvironmentConfig | null {
  const configPath = join(
    workspaceRoot,
    WORKSPACE_CONFIG_DIR_NAME,
    'environments',
    'worktree.json'
  );
  if (!existsSync(configPath)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf-8'));
  } catch (error) {
    throw new Error(
      `工作树环境配置 JSON 解析失败 (${configPath}): ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
  if (!isPlainRecord(parsed)) {
    throw new Error(`工作树环境配置必须是对象: ${configPath}`);
  }
  const setup = validateCommand(parsed.setup, 'setup');
  const cleanup = validateCommand(parsed.cleanup, 'cleanup');
  let timeoutMs: number | undefined;
  if (parsed.timeoutMs !== undefined) {
    if (
      typeof parsed.timeoutMs !== 'number' ||
      !Number.isFinite(parsed.timeoutMs) ||
      parsed.timeoutMs <= 0
    ) {
      throw new Error('timeoutMs 必须是正数');
    }
    timeoutMs = parsed.timeoutMs;
  }
  return {
    ...(setup !== undefined ? { setup } : {}),
    ...(cleanup !== undefined ? { cleanup } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

/**
 * 工作区是否受信（trustLevel=work/development）。未受信/查询失败一律 false（fail-closed）。
 */
export async function isWorktreeEnvironmentTrusted(
  workspaceRoot: string
): Promise<boolean> {
  try {
    const { securityIntegrationService } = await import(
      '@openliri/infra/security/SecurityIntegration'
    );
    const level = securityIntegrationService.getTrustLevelForPath(workspaceRoot);
    return level === 'work' || level === 'development';
  } catch {
    // @ignore-catch — 信任查询失败按未受信处理（不自动执行脚本）
    return false;
  }
}

/** 按当前/指定平台解析命令文本；空命令视为未配置 */
export function resolveWorktreeEnvironmentCommand(
  command: WorktreeEnvironmentCommand | undefined,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (command === undefined) return null;
  const raw =
    typeof command === 'string'
      ? command
      : platform === 'win32'
        ? (command.windows ?? command.posix)
        : (command.posix ?? command.windows);
  const trimmed = raw?.trim();
  return trimmed ? trimmed : null;
}

function appendBounded(target: string, chunk: string): string {
  if (target.length >= MAX_OUTPUT_CHARS) return target;
  const remaining = MAX_OUTPUT_CHARS - target.length;
  if (chunk.length <= remaining) return target + chunk;
  return target + chunk.slice(0, remaining) + '\n...(truncated)';
}

/**
 * 执行 setup/cleanup 阶段脚本。
 *
 * @param options.trusted 仅 true 才真正执行（未受信工作区返回 reason='untrusted'）
 */
export async function runWorktreeEnvironmentPhase(options: {
  workspaceRoot: string;
  worktreePath: string;
  phase: WorktreeEnvironmentPhase;
  trusted: boolean;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}): Promise<WorktreeEnvironmentRunResult> {
  let config: WorktreeEnvironmentConfig | null;
  try {
    config = loadWorktreeEnvironment(options.workspaceRoot);
  } catch (error) {
    return {
      ran: false,
      ok: false,
      reason: 'invalid_config',
      error: error instanceof Error ? error.message : String(error),
    };
  }
  if (!config) {
    return { ran: false, ok: true, reason: 'no_config' };
  }
  const script = resolveWorktreeEnvironmentCommand(config[options.phase]);
  if (!script) {
    return { ran: false, ok: true, reason: 'no_script' };
  }
  if (!options.trusted) {
    logger.info('工作区未受信，跳过 worktree 环境脚本', {
      workspaceRoot: options.workspaceRoot,
      phase: options.phase,
    });
    return { ran: false, ok: true, reason: 'untrusted', script };
  }

  const timeoutMs = options.timeoutMs ?? config.timeoutMs ?? WORKTREE_ENV_DEFAULT_TIMEOUT_MS;
  logger.info('执行 worktree 环境脚本', {
    workspaceRoot: options.workspaceRoot,
    worktreePath: options.worktreePath,
    phase: options.phase,
    timeoutMs,
  });

  return new Promise<WorktreeEnvironmentRunResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    const child = spawn(script, {
      cwd: options.worktreePath,
      shell: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ...options.env,
        LIRI_WORKTREE_PATH: options.worktreePath,
        LIRI_WORKTREE_PHASE: options.phase,
      },
    });
    const finish = (result: WorktreeEnvironmentRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // @ignore-catch — 超时强杀失败仍由 close/error 收尾
      }
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => {
      stdout = appendBounded(stdout, String(chunk));
    });
    child.stderr?.on('data', (chunk) => {
      stderr = appendBounded(stderr, String(chunk));
    });
    child.on('error', (error) => {
      finish({
        ran: true,
        ok: false,
        reason: 'script_failed',
        error: String(error),
        script,
        stdout,
        stderr,
      });
    });
    child.on('close', (code) => {
      const ok = !timedOut && code === 0;
      finish({
        ran: true,
        ok,
        ...(timedOut ? { reason: 'timeout' as const } : ok ? {} : { reason: 'script_failed' as const }),
        exitCode: code,
        script,
        stdout,
        stderr,
        timedOut,
      });
    });
  });
}

