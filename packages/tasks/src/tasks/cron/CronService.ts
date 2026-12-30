/**
 * CronService — 定时任务统一管理面（Phase 0 / Task 0-1）
 *
 * 目标：HTTP / Agent 工具 / CLI / UI 走同一套创建、校验、重算、暂停恢复、立即执行语义。
 * 不直接依赖会话/渠道；仅负责任务模型与调度状态，执行器与投递仍由 CronScheduler 注入。
 */
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { createHash } from 'crypto';
import { randomIdSuffix } from '@openliri/kernel';
import { createCronLock } from '../CrossProcessLock';
import {
  computeNextCronRun,
  isValidCronExpr,
  localDateTimeToUtcMs,
  parseSchedule,
} from '@openliri/infra/utils/cron';
import { DEFAULT_TIMEZONE } from '@openliri/infra/constants';
import { computeNextRruleRun, parseRRule } from './rrule';
import { notifyCronChange, type CronChangeAction } from './changeNotifier';
import {
  CRON_JOB_STATE,
  validateCronTransition,
  type CronJob,
  type CronJobFilter,
  type CronExecutionMode,
  type CronJobResult,
  type CronOrigin,
  type CronRepeat,
  type CronSchedule,
  type CronTarget,
} from './types';
import { CronJobStore } from './CronJobStore';

export class CronValidationError extends AppError {
  override code: 'cron/input-invalid' = 'cron/input-invalid';
  constructor(message: string) {
    super(
      message,
      ErrorCategory.VALIDATION,
      ErrorSeverity.LOW,
      'cron/input-invalid'
    );
    this.name = 'CronValidationError';
  }
}

export class CronServiceError extends AppError {
  override code: string;
  constructor(message: string, code: string) {
    super(message, ErrorCategory.OPERATION, ErrorSeverity.MEDIUM, code);
    this.name = 'CronServiceError';
    this.code = code;
  }
}

export interface CronScheduleRequest {
  schedule?: Partial<CronSchedule> | undefined;
  scheduleMode?: string | undefined;
  expression?: string | undefined;
  everyValue?: number | string | undefined;
  everyUnit?: string | undefined;
  atHour?: string | number | undefined;
  atMinute?: string | number | undefined;
  /** Task 2-2：Once 显式日期 YYYY-MM-DD（缺省 = 今天/明天最近发生时刻） */
  atDate?: string | undefined;
  /** Task 2-2：Once 秒（0-59，缺省 0） */
  atSecond?: string | number | undefined;
  /** 引导式规则（Phase 1 / Task 1-2）：HH:MM（可带秒，秒忽略） */
  time?: string | undefined;
  /** 引导式 weekly：ISO 星期 1=周一 … 7=周日 */
  weekdays?: number[] | undefined;
  /** 引导式 monthly：1–31（29–31 月份缺失时在月末运行） */
  dayOfMonth?: number | undefined;
  /** Phase 1 / Task 1-2：RFC 5545 RRULE 子集文本 */
  rrule?: string | undefined;
}

export interface CronTargetInput {
  kind: string;
  sessionId?: string | undefined;
  workspaceId?: string | undefined;
  workspacePath?: string | undefined;
}

function normalizeCronTarget(raw: CronTargetInput | undefined): CronTarget {
  if (!raw) return { kind: 'new_once' };
  const kind = typeof raw.kind === 'string' ? raw.kind.trim() : '';
  if (kind === 'session') {
    const sessionId =
      typeof raw.sessionId === 'string' ? raw.sessionId.trim() : '';
    if (!sessionId) {
      throw new CronValidationError('target.sessionId 不能为空');
    }
    return { kind: 'session', sessionId };
  }
  if (kind === 'new_once' || kind === 'new') {
    const workspaceId =
      typeof raw.workspaceId === 'string' && raw.workspaceId.trim()
        ? raw.workspaceId.trim()
        : undefined;
    const workspacePath =
      typeof raw.workspacePath === 'string' && raw.workspacePath.trim()
        ? raw.workspacePath.trim()
        : undefined;
    return {
      kind,
      ...(workspaceId ? { workspaceId } : {}),
      ...(workspacePath ? { workspacePath } : {}),
    };
  }
  throw new CronValidationError(`无效执行目标: ${kind || '(empty)'}`);
}

function normalizeExecutionMode(
  raw: string | undefined
): CronExecutionMode | undefined {
  const mode = raw?.trim().toLowerCase();
  if (!mode) return undefined;
  if (mode === 'lightweight') return 'lightweight';
  throw new CronValidationError(`不支持的执行模式: ${raw}`);
}

export interface CronCreateRequest extends CronScheduleRequest {
  id?: string | undefined;
  name: string;
  prompt?: string | undefined;
  silent?: boolean | undefined;
  enabled?: boolean | undefined;
  deliver?: string | undefined;
  model?: string | undefined;
  provider?: string | undefined;
  baseUrl?: string | undefined;
  agentId?: string | undefined;
  workdir?: string | undefined;
  ownerKey?: string | undefined;
  sessionKey?: string | undefined;
  origin?: CronOrigin | undefined;
  repeat?: Partial<CronRepeat> | undefined;
  maxConsecutiveErrors?: number | undefined;
  target?: CronTargetInput | undefined;
  /** 显式轻量纯模型模式：'lightweight'；空串在更新时表示清除 */
  executionMode?: string | undefined;
}

export interface CronUpdatePatch extends CronScheduleRequest {
  name?: string | undefined;
  prompt?: string | undefined;
  silent?: boolean | undefined;
  enabled?: boolean | undefined;
  deliver?: string | undefined;
  model?: string | undefined;
  provider?: string | undefined;
  baseUrl?: string | undefined;
  agentId?: string | undefined;
  workdir?: string | undefined;
  ownerKey?: string | undefined;
  sessionKey?: string | undefined;
  origin?: CronOrigin | undefined;
  repeat?: Partial<CronRepeat> | undefined;
  maxConsecutiveErrors?: number | undefined;
  pausedReason?: string | undefined;
  target?: CronTargetInput | undefined;
  executionMode?: string | undefined;
  /** 乐观并发 revision（毫秒时间戳或 ISO 字符串）；不匹配 ⇒ cron/conflict */
  expectedUpdatedAt?: number | string | undefined;
}

export interface CronServiceOptions {
  wake?: (() => void) | undefined;
  now?: (() => number) | undefined;
  manualRunner?: ((job: CronJob) => Promise<CronJobResult>) | undefined;
  /** 应用级时区注入（缺省读 config.timezone；测试/嵌入方可显式注入） */
  timezone?: string | undefined;
}

const SCHEDULE_PATCH_KEYS: readonly (keyof CronUpdatePatch)[] = [
  'schedule',
  'scheduleMode',
  'expression',
  'rrule',
  'everyValue',
  'everyUnit',
  'atHour',
  'atMinute',
  'atDate',
  'atSecond',
  'time',
  'weekdays',
  'dayOfMonth',
];

function normalizeTimeZone(raw: string | undefined): string | undefined {
  const tz = raw?.trim();
  if (!tz) return undefined;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    throw new CronValidationError(`无效时区: ${tz}`);
  }
  return tz;
}

/**
 * 定时任务时区跟随 Liri 应用级设置 `config.timezone`（缺省 DEFAULT_TIMEZONE），
 * 不再依赖宿主进程时区或任务级单独设置。
 */
export function getApplicationTimezone(): string {
  let configured: unknown;
  try {
    // 惰性 require：避免 @openliri/infra/config barrel 在模块加载期形成 tasks 循环依赖
    const { configManager } =
      require('@openliri/infra/config') as typeof import('@openliri/infra/config');
    configured = configManager.getConfigValue('timezone');
  } catch {
    // @ignore-catch — config 未启用/加载失败时回退默认时区
    return DEFAULT_TIMEZONE;
  }
  if (typeof configured === 'string' && configured.trim()) {
    const tz = configured.trim();
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return tz;
    } catch {
      // @ignore-catch — 应用时区配置非法时回退默认时区
    }
  }
  return DEFAULT_TIMEZONE;
}

function requireCronExpression(expr: string, nowMs: number, tz: string): void {
  if (!isValidCronExpr(expr)) {
    throw new CronValidationError(`无效 cron 表达式: ${expr}`);
  }
  if (!computeNextCronRun(expr, nowMs, tz)) {
    throw new CronValidationError(`cron 表达式无未来发生时点: ${expr}`);
  }
}

function buildOnceAt(
  hourRaw: string | number | undefined,
  minuteRaw: string | number | undefined,
  nowMs: number,
  tz: string,
  display: string,
  dateRaw?: string | number,
  secondRaw?: string | number
): { schedule: CronSchedule; nextRunAt: string } {
  const hour = Number.parseInt(String(hourRaw ?? ''), 10);
  const minute = Number.parseInt(String(minuteRaw ?? ''), 10);
  const second = Number.parseInt(
    secondRaw === undefined ? '0' : String(secondRaw),
    10
  );
  if (
    !Number.isInteger(hour) ||
    !Number.isInteger(minute) ||
    !Number.isInteger(second) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    throw new CronValidationError(
      'at 时间格式非法（需要 hour 0-23 / minute 0-59 / second 0-59）'
    );
  }
  const date = dateRaw === undefined ? '' : String(dateRaw).trim();
  let runAt: string;
  if (date) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
    if (!match) {
      throw new CronValidationError('at 日期格式非法（需要 YYYY-MM-DD）');
    }
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const calendar = new Date(Date.UTC(year, month - 1, day));
    if (
      calendar.getUTCFullYear() !== year ||
      calendar.getUTCMonth() !== month - 1 ||
      calendar.getUTCDate() !== day
    ) {
      throw new CronValidationError(`无效日期: ${date}`);
    }
    const baseMs = localDateTimeToUtcMs(year, month, day, hour, minute, tz);
    if (baseMs === undefined) {
      throw new CronValidationError('指定时间在该时区不存在（DST 跳变）');
    }
    const runMs = baseMs + second * 1000;
    if (!Number.isFinite(runMs) || runMs <= nowMs) {
      throw new CronValidationError('一次性任务时间必须在未来');
    }
    runAt = new Date(runMs).toISOString();
  } else {
    const expr = `${minute} ${hour} * * *`;
    const next = computeNextCronRun(expr, nowMs - second * 1000, tz);
    if (!next) {
      throw new CronValidationError('at 时间无可计算的发生时点');
    }
    const runMs = Date.parse(next) + second * 1000;
    if (!Number.isFinite(runMs) || runMs <= nowMs) {
      throw new CronValidationError('at 时间无可计算的发生时点');
    }
    runAt = new Date(runMs).toISOString();
  }
  return {
    schedule: {
      kind: 'once',
      display,
      runAt,
      tz,
    },
    nextRunAt: runAt,
  };
}

function parseClockTime(input: CronScheduleRequest): {
  hour: number;
  minute: number;
  text: string;
} {
  const raw = input.time?.trim();
  let hour: number;
  let minute: number;
  if (raw) {
    const match = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(raw);
    if (!match) {
      throw new CronValidationError(`无效时间格式（需要 HH:MM）: ${raw}`);
    }
    hour = Number(match[1]);
    minute = Number(match[2]);
  } else if (input.atHour !== undefined && input.atMinute !== undefined) {
    hour = Number(input.atHour);
    minute = Number(input.atMinute);
  } else {
    throw new CronValidationError('引导式规则需要 time（HH:MM）');
  }
  if (
    !Number.isInteger(hour) ||
    hour < 0 ||
    hour > 23 ||
    !Number.isInteger(minute) ||
    minute < 0 ||
    minute > 59
  ) {
    throw new CronValidationError('时间超出范围（hour 0-23 / minute 0-59）');
  }
  return {
    hour,
    minute,
    text: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
  };
}

function buildGuidedCron(
  mode: string,
  input: CronScheduleRequest,
  nowMs: number,
  tz: string,
  expression: string
): { schedule: CronSchedule; nextRunAt: string } | null {
  if (mode !== 'daily' && mode !== 'weekly' && mode !== 'monthly') {
    return null;
  }
  const { hour, minute, text } = parseClockTime(input);
  let expr: string;
  let display: string;
  if (mode === 'daily') {
    expr = `${minute} ${hour} * * *`;
    display = expression || `daily ${text}`;
  } else if (mode === 'weekly') {
    if (!Array.isArray(input.weekdays) || input.weekdays.length === 0) {
      throw new CronValidationError(
        'weekly 需要 weekdays（1-7，1=周一，7=周日）'
      );
    }
    const days = input.weekdays.map(Number);
    if (days.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) {
      throw new CronValidationError('weekdays 仅允许 1-7（1=周一，7=周日）');
    }
    const unique = [...new Set(days)].sort((a, b) => a - b);
    const cronDays = unique.map((d) => (d === 7 ? 0 : d)).sort((a, b) => a - b);
    expr = `${minute} ${hour} * * ${cronDays.join(',')}`;
    display = expression || `weekly ${unique.join(',')} ${text}`;
  } else {
    const dom = Number(input.dayOfMonth);
    if (!Number.isInteger(dom) || dom < 1 || dom > 31) {
      throw new CronValidationError('dayOfMonth 仅允许 1-31');
    }
    const domField = dom === 31 ? 'L' : dom >= 29 ? `${dom},L` : String(dom);
    expr = `${minute} ${hour} ${domField} * *`;
    display = expression || `monthly ${dom} ${text}`;
  }
  requireCronExpression(expr, nowMs, tz);
  return {
    schedule: { kind: 'cron', display, expr, tz },
    nextRunAt: computeNextCronRun(expr, nowMs, tz)!,
  };
}

function normalizeInterval(
  valueRaw: number | string | undefined,
  unitRaw: string | undefined,
  nowMs: number,
  display: string
): CronSchedule {
  const value = Number(valueRaw);
  if (!Number.isFinite(value) || value <= 0 || !Number.isInteger(value)) {
    throw new CronValidationError('间隔必须为正整数');
  }
  const unit = (unitRaw ?? 'minutes').toLowerCase();
  const factor =
    unit === 'm' || unit === 'minute' || unit === 'minutes'
      ? 1
      : unit === 'h' || unit === 'hour' || unit === 'hours'
        ? 60
        : unit === 'd' || unit === 'day' || unit === 'days'
          ? 1440
          : NaN;
  if (!Number.isFinite(factor)) {
    throw new CronValidationError(`无效间隔单位: ${unitRaw}`);
  }
  const minutes = value * factor;
  if (minutes < 1) {
    throw new CronValidationError('间隔最小为 1 分钟');
  }
  return {
    kind: 'interval',
    display,
    minutes,
    anchorAt: nowMs,
  };
}

function normalizeRRuleSchedule(
  rruleRaw: string,
  tz: string,
  nowMs: number,
  options: {
    display?: string;
    anchorAt?: number;
    time?: string;
    until?: string;
  } = {}
): { schedule: CronSchedule; nextRunAt: string } {
  let rrule = rruleRaw.trim();
  if (!rrule) throw new CronValidationError('RRULE 不能为空');
  if (options.time && !/BYHOUR=|BYMINUTE=/i.test(rrule)) {
    const match = /^([01]?\d|2[0-3]):([0-5]\d)(?::\d{2})?$/.exec(
      options.time.trim()
    );
    if (!match) throw new CronValidationError('time 必须为 HH:MM');
    rrule = `${rrule};BYHOUR=${Number(match[1])};BYMINUTE=${Number(match[2])}`;
  }
  let parsed: ReturnType<typeof parseRRule>;
  try {
    parsed = parseRRule(rrule);
  } catch (err) {
    throw new CronValidationError(
      `无效 RRULE: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  const anchorAt = options.anchorAt ?? nowMs;
  const until = options.until ?? parsed.until;
  const nextRunAt = computeNextRruleRun(rrule, nowMs, tz, {
    anchorAt,
    until,
  });
  if (!nextRunAt) throw new CronValidationError('RRULE 没有未来发生时点');
  return {
    schedule: {
      kind: 'rrule',
      display: options.display ?? rrule,
      rrule,
      tz,
      anchorAt,
      ...(until ? { until } : {}),
    },
    nextRunAt,
  };
}

/**
 * 归一化任意入口传入的调度请求；非法输入抛 CronValidationError。
 * 返回的 nextRunAt 已基于 nowMs 计算（once 严格未来；cron 必须有未来发生时点）。
 */
export function normalizeCronSchedule(
  input: CronScheduleRequest,
  nowMs: number = Date.now(),
  applicationTimezone?: string
): { schedule: CronSchedule; nextRunAt: string } {
  const tz = normalizeTimeZone(applicationTimezone) ?? getApplicationTimezone();
  const mode = input.scheduleMode?.trim().toLowerCase();
  const expression =
    input.expression?.trim() ||
    (typeof input.schedule?.expr === 'string'
      ? input.schedule.expr.trim()
      : '');

  // 显式 schedule 对象（update patch 或内部调用）
  if (
    input.schedule &&
    !mode &&
    !expression &&
    input.everyValue === undefined &&
    input.atHour === undefined
  ) {
    const sched = input.schedule;
    if (sched.kind === 'once') {
      const runAtMs = sched.runAt ? Date.parse(sched.runAt) : NaN;
      if (!Number.isFinite(runAtMs) || runAtMs <= nowMs) {
        throw new CronValidationError('一次性任务 runAt 必须为未来时间');
      }
      return {
        schedule: {
          kind: 'once',
          display: sched.display ?? sched.runAt!,
          runAt: new Date(runAtMs).toISOString(),
          tz,
        },
        nextRunAt: new Date(runAtMs).toISOString(),
      };
    }
    if (sched.kind === 'interval') {
      const minutes = Number(sched.minutes ?? 0);
      if (!Number.isFinite(minutes) || minutes < 1) {
        throw new CronValidationError('interval.minutes 必须 ≥ 1');
      }
      return {
        schedule: {
          kind: 'interval',
          display: sched.display ?? `每 ${minutes} 分钟`,
          minutes,
          anchorAt: sched.anchorAt ?? nowMs,
        },
        nextRunAt: new Date(nowMs + minutes * 60_000).toISOString(),
      };
    }
    if (sched.kind === 'rrule') {
      return normalizeRRuleSchedule(sched.rrule ?? '', tz, nowMs, {
        display: sched.display,
        anchorAt: sched.anchorAt ?? nowMs,
        time: input.time,
        until: sched.until,
      });
    }
    const expr = sched.expr?.trim() ?? '';
    if (!expr) throw new CronValidationError('cron 表达式不能为空');
    requireCronExpression(expr, nowMs, tz);
    return {
      schedule: {
        kind: 'cron',
        display: sched.display ?? expr,
        expr,
        tz,
      },
      nextRunAt: computeNextCronRun(expr, nowMs, tz)!,
    };
  }

  if (mode === 'every') {
    const display =
      expression ||
      `every ${input.everyValue ?? 30}${input.everyUnit ?? 'minutes'}`;
    const schedule = normalizeInterval(
      input.everyValue,
      input.everyUnit,
      nowMs,
      display
    );
    return {
      schedule,
      nextRunAt: new Date(
        nowMs + (schedule.minutes ?? 30) * 60_000
      ).toISOString(),
    };
  }

  if (mode === 'at') {
    const hour = input.atHour ?? '00';
    const minute = input.atMinute ?? '00';
    const secondText =
      input.atSecond === undefined
        ? '00'
        : String(input.atSecond).padStart(2, '0');
    const dateText = input.atDate?.trim();
    const display =
      expression ||
      `at ${dateText ? `${dateText} ` : ''}${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}${secondText !== '00' ? `:${secondText}` : ''}`;
    return buildOnceAt(
      hour,
      minute,
      nowMs,
      tz,
      display,
      input.atDate,
      input.atSecond
    );
  }

  const rruleMode =
    mode === 'rrule' ||
    (!mode &&
      (Boolean(input.rrule?.trim()) ||
        expression.toUpperCase().startsWith('RRULE:')));
  if (rruleMode) {
    const raw = input.rrule?.trim() || expression;
    return normalizeRRuleSchedule(raw, tz, nowMs, {
      display: expression || raw,
      anchorAt: nowMs,
      time: input.time,
    });
  }

  const guided = buildGuidedCron(mode ?? '', input, nowMs, tz, expression);
  if (guided) return guided;

  // 未指定 mode：从 expression 推断（cron / every Nm / at HH:MM / @macro）
  if (!expression) {
    throw new CronValidationError('调度表达式不能为空');
  }
  const parsed = parseSchedule(expression);
  if (!parsed) {
    throw new CronValidationError(`无效调度表达式: ${expression}`);
  }
  if (parsed.kind === 'every') {
    if (parsed.everyMs < 60_000) {
      throw new CronValidationError('间隔最小为 1 分钟');
    }
    const minutes = Math.round(parsed.everyMs / 60_000);
    return {
      schedule: {
        kind: 'interval',
        display: expression,
        minutes,
        anchorAt: nowMs,
      },
      nextRunAt: new Date(nowMs + minutes * 60_000).toISOString(),
    };
  }
  if (parsed.kind === 'at') {
    const match = /^at\s+(\d{1,2}):(\d{2})$/i.exec(parsed.at.trim());
    if (!match) throw new CronValidationError(`无效 at 表达式: ${expression}`);
    return buildOnceAt(match[1], match[2], nowMs, tz, expression);
  }
  const expr = parsed.expr.trim();
  requireCronExpression(expr, nowMs, tz);
  return {
    schedule: {
      kind: 'cron',
      display: expression,
      expr,
      tz,
    },
    nextRunAt: computeNextCronRun(expr, nowMs, tz)!,
  };
}

/** 基于已存 schedule 计算下一次未来发生时点（恢复/调度用） */
function isRepeatExhausted(repeat: CronJob['repeat']): boolean {
  return repeat.times !== null && repeat.completed >= repeat.times;
}

const REPEAT_EXHAUSTED_MESSAGE =
  '任务已执行完设定次数，需修改重复次数/调度规则后重新启用';

/** issue #2319：repeat 边界统一校验（times 正整数或 null；completed 非负且不超过 times） */
function validateRepeatBounds(repeat: CronRepeat): void {
  if (
    repeat.times !== null &&
    (typeof repeat.times !== 'number' ||
      !Number.isInteger(repeat.times) ||
      repeat.times < 1)
  ) {
    throw new CronValidationError('repeat.times 必须是正整数或 null');
  }
  if (
    typeof repeat.completed !== 'number' ||
    !Number.isInteger(repeat.completed) ||
    repeat.completed < 0
  ) {
    throw new CronValidationError('repeat.completed 必须是非负整数');
  }
  if (repeat.times !== null && repeat.completed > repeat.times) {
    throw new CronValidationError('repeat.completed 不能大于 repeat.times');
  }
}

export function computeScheduleNextRun(
  schedule: CronSchedule,
  nowMs: number = Date.now()
): string | null {
  if (schedule.kind === 'once') {
    if (!schedule.runAt) return null;
    const ms = Date.parse(schedule.runAt);
    return Number.isFinite(ms) && ms > nowMs
      ? new Date(ms).toISOString()
      : null;
  }
  if (schedule.kind === 'interval') {
    const minutes = schedule.minutes ?? 30;
    const intervalMs = minutes * 60_000;
    const anchor = schedule.anchorAt;
    if (
      typeof anchor === 'number' &&
      Number.isFinite(anchor) &&
      intervalMs > 0
    ) {
      const elapsed = Math.max(0, nowMs - anchor);
      const nextIndex = Math.floor(elapsed / intervalMs) + 1;
      return new Date(anchor + nextIndex * intervalMs).toISOString();
    }
    return new Date(nowMs + intervalMs).toISOString();
  }
  if (schedule.kind === 'rrule') {
    const rrule = schedule.rrule;
    if (!rrule) return null;
    return computeNextRruleRun(rrule, nowMs, schedule.tz, {
      anchorAt: schedule.anchorAt ?? nowMs,
      until: schedule.until,
    });
  }
  if (!schedule.expr) return null;
  return computeNextCronRun(schedule.expr, nowMs, schedule.tz);
}

function scheduleToRequest(schedule: CronSchedule): CronScheduleRequest {
  if (schedule.kind === 'rrule') {
    return {
      scheduleMode: 'rrule',
      rrule: schedule.rrule,
    };
  }
  if (schedule.kind === 'cron') {
    return {
      scheduleMode: 'cron',
      expression: schedule.expr,
    };
  }
  if (schedule.kind === 'interval') {
    return {
      scheduleMode: 'every',
      everyValue: schedule.minutes ?? 30,
      everyUnit: 'minutes',
    };
  }
  const runMs = Date.parse(schedule.runAt ?? '');
  if (Number.isFinite(runMs)) {
    try {
      const formatter = new Intl.DateTimeFormat('en-GB', {
        timeZone: schedule.tz || undefined,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      });
      const parts = formatter.formatToParts(new Date(runMs));
      const part = (type: Intl.DateTimeFormatPartTypes): string =>
        parts.find((item) => item.type === type)?.value ?? '';
      return {
        scheduleMode: 'at',
        atDate: `${part('year')}-${part('month')}-${part('day')}`,
        atHour: part('hour'),
        atMinute: part('minute'),
        atSecond: part('second'),
      };
    } catch {
      // @ignore-catch — 旧 once 调度解析失败时回退为原 schedule 对象
    }
  }
  return {
    schedule: {
      kind: 'once',
      runAt: schedule.runAt,
      tz: schedule.tz,
      display: schedule.display,
    },
  };
}

function hasSchedulePatch(patch: CronUpdatePatch): boolean {
  return SCHEDULE_PATCH_KEYS.some(
    (key) => (patch as Record<string, unknown>)[key] !== undefined
  );
}

function mergeScheduleRequest(
  existing: CronSchedule,
  patch: CronUpdatePatch
): CronScheduleRequest {
  if (patch.schedule) {
    return {
      ...patch,
      schedule: {
        ...existing,
        ...patch.schedule,
      },
    };
  }
  const base = scheduleToRequest(existing);
  const requestedMode = patch.scheduleMode?.trim().toLowerCase();
  const wantsRRule = patch.rrule !== undefined || requestedMode === 'rrule';
  const wantsEvery =
    patch.everyValue !== undefined || patch.everyUnit !== undefined;
  const wantsAt =
    patch.atHour !== undefined ||
    patch.atMinute !== undefined ||
    patch.atDate !== undefined ||
    patch.atSecond !== undefined;
  const wantsGuided =
    patch.time !== undefined ||
    patch.weekdays !== undefined ||
    patch.dayOfMonth !== undefined;
  const guidedMode =
    patch.weekdays !== undefined
      ? 'weekly'
      : patch.dayOfMonth !== undefined
        ? 'monthly'
        : 'daily';

  if (requestedMode) {
    base.scheduleMode = requestedMode;
    base.schedule = undefined;
    base.expression = undefined;
    if (requestedMode !== 'rrule') base.rrule = undefined;
  } else if (wantsRRule) {
    base.scheduleMode = 'rrule';
    base.schedule = undefined;
    base.expression = undefined;
  } else if (wantsEvery) {
    base.scheduleMode = 'every';
    base.schedule = undefined;
    base.expression = undefined;
  } else if (wantsAt) {
    base.scheduleMode = 'at';
    base.schedule = undefined;
    base.expression = undefined;
  } else if (wantsGuided) {
    base.scheduleMode = guidedMode;
    base.schedule = undefined;
    base.expression = undefined;
  }

  if (patch.expression !== undefined) {
    base.expression = patch.expression;
    // 仅传 expression（未显式指定 mode）⇒ 按表达式重新推断类型
    if (!requestedMode && !wantsEvery && !wantsAt && !wantsGuided) {
      base.scheduleMode = undefined;
      base.schedule = undefined;
      base.everyValue = undefined;
      base.everyUnit = undefined;
      base.atHour = undefined;
      base.atMinute = undefined;
      base.atDate = undefined;
      base.atSecond = undefined;
      base.time = undefined;
      base.weekdays = undefined;
      base.dayOfMonth = undefined;
      base.rrule = undefined;
    }
  }
  if (patch.everyValue !== undefined) base.everyValue = patch.everyValue;
  if (patch.everyUnit !== undefined) base.everyUnit = patch.everyUnit;
  if (patch.atHour !== undefined) base.atHour = patch.atHour;
  if (patch.atMinute !== undefined) base.atMinute = patch.atMinute;
  if (patch.atDate !== undefined) base.atDate = patch.atDate;
  if (patch.atSecond !== undefined) base.atSecond = patch.atSecond;
  if (patch.time !== undefined) base.time = patch.time;
  if (patch.weekdays !== undefined) base.weekdays = patch.weekdays;
  if (patch.dayOfMonth !== undefined) base.dayOfMonth = patch.dayOfMonth;
  if (patch.rrule !== undefined) base.rrule = patch.rrule;
  return base;
}

/** Task 1-3：管理写串行化（进程内 FIFO + 按 DB 隔离的跨进程单写者锁） */
let managementWriteTail: Promise<void> = Promise.resolve();
function serializeManagementWrite<T>(
  store: CronJobStore,
  operation: () => Promise<T>
): Promise<T> {
  const run = async (): Promise<T> => {
    let rawDbPath: unknown;
    try {
      rawDbPath =
        typeof store.getDbPath === 'function' ? store.getDbPath() : '';
    } catch {
      // @ignore-catch — 测试假 store/未暴露路径时回退共享内存锁名
      rawDbPath = '';
    }
    const dbLockKey =
      typeof rawDbPath === 'string' && rawDbPath.trim() ? rawDbPath : 'memory';
    const dbHash = createHash('sha1')
      .update(dbLockKey)
      .digest('hex')
      .slice(0, 16);
    const lock = createCronLock(`management-${dbHash}`);
    const deadline = Date.now() + 5_000;
    while (!lock.tryAcquire()) {
      if (Date.now() >= deadline) {
        throw new CronServiceError(
          '另一个进程正在更新定时任务，请稍后重试',
          'cron/conflict'
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    try {
      return await operation();
    } finally {
      lock.release();
    }
  };
  const result = managementWriteTail.then(run, run);
  managementWriteTail = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

export class CronService {
  private readonly now: () => number;
  private readonly wake: () => void;

  constructor(
    private readonly store: CronJobStore,
    private readonly options: CronServiceOptions = {}
  ) {
    this.now = options.now ?? Date.now;
    this.wake =
      options.wake ??
      (() => {
        void import('./GlobalCronScheduler')
          .then((m) => m.wakeGlobalCronScheduler())
          .catch(() => {
            // 唤醒失败（调度器未启动）不影响持久化结果
          });
      });
  }

  /** 应用级时区（服务注入优先，否则读 config.timezone/默认时区） */
  private appTimezone(): string {
    return normalizeTimeZone(this.options.timezone) ?? getApplicationTimezone();
  }

  static async open(
    dbPath: string,
    options: CronServiceOptions = {}
  ): Promise<CronService> {
    const store = new CronJobStore(dbPath);
    try {
      await store.init();
    } catch (err) {
      // #2314：init 失败关闭半初始化 store，避免泄漏 SQLite 句柄
      await store.close().catch(() => {});
      throw err;
    }
    return new CronService(store, options);
  }

  async close(): Promise<void> {
    await this.store.close();
  }

  /** Task 3-3：广播任务变更（宿主监听写入相关会话；无监听时 no-op） */
  private emitChange(job: CronJob, action: CronChangeAction): void {
    notifyCronChange({
      jobId: job.id,
      name: job.name ?? '',
      action,
      ...(job.target?.kind === 'session'
        ? {
            targetKind: job.target.kind,
            targetSessionId: job.target.sessionId,
          }
        : job.target
          ? { targetKind: job.target.kind }
          : {}),
      ...(job.sessionKey ? { sessionKey: job.sessionKey } : {}),
    });
  }

  async list(filter?: CronJobFilter): Promise<CronJob[]> {
    return this.store.loadJobs(filter);
  }

  /**
   * 应用时区变更后，将现有 cron/rrule 任务迁移到当前应用时区并重算下次运行。
   * once 为绝对时刻、interval 无时区，均不迁移。
   */
  async migrateTimezoneToApplication(): Promise<number> {
    return serializeManagementWrite(this.store, async () => {
      const appTimezone = this.appTimezone();
      const jobs = await this.store.loadJobs();
      let migrated = 0;
      const nowMs = this.now();
      for (const job of jobs) {
        const kind = job.schedule?.kind;
        if (kind !== 'cron' && kind !== 'rrule') continue;
        if (job.schedule.tz === appTimezone) continue;
        try {
          const normalized = normalizeCronSchedule(
            scheduleToRequest(job.schedule),
            nowMs,
            appTimezone
          );
          // #2473：仅字段级更新调度，避免整行 upsert 回退并发运行状态/最近执行字段
          await this.store.updateScheduleFields(
            job.id,
            normalized.schedule,
            normalized.schedule.display,
            job.state === CRON_JOB_STATE.scheduled
              ? (normalized.nextRunAt ?? null)
              : null,
            Date.now()
          );
          migrated += 1;
        } catch {
          // @ignore-catch — 单条历史任务规则无法按新时区重算时保留原配置
        }
      }
      if (migrated > 0) this.wake();
      return migrated;
    });
  }

  async get(id: string): Promise<CronJob | undefined> {
    return this.store.getJob(id);
  }

  async create(input: CronCreateRequest): Promise<CronJob> {
    return serializeManagementWrite(this.store, async () => {
      const name = input.name?.trim();
      if (!name) throw new CronValidationError('name 不能为空');
      // #2329：显式 id 已存在时拒绝创建，禁止静默 upsert 覆盖已有/跨归属任务
      const explicitId = input.id?.trim();
      if (input.id !== undefined) {
        if (!explicitId) throw new CronValidationError('id 不能为空');
        if (await this.store.getJob(explicitId)) {
          throw new CronServiceError(
            `任务 ID 已存在: ${explicitId}`,
            'cron/conflict'
          );
        }
      }
      if (
        input.deliver !== undefined &&
        input.deliver !== 'local' &&
        input.deliver !== 'origin'
      ) {
        throw new CronValidationError(
          `不支持的投递方式: ${input.deliver}（当前仅支持 local / origin）`
        );
      }
      const nowMs = this.now();
      const { schedule, nextRunAt } = normalizeCronSchedule(
        input,
        nowMs,
        this.appTimezone()
      );
      const enabled = input.enabled !== false;
      const prompt = input.prompt?.trim() || name;
      let scheduleRepeatTimes = input.repeat?.times ?? null;
      if (schedule.kind === 'once') {
        scheduleRepeatTimes = 1;
      } else if (schedule.kind === 'rrule' && schedule.rrule) {
        const parsed = parseRRule(schedule.rrule);
        if (parsed.count !== undefined) scheduleRepeatTimes = parsed.count;
      }
      const repeat: CronRepeat = {
        times: scheduleRepeatTimes,
        completed: input.repeat?.completed ?? 0,
      };
      validateRepeatBounds(repeat);
      if (enabled && isRepeatExhausted(repeat)) {
        throw new CronValidationError(REPEAT_EXHAUSTED_MESSAGE);
      }
      const executionMode = normalizeExecutionMode(input.executionMode);
      const job: CronJob = {
        id: explicitId ?? `cron-${nowMs}-${randomIdSuffix(6)}`,
        name,
        prompt,
        schedule,
        scheduleDisplay: schedule.display,
        repeat,
        enabled,
        state: enabled ? CRON_JOB_STATE.scheduled : CRON_JOB_STATE.paused,
        ...(enabled
          ? { nextRunAt }
          : { pausedAt: nowMs, pausedReason: '创建时禁用' }),
        createdAt: new Date(nowMs).toISOString(),
        updatedAt: Date.now(),
        deliver: input.deliver ?? 'local',
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.provider !== undefined ? { provider: input.provider } : {}),
        ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
        ...(input.agentId ? { agentId: input.agentId } : {}),
        ...(input.workdir !== undefined ? { workdir: input.workdir } : {}),
        ...(input.ownerKey !== undefined ? { ownerKey: input.ownerKey } : {}),
        ...(input.sessionKey !== undefined
          ? { sessionKey: input.sessionKey }
          : {}),
        ...(input.origin ? { origin: input.origin } : {}),
        target: normalizeCronTarget(input.target),
        ...(executionMode ? { executionMode } : {}),
        ...(input.silent !== undefined ? { silent: input.silent } : {}),
        ...(input.maxConsecutiveErrors !== undefined
          ? { maxConsecutiveErrors: input.maxConsecutiveErrors }
          : {}),
      };
      await this.store.upsertJob(job);
      if (enabled) this.wake();
      return job;
    });
  }

  async update(
    id: string,
    patch: CronUpdatePatch
  ): Promise<CronJob | undefined> {
    return serializeManagementWrite(this.store, async () => {
      const existing = await this.store.getJob(id);
      if (!existing) return undefined;
      if (patch.expectedUpdatedAt !== undefined) {
        const expected =
          typeof patch.expectedUpdatedAt === 'number'
            ? patch.expectedUpdatedAt
            : Date.parse(patch.expectedUpdatedAt);
        if (!Number.isFinite(expected)) {
          throw new CronValidationError('expectedUpdatedAt 非法');
        }
        if (existing.updatedAt !== expected) {
          throw new CronServiceError(
            '任务已在其他位置被修改（版本冲突），请刷新后重试',
            'cron/conflict'
          );
        }
      }

      const nowMs = this.now();
      const updated: CronJob = { ...existing };
      if (patch.name !== undefined) {
        const name = patch.name.trim();
        if (!name) throw new CronValidationError('name 不能为空');
        updated.name = name;
      }
      if (patch.prompt !== undefined) {
        updated.prompt = patch.prompt;
      }
      if (patch.silent !== undefined) updated.silent = patch.silent;
      if (patch.deliver !== undefined) {
        if (patch.deliver !== 'local' && patch.deliver !== 'origin') {
          throw new CronValidationError(
            `不支持的投递方式: ${patch.deliver}（当前仅支持 local / origin）`
          );
        }
        updated.deliver = patch.deliver;
      }
      if (patch.model !== undefined) updated.model = patch.model;
      if (patch.provider !== undefined) updated.provider = patch.provider;
      if (patch.baseUrl !== undefined) updated.baseUrl = patch.baseUrl;
      if (patch.agentId !== undefined) {
        updated.agentId = patch.agentId.trim() || undefined;
      }
      if (patch.workdir !== undefined) updated.workdir = patch.workdir;
      if (patch.ownerKey !== undefined) updated.ownerKey = patch.ownerKey;
      if (patch.sessionKey !== undefined) updated.sessionKey = patch.sessionKey;
      if (patch.origin !== undefined) updated.origin = patch.origin;
      if (patch.target !== undefined) {
        updated.target = normalizeCronTarget(patch.target);
      }
      if (patch.executionMode !== undefined) {
        const mode = normalizeExecutionMode(patch.executionMode);
        if (mode) updated.executionMode = mode;
        else delete updated.executionMode;
      } else if (patch.target !== undefined && updated.executionMode) {
        // 切换执行目标时默认退出轻量模式，除非显式再次指定
        delete updated.executionMode;
      }
      if (patch.repeat !== undefined) {
        // #2317：显式 times:null 可清除次数上限，不再被 ?? 吞掉
        const times =
          patch.repeat.times !== undefined
            ? patch.repeat.times
            : updated.repeat.times;
        const completed =
          patch.repeat.completed !== undefined
            ? patch.repeat.completed
            : updated.repeat.completed;
        if (
          times !== null &&
          (typeof times !== 'number' || !Number.isInteger(times) || times <= 0)
        ) {
          throw new CronValidationError('repeat.times 必须是正整数或 null');
        }
        validateRepeatBounds({ times, completed });
        updated.repeat = { times, completed };
      }
      if (patch.maxConsecutiveErrors !== undefined) {
        updated.maxConsecutiveErrors = patch.maxConsecutiveErrors;
      }

      const appTimezone = this.appTimezone();
      const timezoneDrifted =
        (existing.schedule.kind === 'cron' ||
          existing.schedule.kind === 'rrule') &&
        existing.schedule.tz !== appTimezone;
      const scheduleChanged = hasSchedulePatch(patch) || timezoneDrifted;
      let nextFromSchedule: string | null = null;
      if (scheduleChanged) {
        const req = mergeScheduleRequest(existing.schedule, patch);
        const normalized = normalizeCronSchedule(req, nowMs, appTimezone);
        updated.schedule = normalized.schedule;
        updated.scheduleDisplay = normalized.schedule.display;
        const kindChanged = normalized.schedule.kind !== existing.schedule.kind;
        let derivedTimes: number | null = null;
        if (normalized.schedule.kind === 'once') {
          derivedTimes = 1;
        } else if (
          normalized.schedule.kind === 'rrule' &&
          normalized.schedule.rrule
        ) {
          const parsed = parseRRule(normalized.schedule.rrule);
          derivedTimes = parsed.count ?? null;
        }
        if (
          kindChanged ||
          normalized.schedule.kind === 'once' ||
          normalized.schedule.kind === 'rrule'
        ) {
          updated.repeat = { times: derivedTimes, completed: 0 };
        }
        nextFromSchedule = normalized.nextRunAt;
      }

      const wantPause = patch.enabled === false;
      const wantResume = patch.enabled === true;

      if (wantPause) {
        if (existing.state === CRON_JOB_STATE.completed) {
          throw new CronValidationError('已完成任务不能暂停');
        }
        if (existing.state !== CRON_JOB_STATE.paused) {
          validateCronTransition(existing.state, CRON_JOB_STATE.paused);
        }
        updated.state = CRON_JOB_STATE.paused;
        updated.enabled = false;
        updated.nextRunAt = undefined;
        updated.pausedAt = nowMs;
        updated.pausedReason =
          patch.pausedReason ?? existing.pausedReason ?? '用户暂停';
      } else if (wantResume) {
        if (existing.state === CRON_JOB_STATE.completed && !scheduleChanged) {
          throw new CronValidationError(
            '已完成任务需修改调度规则后才能重新启用'
          );
        }
        if (isRepeatExhausted(updated.repeat)) {
          throw new CronValidationError(REPEAT_EXHAUSTED_MESSAGE);
        }
        if (
          existing.state !== CRON_JOB_STATE.completed &&
          existing.state !== CRON_JOB_STATE.scheduled
        ) {
          validateCronTransition(existing.state, CRON_JOB_STATE.scheduled);
        }
        const next =
          nextFromSchedule ?? computeScheduleNextRun(updated.schedule, nowMs);
        if (!next) {
          throw new CronValidationError('任务没有未来发生时点，无法恢复');
        }
        updated.state = CRON_JOB_STATE.scheduled;
        updated.enabled = true;
        updated.nextRunAt = next;
        updated.pausedAt = undefined;
        updated.pausedReason = undefined;
      } else if (scheduleChanged) {
        if (
          existing.state === CRON_JOB_STATE.completed ||
          existing.state === CRON_JOB_STATE.failed
        ) {
          // 仅更新调度规则不静默重新启用；需显式 enabled=true 走 wantResume
          updated.state = existing.state;
          updated.enabled = false;
          updated.nextRunAt = undefined;
          updated.pausedAt = undefined;
          updated.pausedReason = undefined;
        } else if (existing.state === CRON_JOB_STATE.paused) {
          updated.enabled = false;
          updated.nextRunAt = undefined;
        } else if (nextFromSchedule) {
          updated.nextRunAt = nextFromSchedule;
        }
      }

      validateRepeatBounds(updated.repeat);
      if (
        updated.state === CRON_JOB_STATE.scheduled &&
        isRepeatExhausted(updated.repeat)
      ) {
        throw new CronValidationError(REPEAT_EXHAUSTED_MESSAGE);
      }
      updated.updatedAt = Date.now();
      // issue #2071：若 store 支持字段级更新，避免整行 upsert 覆盖并发调度写入
      if (
        'updateJobManagementFields' in this.store &&
        typeof (
          this.store as unknown as {
            updateJobManagementFields?: (
              job: CronJob,
              opts: { updateLifecycle: boolean; updateRepeat: boolean }
            ) => Promise<void>;
          }
        ).updateJobManagementFields === 'function'
      ) {
        await (
          this.store as unknown as {
            updateJobManagementFields: (
              job: CronJob,
              opts: { updateLifecycle: boolean; updateRepeat: boolean }
            ) => Promise<void>;
          }
        ).updateJobManagementFields(updated, {
          updateLifecycle: wantPause || wantResume || scheduleChanged,
          updateRepeat: patch.repeat !== undefined || scheduleChanged,
        });
      } else {
        await this.store.upsertJob(updated);
      }
      this.wake();
      this.emitChange(updated, 'update');
      return updated;
    });
  }

  async pause(id: string, reason?: string): Promise<CronJob | undefined> {
    return serializeManagementWrite(this.store, async () => {
      const existing = await this.store.getJob(id);
      if (!existing) return undefined;
      if (existing.state === CRON_JOB_STATE.paused) return existing;
      await this.store.pauseJob(id, reason);
      this.wake();
      const updated = await this.store.getJob(id);
      this.emitChange(updated ?? existing, 'pause');
      return updated;
    });
  }

  async resume(id: string): Promise<CronJob | undefined> {
    return serializeManagementWrite(this.store, async () => {
      const existing = await this.store.getJob(id);
      if (!existing) return undefined;
      if (existing.state === CRON_JOB_STATE.scheduled) return existing;
      if (existing.state === CRON_JOB_STATE.completed) {
        throw new CronValidationError('已完成任务需修改调度规则后才能重新启用');
      }
      if (isRepeatExhausted(existing.repeat)) {
        throw new CronValidationError(REPEAT_EXHAUSTED_MESSAGE);
      }
      const nextRunAt = computeScheduleNextRun(existing.schedule, this.now());
      if (!nextRunAt) {
        throw new CronValidationError('任务没有未来发生时点，无法恢复');
      }
      await this.store.resumeJob(id, nextRunAt);
      this.wake();
      const updated = await this.store.getJob(id);
      this.emitChange(updated ?? existing, 'resume');
      return updated;
    });
  }

  async runNow(id: string): Promise<CronJobResult> {
    const job = await this.store.getJob(id);
    if (!job) {
      throw new CronServiceError(`任务不存在: ${id}`, 'cron/not-found');
    }
    if (this.options.manualRunner) {
      return this.options.manualRunner(job);
    }
    const { getGlobalCronScheduler } = await import('./GlobalCronScheduler');
    const scheduler = getGlobalCronScheduler();
    if (!scheduler) {
      throw new CronServiceError(
        '调度器未启动，无法立即执行',
        'cron/unavailable'
      );
    }
    return scheduler.runJobNow(job.id);
  }

  private async forgetAlertJob(id: string): Promise<void> {
    try {
      const { getGlobalCronScheduler } = await import('./GlobalCronScheduler');
      getGlobalCronScheduler()?.forgetAlert(id);
    } catch {
      // @ignore-catch — 调度器未启动时无需清理告警状态
    }
  }

  async delete(id: string): Promise<boolean> {
    return serializeManagementWrite(this.store, async () => {
      const existing = await this.store.getJob(id);
      if (!existing) return false;
      await this.store.deleteJob(id);
      await this.forgetAlertJob(id);
      this.wake();
      this.emitChange(existing, 'delete');
      return true;
    });
  }

  /**
   * issue #2275：仅原子删除仍处于 completed 的已结束任务，
   * 避免快照后任务被重新启用/更新时误删。
   */
  async deleteEnded(id: string): Promise<boolean> {
    return serializeManagementWrite(this.store, async () => {
      const existing = await this.store.getJob(id);
      if (!existing || existing.state !== 'completed') return false;
      const deleted = await this.store.deleteJobIfState(id, 'completed');
      if (!deleted) return false;
      await this.forgetAlertJob(id);
      this.wake();
      this.emitChange(existing, 'delete');
      return true;
    });
  }
}

export async function openCronService(
  dbPath: string,
  options: CronServiceOptions = {}
): Promise<CronService> {
  return CronService.open(dbPath, options);
}
