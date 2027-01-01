/**
 * shellTimeoutPolicy —— shell/code_run 命令超时的**单一事实源**（P0-3，2026-12-28 / issue #1818）
 *
 * 口径：
 * - 合入默认零行为变更：默认命令超时 60s、宿主上限 300s（与改造前 60000/300000 对齐）；
 * - 配置可放宽/收紧：`settings.shellTimeout`（`{ defaultTimeoutMs?, maxTimeoutMs? }` 或直接数字=上限），
 *   也支持 env `LIRI_SHELL_MAX_TIMEOUT_MS`（仅当 settings 未配置时）；绝对上限 24h（对齐 Freehand 1–86400s）；
 * - 工具自报超时（bash/powershell 的 `timeout`、code_run 的 `timeoutMs`）必须 ≤ 宿主上限；
 *   外层包装器有效超时 = min(工具自报 + 余量, 宿主上限)（工具自身计时器先触发并如实归因）；
 * - 错误文案统一带可行动指引：调大 timeout 或改用任务/后台工具（task_list / task_output），不要短 sleep 轮询。
 */
import { getLogger } from '@openliri/kernel/loggerFacade';
import { configManager } from './ConfigManager.js';
import {
  ABSOLUTE_SHELL_TIMEOUT_CAP_MS,
  DEFAULT_AGENT_TOOL_TIMEOUT_MS,
  DEFAULT_SHELL_COMMAND_TIMEOUT_MS,
  DEFAULT_SHELL_TIMEOUT_CAP_MS,
  MIN_SHELL_TIMEOUT_MS,
  SHELL_TIMEOUT_GRACE_MS,
  TOOL_NAME_CONSTANTS,
} from '../constants/index.js';

export {
  ABSOLUTE_SHELL_TIMEOUT_CAP_MS,
  DEFAULT_AGENT_TOOL_TIMEOUT_MS,
  DEFAULT_SHELL_COMMAND_TIMEOUT_MS,
  DEFAULT_SHELL_TIMEOUT_CAP_MS,
  SHELL_TIMEOUT_GRACE_MS,
} from '../constants/index.js';

const logger = getLogger('config:shellTimeout');

/** 配置键：`settings.shellTimeout` */
export const SHELL_TIMEOUT_SETTINGS_KEY = 'settings.shellTimeout';
/** 环境变量兜底（settings 未配置时生效） */
const SHELL_TIMEOUT_MAX_ENV = 'LIRI_SHELL_MAX_TIMEOUT_MS';

// #2935：agent 工具超时独立口径（默认与 SubAgentEngine 600s 预算对齐）
export const AGENT_TOOL_TIMEOUT_ENV = 'AGENT_TOOL_TIMEOUT_MS';
export const AGENT_TIMEOUT_SETTINGS_KEY = 'settings.agentTimeoutMs';

export interface ShellTimeoutPolicy {
  /** 未显式传 timeout 时的默认超时（ms） */
  defaultTimeoutMs: number;
  /** 宿主允许的最大超时（ms；工具校验与外层包装器共同遵守） */
  maxTimeoutMs: number;
}

const warnedInvalid = new Set<string>();

function warnInvalidOnce(raw: unknown): void {
  const rendered = String(raw);
  if (warnedInvalid.has(rendered)) return;
  warnedInvalid.add(rendered);
  logger.warn('settings.shellTimeout 取值非法/部分被忽略', { value: rendered });
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/**
 * 归一化策略配置：缺失 ⇒ 默认值；单数字 ⇒ maxTimeoutMs；对象 ⇒ 各字段；非法值告警并回落。
 * max 夹在 `[1s, 24h]`；default 夹在 `[1s, max]`。
 */
export function normalizeShellTimeoutPolicy(raw: unknown): ShellTimeoutPolicy {
  let defaultTimeoutMs = DEFAULT_SHELL_COMMAND_TIMEOUT_MS;
  let maxTimeoutMs = DEFAULT_SHELL_TIMEOUT_CAP_MS;
  if (typeof raw === 'number') {
    if (Number.isFinite(raw) && raw > 0) maxTimeoutMs = raw;
    else warnInvalidOnce(raw);
  } else if (raw && typeof raw === 'object') {
    const obj = raw as { defaultTimeoutMs?: unknown; maxTimeoutMs?: unknown };
    let sawInvalid = false;
    if (obj.maxTimeoutMs !== undefined) {
      if (
        typeof obj.maxTimeoutMs === 'number' &&
        Number.isFinite(obj.maxTimeoutMs) &&
        obj.maxTimeoutMs > 0
      ) {
        maxTimeoutMs = obj.maxTimeoutMs;
      } else {
        sawInvalid = true;
      }
    }
    if (obj.defaultTimeoutMs !== undefined) {
      if (
        typeof obj.defaultTimeoutMs === 'number' &&
        Number.isFinite(obj.defaultTimeoutMs) &&
        obj.defaultTimeoutMs > 0
      ) {
        defaultTimeoutMs = obj.defaultTimeoutMs;
      } else {
        sawInvalid = true;
      }
    }
    if (sawInvalid) warnInvalidOnce(raw);
  } else if (raw !== undefined && raw !== null) {
    warnInvalidOnce(raw);
  }
  const clampedMax = clampInt(
    maxTimeoutMs,
    MIN_SHELL_TIMEOUT_MS,
    ABSOLUTE_SHELL_TIMEOUT_CAP_MS
  );
  const clampedDefault = clampInt(
    defaultTimeoutMs,
    MIN_SHELL_TIMEOUT_MS,
    clampedMax
  );
  return { defaultTimeoutMs: clampedDefault, maxTimeoutMs: clampedMax };
}

/** 读取当前生效策略（每次现读 `ConfigManager` 内存缓存；无 IO） */
export function resolveShellTimeoutPolicy(): ShellTimeoutPolicy {
  const configured = configManager.getConfigValue(SHELL_TIMEOUT_SETTINGS_KEY);
  if (configured !== undefined && configured !== null) {
    return normalizeShellTimeoutPolicy(configured);
  }
  const envRaw = configManager.env(SHELL_TIMEOUT_MAX_ENV);
  if (envRaw) {
    const parsed = Number(envRaw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return normalizeShellTimeoutPolicy({ maxTimeoutMs: parsed });
    }
  }
  return normalizeShellTimeoutPolicy(undefined);
}

/** 工具名 → 模型可自报超时的入参名 */
const REQUESTED_TIMEOUT_ARGS: Readonly<Record<string, string>> = {
  bash: 'timeout',
  powershell: 'timeout',
  code_run: 'timeoutMs',
};

/** 是否属于「模型可自报超时」的 shell/code_run 工具 */
export function isToolWithModelTimeout(toolName: string): boolean {
  return Object.prototype.hasOwnProperty.call(REQUESTED_TIMEOUT_ARGS, toolName);
}

/** 从工具调用入参取模型自报超时（缺失/非法 ⇒ undefined） */
export function getRequestedToolTimeoutMs(
  toolName: string,
  args: unknown
): number | undefined {
  const key = REQUESTED_TIMEOUT_ARGS[toolName];
  if (!key || !args || typeof args !== 'object') return undefined;
  const raw = (args as Record<string, unknown>)[key];
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return undefined;
  }
  return Math.trunc(raw);
}

/**
 * #2935：agent 引擎预算上限（绝对上限预留包装器余量）。
 *
 * 不变量 B5：外层包装器 = 引擎预算 + 余量 ⇒ 必须晚于引擎自身超时；若引擎预算允许
 * 顶到 24h 绝对上限，外层也会被夹到同值并在更早创建时抢先触发。预留 grace 后
 * `MAX_AGENT + GRACE = ABSOLUTE_CAP`，两边都满足且外层恒晚于引擎。
 */
const MAX_AGENT_TOOL_TIMEOUT_MS =
  ABSOLUTE_SHELL_TIMEOUT_CAP_MS - SHELL_TIMEOUT_GRACE_MS;

/**
 * #2935：解析 agent 工具有效超时预算（与 SubAgentEngine 默认 600s 对齐）。
 * 配置优先级：入参 timeoutMs（可选）> settings.agentTimeoutMs > env AGENT_TOOL_TIMEOUT_MS > 600s；
 * 夹在 [1s, 24h - 包装器余量]。
 */
export function resolveAgentToolTimeoutMs(overrideMs?: unknown): number {
  const candidates: unknown[] = [
    overrideMs,
    configManager.getConfigValue(AGENT_TIMEOUT_SETTINGS_KEY),
    configManager.env(AGENT_TOOL_TIMEOUT_ENV),
  ];
  for (const raw of candidates) {
    if (raw === undefined || raw === null || raw === '') continue;
    const value = typeof raw === 'number' ? raw : Number(raw);
    if (Number.isFinite(value) && value > 0) {
      return clampInt(value, MIN_SHELL_TIMEOUT_MS, MAX_AGENT_TOOL_TIMEOUT_MS);
    }
  }
  return DEFAULT_AGENT_TOOL_TIMEOUT_MS;
}

/**
 * 外层超时包装器使用的有效超时：
 * `min(工具自报 + 余量, 宿主上限)`；工具未自报 ⇒ undefined（由包装器回落 env / 默认上限）。
 * #2935：agent 工具走独立 600s 预算，不再被 shell 300s 上限截断。
 */
export function resolveEffectiveToolTimeoutMs(
  toolName: string,
  args: unknown
): number | undefined {
  if (toolName === TOOL_NAME_CONSTANTS.agent) {
    const override =
      args && typeof args === 'object'
        ? (args as Record<string, unknown>)['timeoutMs']
        : undefined;
    // 外层包装器是**兜底**：必须晚于引擎自身预算（同源 + 余量），让引擎先以
    // timeoutSource=agent_engine 自报超时并回传部分进度；绝不允许外层早于引擎截断。
    return Math.min(
      resolveAgentToolTimeoutMs(override) + SHELL_TIMEOUT_GRACE_MS,
      ABSOLUTE_SHELL_TIMEOUT_CAP_MS
    );
  }
  const requested = getRequestedToolTimeoutMs(toolName, args);
  if (requested === undefined) return undefined;
  const { maxTimeoutMs } = resolveShellTimeoutPolicy();
  return Math.min(requested + SHELL_TIMEOUT_GRACE_MS, maxTimeoutMs);
}

/**
 * #2781：当前生效的 shell 超时参数描述（动态读取宿主默认值/上限，避免模型只看到
 * 绝对值 86400000 而反复传 600000/900000/1800000 撞运行时上限）。
 */
export function describeShellTimeoutParam(label: string = '超时时间'): string {
  const { defaultTimeoutMs, maxTimeoutMs } = resolveShellTimeoutPolicy();
  return (
    `${label}（毫秒；默认 ${defaultTimeoutMs}，当前宿主上限 ${maxTimeoutMs}；` +
    `超过上限会被拒绝，调大请改 settings.shellTimeout.maxTimeoutMs，` +
    `绝对上限 ${ABSOLUTE_SHELL_TIMEOUT_CAP_MS}）`
  );
}

/**
 * 校验模型自报超时是否超过宿主上限；
 * 通过 ⇒ undefined；超限 ⇒ 可行动错误文本（提示调大设置或缩短超时）。
 */
export function validateShellTimeoutRequest(
  requestedMs: number | undefined,
  hostCapMs: number = resolveShellTimeoutPolicy().maxTimeoutMs
): string | undefined {
  if (requestedMs === undefined) return undefined;
  if (requestedMs <= hostCapMs) return undefined;
  return (
    `timeout（${requestedMs}ms）超过宿主上限 ${hostCapMs}ms：` +
    `请缩小任务或显式调大设置 settings.shellTimeout.maxTimeoutMs（绝对上限 ${ABSOLUTE_SHELL_TIMEOUT_CAP_MS}ms）后重试`
  );
}

/** 统一的可行动替代建议（短 sleep 轮询 → 显式超时 / 后台任务工具） */
export function timeoutRemediationHint(): string {
  return '长任务请显式调大 timeout 或改用任务/后台工具（task_list / task_output）等待，避免用短 sleep 轮询';
}

/** shell/code_run 超时错误统一文案（PowerShell / Bash 共用） */
export function formatShellTimeoutError(timeoutMs?: number): string {
  const suffix = timeoutMs !== undefined ? `（${timeoutMs}ms）` : '';
  return `Command timed out${suffix}：请缩小命令范围（限定子目录 / 排除 node_modules）或显式调大 timeout 参数后重试；${timeoutRemediationHint()}`;
}

/** 测试辅助：重置一次性告警缓存 */
export function resetShellTimeoutPolicyWarningForTest(): void {
  warnedInvalid.clear();
}
