// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Phase 1.4：工作树环境配置（`.liri/environments/worktree.json`）与 setup/cleanup 执行。
 *
 * 选 JSON 而非 TOML：复用 Node 原生解析、零新增依赖；配置可提交共享。
 * 安全口径：调用方必须显式传 `trusted=true` 才执行脚本；脚本在 worktreePath 内运行，
 * 注入 LIRI_WORKTREE_PATH / LIRI_WORKTREE_PHASE，带超时与输出上限。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import {
  resolveDataDir,
  WORKSPACE_CONFIG_DIR_NAME,
} from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';
// #2577：脚本 spawn 环境与 BashTool 同口径 —— 敏感 env 单一事实源在 infra/security
import { sanitizeCallerEnv, stripSensitiveEnv } from '@openliri/infra/security';
import { readUtilEnvSnapshot } from '@openliri/infra/utils/envAccess';

const logger = getLogger('workspaces:environment');

export type WorktreeEnvironmentCommand =
  | string
  | { posix?: string; windows?: string };

export interface WorktreeEnvironmentConfig {
  setup?: WorktreeEnvironmentCommand;
  cleanup?: WorktreeEnvironmentCommand;
  /** 命名动作（按需手动执行；不自动运行） */
  actions?: Record<string, WorktreeEnvironmentCommand>;
  /** 永久保留标记：true 时拒绝清理任何工作树 */
  retainWorktrees?: boolean;
  /** 单个脚本超时（毫秒），默认 300000 */
  timeoutMs?: number;
}

export type WorktreeEnvironmentPhase = 'setup' | 'cleanup';

export interface WorktreeEnvironmentLastRun {
  worktreePath: string;
  phase: WorktreeEnvironmentPhase | 'action';
  action?: string;
  ok: boolean;
  reason?: WorktreeEnvironmentRunResult['reason'];
  exitCode?: number | null;
  timedOut?: boolean;
  finishedAt: number;
}

export interface WorktreeEnvironmentRunResult {
  ran: boolean;
  ok: boolean;
  reason?:
    | 'no_config'
    | 'no_script'
    | 'no_action'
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
  let actions: Record<string, WorktreeEnvironmentCommand> | undefined;
  if (parsed.actions !== undefined) {
    if (!isPlainRecord(parsed.actions)) {
      throw new Error('actions 必须是对象');
    }
    actions = {};
    for (const [key, value] of Object.entries(parsed.actions)) {
      if (!/^[A-Za-z0-9_-]+$/.test(key)) {
        throw new Error(`actions 名称不合法: ${key}`);
      }
      const command = validateCommand(value, `actions.${key}`);
      if (command !== undefined) actions[key] = command;
    }
  }
  let retainWorktrees: boolean | undefined;
  if (parsed.retainWorktrees !== undefined) {
    if (typeof parsed.retainWorktrees !== 'boolean') {
      throw new Error('retainWorktrees 必须是布尔值');
    }
    retainWorktrees = parsed.retainWorktrees;
  }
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
    ...(actions !== undefined ? { actions } : {}),
    ...(retainWorktrees !== undefined ? { retainWorktrees } : {}),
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
    const { securityIntegrationService } =
      await import('@openliri/infra/security/SecurityIntegration');
    const level =
      securityIntegrationService.getTrustLevelForPath(workspaceRoot);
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

/** 解析命名 actions 中的动作命令（未登记/空命令返回 null） */
export function resolveWorktreeEnvironmentAction(
  config: WorktreeEnvironmentConfig,
  action: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  const actions = config.actions;
  if (!actions || !Object.hasOwn(actions, action)) return null;
  const command = actions[action];
  if (command === undefined) return null;
  return resolveWorktreeEnvironmentCommand(command, platform);
}

const WORKTREE_LAST_RUN_MAX_ENTRIES = 20;

/** 运行时 last-run 状态落在应用数据目录，避免污染仓库工作树 */
export function resolveWorktreeEnvironmentLastRunPath(
  workspaceRoot: string
): string {
  const normalized = resolve(workspaceRoot);
  const key =
    process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  const hash = createHash('sha1').update(key).digest('hex');
  return join(
    resolveDataDir(),
    'worktree-environments',
    `${hash}.last-run.json`
  );
}

function legacyLastRunFilePath(workspaceRoot: string): string {
  return join(
    workspaceRoot,
    WORKSPACE_CONFIG_DIR_NAME,
    'environments',
    'last-run.json'
  );
}

function parseLastRunRecord(raw: unknown): WorktreeEnvironmentLastRun | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.phase !== 'string' || typeof raw.ok !== 'boolean') {
    return null;
  }
  if (
    raw.phase !== 'setup' &&
    raw.phase !== 'cleanup' &&
    raw.phase !== 'action'
  ) {
    return null;
  }
  return {
    worktreePath: typeof raw.worktreePath === 'string' ? raw.worktreePath : '',
    phase: raw.phase,
    ...(typeof raw.action === 'string' ? { action: raw.action } : {}),
    ok: raw.ok,
    ...(typeof raw.reason === 'string'
      ? { reason: raw.reason as WorktreeEnvironmentRunResult['reason'] }
      : {}),
    ...(typeof raw.exitCode === 'number' || raw.exitCode === null
      ? { exitCode: raw.exitCode }
      : {}),
    ...(typeof raw.timedOut === 'boolean' ? { timedOut: raw.timedOut } : {}),
    finishedAt:
      typeof raw.finishedAt === 'number' ? raw.finishedAt : Date.now(),
  };
}

function readLastRunMap(
  workspaceRoot: string
): Map<string, WorktreeEnvironmentLastRun> {
  const dataPath = resolveWorktreeEnvironmentLastRunPath(workspaceRoot);
  const path = existsSync(dataPath)
    ? dataPath
    : legacyLastRunFilePath(workspaceRoot);
  const map = new Map<string, WorktreeEnvironmentLastRun>();
  if (!existsSync(path)) return map;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as unknown;
    if (!isPlainRecord(parsed)) return map;
    if (parsed.version === 2 && isPlainRecord(parsed.byWorktree)) {
      for (const [key, value] of Object.entries(parsed.byWorktree)) {
        const record = parseLastRunRecord(value);
        if (record) map.set(record.worktreePath || key, record);
      }
      return map;
    }
    // 兼容旧单条对象格式
    const single = parseLastRunRecord(parsed);
    if (single) map.set(single.worktreePath, single);
    return map;
  } catch {
    // @ignore-catch — 损坏的 last-run.json 按无记录处理
    return map;
  }
}

/** 记录最近一次环境脚本执行结果（仅 ran=true 时写入；失败不阻断执行结果返回） */
function persistWorktreeEnvironmentLastRun(
  workspaceRoot: string,
  record: WorktreeEnvironmentLastRun
): void {
  try {
    const map = readLastRunMap(workspaceRoot);
    map.set(record.worktreePath, record);
    if (map.size > WORKTREE_LAST_RUN_MAX_ENTRIES) {
      const kept = [...map.entries()]
        .sort((a, b) => b[1].finishedAt - a[1].finishedAt)
        .slice(0, WORKTREE_LAST_RUN_MAX_ENTRIES);
      map.clear();
      for (const [key, value] of kept) map.set(key, value);
    }
    const dataPath = resolveWorktreeEnvironmentLastRunPath(workspaceRoot);
    mkdirSync(dirname(dataPath), { recursive: true });
    writeFileSync(
      dataPath,
      JSON.stringify(
        { version: 2, byWorktree: Object.fromEntries(map) },
        null,
        2
      ),
      'utf-8'
    );
  } catch (error) {
    // @ignore-catch — 记录执行摘要失败不改变脚本退出结果
    logger.warn('写入 worktree 环境最近执行结果失败', {
      workspaceRoot,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** 读取全部工作树最近执行结果（按 finishedAt 降序） */
export function loadWorktreeEnvironmentLastRuns(
  workspaceRoot: string
): WorktreeEnvironmentLastRun[] {
  return [...readLastRunMap(workspaceRoot).values()].sort(
    (a, b) => b.finishedAt - a.finishedAt
  );
}

/** 读取最近一次环境脚本执行结果；指定 worktreePath 时按工作树读取 */
export function loadWorktreeEnvironmentLastRun(
  workspaceRoot: string,
  worktreePath?: string
): WorktreeEnvironmentLastRun | null {
  if (worktreePath !== undefined) {
    return readLastRunMap(workspaceRoot).get(worktreePath) ?? null;
  }
  const all = loadWorktreeEnvironmentLastRuns(workspaceRoot);
  return all[0] ?? null;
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

  const result = await executeWorktreeScript({
    workspaceRoot: options.workspaceRoot,
    worktreePath: options.worktreePath,
    envPhase: options.phase,
    script,
    timeoutMs:
      options.timeoutMs ?? config.timeoutMs ?? WORKTREE_ENV_DEFAULT_TIMEOUT_MS,
    ...(options.env ? { env: options.env } : {}),
  });
  if (result.ran) {
    persistWorktreeEnvironmentLastRun(options.workspaceRoot, {
      worktreePath: options.worktreePath,
      phase: options.phase,
      ok: result.ok,
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
      ...(result.timedOut !== undefined ? { timedOut: result.timedOut } : {}),
      finishedAt: Date.now(),
    });
  }
  return result;
}

/**
 * 执行命名 action（不自动运行；受信工作区才执行）。
 */
export async function runWorktreeEnvironmentAction(options: {
  workspaceRoot: string;
  worktreePath: string;
  action: string;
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
  if (!config.actions || !Object.hasOwn(config.actions, options.action)) {
    return { ran: false, ok: true, reason: 'no_action' };
  }
  const script = resolveWorktreeEnvironmentAction(config, options.action);
  if (!script) {
    return { ran: false, ok: true, reason: 'no_script' };
  }
  if (!options.trusted) {
    logger.info('工作区未受信，跳过 worktree 环境动作', {
      workspaceRoot: options.workspaceRoot,
      action: options.action,
    });
    return { ran: false, ok: true, reason: 'untrusted', script };
  }
  const result = await executeWorktreeScript({
    workspaceRoot: options.workspaceRoot,
    worktreePath: options.worktreePath,
    envPhase: 'action',
    envAction: options.action,
    script,
    timeoutMs:
      options.timeoutMs ?? config.timeoutMs ?? WORKTREE_ENV_DEFAULT_TIMEOUT_MS,
    ...(options.env ? { env: options.env } : {}),
  });
  if (result.ran) {
    persistWorktreeEnvironmentLastRun(options.workspaceRoot, {
      worktreePath: options.worktreePath,
      phase: 'action',
      action: options.action,
      ok: result.ok,
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
      ...(result.timedOut !== undefined ? { timedOut: result.timedOut } : {}),
      finishedAt: Date.now(),
    });
  }
  return result;
}

/**
 * 构造 worktree 脚本的 spawn 环境（#2577）。
 *
 * `<workspace>/.liri/environments/worktree.json` 随仓库提交 ⇒ 其中的 `env` 与
 * `process.env` 一样**不可信**：受信工作区不等于脚本可信。因此：
 * - 父进程敏感键（`*_API_KEY` / `*TOKEN*` / `*SECRET*` / 云凭据 …）统一剥离；
 * - 仓库配置的 `env` 再走 `sanitizeCallerEnv`（敏感键 + `PATH`/`NODE_OPTIONS` 等
 *   执行控制键），避免"命令文本不变但执行语义被改"；
 * - 最后注入脚本需要的 `LIRI_WORKTREE_*` 元数据。
 *
 * 与 BashTool 的 spawn 环境口径同源（`@openliri/infra/security` 单一事实源）。
 * `stripped` 供调用方留痕，不静默丢弃（CS03-002）。
 */
export function buildWorktreeScriptEnv(params: {
  worktreePath: string;
  envPhase: string;
  envAction?: string;
  env?: NodeJS.ProcessEnv;
  baseEnv?: NodeJS.ProcessEnv;
}): { env: NodeJS.ProcessEnv; stripped: string[] } {
  const { env: callerEnv, stripped } = sanitizeCallerEnv(params.env ?? {});
  return {
    env: {
      ...stripSensitiveEnv(params.baseEnv ?? readUtilEnvSnapshot()),
      ...callerEnv,
      LIRI_WORKTREE_PATH: params.worktreePath,
      LIRI_WORKTREE_PHASE: params.envPhase,
      ...(params.envAction ? { LIRI_WORKTREE_ACTION: params.envAction } : {}),
    },
    stripped,
  };
}

async function executeWorktreeScript(params: {
  workspaceRoot: string;
  worktreePath: string;
  envPhase: string;
  envAction?: string;
  script: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
}): Promise<WorktreeEnvironmentRunResult> {
  const { script } = params;
  const { env: scriptEnv, stripped } = buildWorktreeScriptEnv(params);
  if (stripped.length > 0) {
    // #2577：仓库配置里的受保护键被剥离时必须留痕
    logger.warn('worktree 脚本 env 含受保护键，已剥离', {
      phase: params.envPhase,
      ...(params.envAction ? { action: params.envAction } : {}),
      stripped,
    });
  }
  logger.info('执行 worktree 环境脚本', {
    workspaceRoot: params.workspaceRoot,
    worktreePath: params.worktreePath,
    phase: params.envPhase,
    ...(params.envAction ? { action: params.envAction } : {}),
    timeoutMs: params.timeoutMs,
  });
  return new Promise<WorktreeEnvironmentRunResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    const child = spawn(script, {
      cwd: params.worktreePath,
      shell: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: scriptEnv,
      detached: process.platform !== 'win32',
    });
    const finish = (result: WorktreeEnvironmentRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      // #2578：超时按进程树强杀并立即收尾，不等待孙进程/管道 close
      try {
        if (process.platform === 'win32' && child.pid) {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          }).on('error', () => {});
        } else {
          try {
            process.kill(-child.pid!, 'SIGKILL');
          } catch {
            child.kill('SIGKILL');
          }
        }
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
      finish({
        ran: true,
        ok: false,
        reason: 'timeout',
        exitCode: null as unknown as number,
        script,
        stdout,
        stderr,
        timedOut: true,
      });
    }, params.timeoutMs);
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
        ...(timedOut
          ? { reason: 'timeout' as const }
          : ok
            ? {}
            : { reason: 'script_failed' as const }),
        exitCode: code,
        script,
        stdout,
        stderr,
        timedOut,
      });
    });
  });
}
