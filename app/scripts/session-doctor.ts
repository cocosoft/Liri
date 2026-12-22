// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * session-doctor.ts — 会话事件日志只读诊断与基线指标（P0-1，2026-12-21）
 *
 * 目标：在不修改任何会话数据的前提下，回放并检查事件日志中的执行契约违规，
 * 为后续整改提供可重复的基线与回归读数。
 *
 * 默认只读；不写文件、不启动服务、不打开数据库。支持：
 * - 扫描 `<home>/sessions/<partition>/<sessionId>/events.jsonl`
 *   （`--home` 可传数据根或用户根：自动识别 `<home>/sessions` 与 `<home>/data/sessions`）；
 * - 纯函数诊断与指标聚合，供测试/回放/CI 复用；
 * - `--json` 输出机器可读 JSON（不含绝对路径与时间戳，便于作为基线对比）。
 *
 * 用法（app 目录下）：
 *   bun run session:doctor -- --home <dir> [--session <id>] [--exclude-prefix <prefix>]...
 *     [--min-events <n>] [--metrics] [--json]
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'fs';
import { join, resolve, basename, dirname } from 'path';
import { resolveDataDir } from '@openliri/infra/environment';
import type { LiriEvent } from '@modules/session/types/events';
import { isLiriEvent } from '@modules/session/types/events';
import { deriveMessagesFromEvents } from '@modules/session/storage/EventMessageDeriver';

const SUSPENSION_PHASE = {
  suspended: 'suspended',
  resumed: 'resumed',
  expired: 'expired',
  abandoned: 'abandoned',
} as const;

const COMPACTION_PHASE = {
  done: 'done',
} as const;

export type SessionDiagnosticCode =
  | 'TURN_OVERLAP'
  | 'TURN_UNCLOSED'
  | 'SUSPENDED_TURN_ENDED'
  | 'DUPLICATE_TOOL_RESULT'
  | 'ORPHAN_TOOL_RESULT'
  | 'REQUEST_UNCLOSED'
  | 'COMPACTION_NON_MONOTONIC'
  | 'COMPACTION_EMPTY_SUMMARY'
  | 'COMPACTION_NESTED_SUMMARY'
  | 'INVALID_EVENT_LINE'
  | 'PROJECTION_MISMATCH';

export interface SessionDiagnosticViolation {
  code: SessionDiagnosticCode;
  sessionId: string;
  seq?: number;
  turn?: number;
  detail: Record<string, unknown>;
}

export interface SessionDiagnosticCounters {
  events: number;
  turnsStarted: number;
  turnsEnded: number;
  toolCalls: number;
  toolResults: number;
  requestsStarted: number;
  compactionsDone: number;
  openTurns: number;
  overlappingTurns: number;
  suspendedTurnsEnded: number;
  duplicateToolResults: number;
  orphanToolResults: number;
  unclosedRequests: number;
  compactionsNonMonotonic: number;
  compactionsEmptySummary: number;
  compactionsNestedSummary: number;
}

export interface SessionDiagnostic {
  sessionId: string;
  eventCount: number;
  violations: SessionDiagnosticViolation[];
  counters: SessionDiagnosticCounters;
}

export interface SessionMetrics {
  sessions: number;
  events: number;
  turnsStarted: number;
  turnsEnded: number;
  toolCalls: number;
  toolResults: number;
  requestsStarted: number;
  compactionsDone: number;
  openTurns: number;
  overlappingTurns: number;
  suspendedTurnsEnded: number;
  duplicateToolResults: number;
  orphanToolResults: number;
  unclosedRequests: number;
  compactionsNonMonotonic: number;
  compactionsEmptySummary: number;
  compactionsNestedSummary: number;
  violations: number;
}

export interface SessionDoctorFile {
  sessionId: string;
  eventsPath: string;
}

export type ProjectionMismatchKind =
  | 'missing_in_projection'
  | 'missing_in_events'
  | 'content_mismatch'
  | 'last_event_seq_mismatch';

export interface ProjectionMismatch {
  id: string;
  kind: ProjectionMismatchKind;
  detail: Record<string, unknown>;
}

export interface ProjectionParityResult {
  ok: boolean;
  derivedCount: number;
  projectedCount: number;
  mismatches: ProjectionMismatch[];
}

interface ActiveTurn {
  startedSeq: number;
  suspended: boolean;
}

interface CompactionCheckFlags {
  nonMonotonic: boolean;
  emptySummary: boolean;
  nestedSummary: boolean;
}

function numberOr(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function stringOr(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : {};
}

function emptyCounters(): SessionDiagnosticCounters {
  return {
    events: 0,
    turnsStarted: 0,
    turnsEnded: 0,
    toolCalls: 0,
    toolResults: 0,
    requestsStarted: 0,
    compactionsDone: 0,
    openTurns: 0,
    overlappingTurns: 0,
    suspendedTurnsEnded: 0,
    duplicateToolResults: 0,
    orphanToolResults: 0,
    unclosedRequests: 0,
    compactionsNonMonotonic: 0,
    compactionsEmptySummary: 0,
    compactionsNestedSummary: 0,
  };
}

const DOCTOR_SUMMARY_WRAPPER_MARKER = '[Previous conversation summary]';

function hasNestedSummaryMarker(summary: string): boolean {
  const marker = DOCTOR_SUMMARY_WRAPPER_MARKER.toLowerCase();
  let rest = summary.trim();
  if (rest.toLowerCase().startsWith(marker)) {
    rest = rest.slice(DOCTOR_SUMMARY_WRAPPER_MARKER.length).trimStart();
  }
  return rest.toLowerCase().includes(marker);
}

function checkCompaction(data: Record<string, unknown>): CompactionCheckFlags {
  const before = numberOr(data.beforeTokens);
  const after = numberOr(data.afterTokens);
  const summary = typeof data.summary === 'string' ? data.summary.trim() : '';
  const flags: CompactionCheckFlags = {
    nonMonotonic: before !== null && after !== null && after >= before,
    emptySummary: data.summaryEmpty === true || summary.length === 0,
    nestedSummary:
      summary.length > 0 && hasNestedSummaryMarker(summary),
  };
  return flags;
}

export function inspectSessionEvents(
  input: ReadonlyArray<LiriEvent>,
  sessionIdFallback?: string
): SessionDiagnostic {
  const events = [...input].sort((a, b) => a.seq - b.seq);
  const sessionId = events[0]?.sessionId ?? sessionIdFallback ?? 'unknown';
  const violations: SessionDiagnosticViolation[] = [];
  const counters = emptyCounters();
  counters.events = events.length;

  const activeTurns = new Map<number, ActiveTurn>();
  const toolCallsBySeq = new Map<number, string | null>();
  const toolCallIds = new Set<string>();
  const seenResults = new Map<string, number>();
  const openRequests = new Map<number, { seq: number }>();

  for (const event of events) {
    const data = recordOf(event.data);
    const seq = event.seq;
    const turn = numberOr(data.turn);

    if (event.type === 'turn/start') {
      counters.turnsStarted++;
      if (activeTurns.size > 0) {
        counters.overlappingTurns++;
        violations.push({
          code: 'TURN_OVERLAP',
          sessionId,
          seq,
          ...(turn !== null ? { turn } : {}),
          detail: {
            activeTurns: [...activeTurns.keys()],
            newTurn: turn,
            startedSeq: seq,
          },
        });
      }
      if (turn !== null) {
        activeTurns.set(turn, { startedSeq: seq, suspended: false });
      } else {
        activeTurns.set(seq, { startedSeq: seq, suspended: false });
      }
      continue;
    }

    if (event.type === 'turn/end') {
      counters.turnsEnded++;
      const targetTurn = turn ?? [...activeTurns.keys()].at(-1);
      if (targetTurn !== undefined) {
        const active = activeTurns.get(targetTurn);
        if (active?.suspended) {
          counters.suspendedTurnsEnded++;
          violations.push({
            code: 'SUSPENDED_TURN_ENDED',
            sessionId,
            seq,
            turn: targetTurn,
            detail: {
              turn: targetTurn,
              startedSeq: active.startedSeq,
            },
          });
        }
        activeTurns.delete(targetTurn);
      }
      continue;
    }

    if (event.type === 'session/suspension') {
      const phase = stringOr(data.phase);
      const targetTurn = turn ?? [...activeTurns.keys()].at(-1);
      if (targetTurn !== undefined) {
        const active = activeTurns.get(targetTurn);
        if (active) {
          if (phase === SUSPENSION_PHASE.suspended) {
            active.suspended = true;
          } else if (
            phase === SUSPENSION_PHASE.resumed ||
            phase === SUSPENSION_PHASE.expired ||
            phase === SUSPENSION_PHASE.abandoned
          ) {
            active.suspended = false;
          }
        }
      }
      continue;
    }

    if (event.type === 'assistant/tool_call') {
      counters.toolCalls++;
      const toolCallId = stringOr(data.toolCallId);
      toolCallsBySeq.set(seq, toolCallId);
      if (toolCallId) toolCallIds.add(toolCallId);
      continue;
    }

    if (event.type === 'tool/result') {
      counters.toolResults++;
      const toolCallId = stringOr(data.toolCallId);
      const callSeq = numberOr(data.callSeq);
      const resultKey =
        callSeq !== null
          ? `call:${callSeq}`
          : toolCallId
            ? `id:${toolCallId}`
            : `seq:${seq}`;
      const firstSeq = seenResults.get(resultKey);
      if (firstSeq !== undefined) {
        counters.duplicateToolResults++;
        violations.push({
          code: 'DUPLICATE_TOOL_RESULT',
          sessionId,
          seq,
          detail: {
            callSeq,
            toolCallId,
            firstSeq,
            duplicateSeq: seq,
          },
        });
      } else {
        seenResults.set(resultKey, seq);
      }

      const matchedCall =
        (callSeq !== null && toolCallsBySeq.has(callSeq)) ||
        (toolCallId !== null && toolCallIds.has(toolCallId));
      if (!matchedCall) {
        counters.orphanToolResults++;
        violations.push({
          code: 'ORPHAN_TOOL_RESULT',
          sessionId,
          seq,
          detail: {
            callSeq,
            toolCallId,
          },
        });
      }
      continue;
    }

    if (event.type === 'request/start') {
      counters.requestsStarted++;
      openRequests.set(seq, { seq });
      continue;
    }

    if (event.type === 'request/end') {
      const requestId = numberOr(data.requestId);
      if (requestId !== null) openRequests.delete(requestId);
      continue;
    }

    if (event.type === 'context/compaction') {
      const phase = stringOr(data.phase);
      if (phase !== COMPACTION_PHASE.done) continue;
      counters.compactionsDone++;
      const flags = checkCompaction(data);
      if (flags.nonMonotonic) {
        counters.compactionsNonMonotonic++;
        violations.push({
          code: 'COMPACTION_NON_MONOTONIC',
          sessionId,
          seq,
          detail: {
            beforeTokens: numberOr(data.beforeTokens),
            afterTokens: numberOr(data.afterTokens),
          },
        });
      }
      if (flags.emptySummary) {
        counters.compactionsEmptySummary++;
        violations.push({
          code: 'COMPACTION_EMPTY_SUMMARY',
          sessionId,
          seq,
          detail: {
            summaryEmpty: data.summaryEmpty === true,
            hasSummaryField: typeof data.summary === 'string',
          },
        });
      } else if (flags.nestedSummary) {
        counters.compactionsNestedSummary++;
        violations.push({
          code: 'COMPACTION_NESTED_SUMMARY',
          sessionId,
          seq,
          detail: {
            summaryLength: (data.summary as string).length,
          },
        });
      }
    }
  }

  for (const [turnKey, active] of activeTurns) {
    if (active.suspended) continue;
    counters.openTurns++;
    violations.push({
      code: 'TURN_UNCLOSED',
      sessionId,
      turn: turnKey,
      seq: active.startedSeq,
      detail: {
        turn: turnKey,
        startedSeq: active.startedSeq,
      },
    });
  }

  for (const request of openRequests.values()) {
    counters.unclosedRequests++;
    violations.push({
      code: 'REQUEST_UNCLOSED',
      sessionId,
      seq: request.seq,
      detail: { startedSeq: request.seq },
    });
  }

  return {
    sessionId,
    eventCount: events.length,
    violations,
    counters,
  };
}

export function collectSessionMetrics(
  diagnostics: ReadonlyArray<SessionDiagnostic>
): SessionMetrics {
  const totals = emptyCounters();
  let violations = 0;
  for (const diagnostic of diagnostics) {
    violations += diagnostic.violations.length;
    const c = diagnostic.counters;
    totals.events += c.events;
    totals.turnsStarted += c.turnsStarted;
    totals.turnsEnded += c.turnsEnded;
    totals.toolCalls += c.toolCalls;
    totals.toolResults += c.toolResults;
    totals.requestsStarted += c.requestsStarted;
    totals.compactionsDone += c.compactionsDone;
    totals.openTurns += c.openTurns;
    totals.overlappingTurns += c.overlappingTurns;
    totals.suspendedTurnsEnded += c.suspendedTurnsEnded;
    totals.duplicateToolResults += c.duplicateToolResults;
    totals.orphanToolResults += c.orphanToolResults;
    totals.unclosedRequests += c.unclosedRequests;
    totals.compactionsNonMonotonic += c.compactionsNonMonotonic;
    totals.compactionsEmptySummary += c.compactionsEmptySummary;
    totals.compactionsNestedSummary += c.compactionsNestedSummary;
  }
  return {
    sessions: diagnostics.length,
    ...totals,
    violations,
  };
}

/** 解析事件日志根目录：兼容 `<dataRoot>`、`<home>/data` 与直接传入 `sessions` 目录 */
export function resolveSessionsRoot(home?: string): string {
  if (!home) return join(resolveDataDir(), 'sessions');
  const resolved = resolve(home);
  if (basename(resolved) === 'sessions' && existsSync(resolved))
    return resolved;
  // 用户根（如 ~/.pyapp）下 `<home>/sessions` 可能是 persistence 派生目录；
  // 真正事件日志根在 `<home>/data/sessions`，必须优先。
  const nested = join(resolved, 'data', 'sessions');
  if (existsSync(nested)) return nested;
  const direct = join(resolved, 'sessions');
  if (existsSync(direct)) return direct;
  throw new Error(`未找到 sessions 目录：${nested} 或 ${direct}`);
}

export interface SessionFileFilterOptions {
  /** 跳过 sessionId 以任一前缀开头的会话（用于排除历史/测试噪音） */
  excludePrefixes?: readonly string[];
}

/** 列出所有含 events.jsonl 的会话目录（按 sessionId 排序；可过滤单个 session / 前缀） */
export function listSessionEventFiles(
  sessionsRoot: string,
  sessionId?: string,
  filter?: SessionFileFilterOptions
): SessionDoctorFile[] {
  if (!existsSync(sessionsRoot)) return [];
  const files: SessionDoctorFile[] = [];
  for (const partition of readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!partition.isDirectory()) continue;
    if (partition.name.startsWith('.')) continue;
    const partitionDir = join(sessionsRoot, partition.name);
    for (const session of readdirSync(partitionDir, { withFileTypes: true })) {
      if (!session.isDirectory()) continue;
      if (session.name.startsWith('.')) continue;
      if (sessionId && session.name !== sessionId) continue;
      if (
        filter?.excludePrefixes?.some((prefix) =>
          session.name.startsWith(prefix)
        )
      ) {
        continue;
      }
      const eventsPath = join(partitionDir, session.name, 'events.jsonl');
      if (!existsSync(eventsPath)) continue;
      try {
        if (!statSync(eventsPath).isFile()) continue;
      } catch {
        continue;
      }
      files.push({ sessionId: session.name, eventsPath });
    }
  }
  return files.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
}

/** 读取单个 events.jsonl（只读；损坏行如实计数，不静默丢弃） */
export function readSessionEventFile(eventsPath: string): {
  events: LiriEvent[];
  invalidLines: number;
} {
  const content = readFileSync(eventsPath, 'utf-8');
  const events: LiriEvent[] = [];
  let invalidLines = 0;
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isLiriEvent(parsed)) events.push(parsed);
      else invalidLines++;
    } catch {
      invalidLines++;
    }
  }
  return { events, invalidLines };
}

interface ProjectionMessageRecord {
  id: string;
  role?: string;
  content?: string;
  lastEventSeq?: number;
}

function readProjectionMessages(
  messagesPath: string
): ProjectionMessageRecord[] {
  if (!existsSync(messagesPath)) return [];
  const content = readFileSync(messagesPath, 'utf-8');
  const records: ProjectionMessageRecord[] = [];
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object') continue;
      const record = parsed as Record<string, unknown>;
      if (typeof record.id !== 'string' || record.id.length === 0) continue;
      records.push({
        id: record.id,
        ...(typeof record.role === 'string' ? { role: record.role } : {}),
        ...(typeof record.content === 'string'
          ? { content: record.content }
          : {}),
        ...(typeof record.lastEventSeq === 'number'
          ? { lastEventSeq: record.lastEventSeq }
          : {}),
      });
    } catch {
      // 单行损坏由事件诊断/后续修复处理；这里跳过不伪造记录
    }
  }
  return records;
}

/** 事件回放派生消息与 messages.jsonl 投影一致性检查（只读） */
export function checkProjectionParity(
  sessionDir: string
): ProjectionParityResult {
  const eventsPath = join(sessionDir, 'events.jsonl');
  const messagesPath = join(sessionDir, 'messages.jsonl');
  const events = existsSync(eventsPath)
    ? readSessionEventFile(eventsPath).events
    : [];
  const derived = deriveMessagesFromEvents(events, []);
  const projected = readProjectionMessages(messagesPath);
  const derivedById = new Map(derived.map((m) => [m.id, m]));
  const projectedById = new Map(projected.map((m) => [m.id, m]));
  const mismatches: ProjectionMismatch[] = [];

  for (const [id, d] of derivedById) {
    const p = projectedById.get(id);
    if (!p) {
      mismatches.push({
        id,
        kind: 'missing_in_projection',
        detail: { derivedContentLength: (d.content ?? '').length },
      });
      continue;
    }
    if ((d.content ?? '') !== (p.content ?? '')) {
      mismatches.push({
        id,
        kind: 'content_mismatch',
        detail: {
          derivedLength: (d.content ?? '').length,
          projectedLength: (p.content ?? '').length,
        },
      });
    }
    if (
      typeof d.lastEventSeq === 'number' &&
      p.lastEventSeq !== d.lastEventSeq
    ) {
      mismatches.push({
        id,
        kind: 'last_event_seq_mismatch',
        detail: {
          derivedSeq: d.lastEventSeq,
          projectedSeq: p.lastEventSeq ?? null,
        },
      });
    }
  }

  for (const id of projectedById.keys()) {
    if (!derivedById.has(id)) {
      mismatches.push({
        id,
        kind: 'missing_in_events',
        detail: {},
      });
    }
  }

  mismatches.sort(
    (a, b) => a.id.localeCompare(b.id) || a.kind.localeCompare(b.kind)
  );
  return {
    ok: mismatches.length === 0,
    derivedCount: derived.length,
    projectedCount: projected.length,
    mismatches,
  };
}

function appendProjectionViolation(
  diagnostic: SessionDiagnostic,
  sessionDir: string
): void {
  if (!existsSync(join(sessionDir, 'messages.jsonl'))) return;
  const parity = checkProjectionParity(sessionDir);
  if (parity.ok) return;
  diagnostic.violations.push({
    code: 'PROJECTION_MISMATCH',
    sessionId: diagnostic.sessionId,
    detail: {
      derivedCount: parity.derivedCount,
      projectedCount: parity.projectedCount,
      mismatchCount: parity.mismatches.length,
      sample: parity.mismatches.slice(0, 5),
    },
  });
}

/** 目录级诊断：事件不变量 + 投影一致性（只读） */
export function diagnoseSessionDirectory(
  sessionDir: string,
  sessionIdFallback?: string
): SessionDiagnostic {
  const eventsPath = join(sessionDir, 'events.jsonl');
  const { events, invalidLines } = existsSync(eventsPath)
    ? readSessionEventFile(eventsPath)
    : { events: [], invalidLines: 0 };
  const diagnostic = inspectSessionEvents(events, sessionIdFallback);
  if (invalidLines > 0) {
    diagnostic.violations.push({
      code: 'INVALID_EVENT_LINE',
      sessionId: diagnostic.sessionId,
      detail: { invalidLines },
    });
  }
  appendProjectionViolation(diagnostic, sessionDir);
  return diagnostic;
}

export interface SessionDoctorCliOptions {
  home?: string;
  session?: string;
  excludePrefixes: string[];
  minEvents: number;
  metrics: boolean;
  json: boolean;
}

export function parseCliArgs(argv: string[]): SessionDoctorCliOptions {
  const options: SessionDoctorCliOptions = {
    excludePrefixes: [],
    minEvents: 0,
    metrics: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--metrics') options.metrics = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--home') options.home = argv[++i];
    else if (arg.startsWith('--home='))
      options.home = arg.slice('--home='.length);
    else if (arg === '--session') options.session = argv[++i];
    else if (arg.startsWith('--session='))
      options.session = arg.slice('--session='.length);
    else if (arg === '--exclude-prefix') {
      const prefix = argv[++i];
      if (prefix) options.excludePrefixes.push(prefix);
    } else if (arg.startsWith('--exclude-prefix=')) {
      const prefix = arg.slice('--exclude-prefix='.length);
      if (prefix) options.excludePrefixes.push(prefix);
    } else if (arg === '--min-events') {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed) && parsed >= 0) {
        options.minEvents = Math.floor(parsed);
      }
    } else if (arg.startsWith('--min-events=')) {
      const parsed = Number(arg.slice('--min-events='.length));
      if (Number.isFinite(parsed) && parsed >= 0) {
        options.minEvents = Math.floor(parsed);
      }
    }
  }
  return options;
}

function scanSessions(options: SessionDoctorCliOptions): {
  sessionsRoot: string;
  diagnostics: SessionDiagnostic[];
  metrics: SessionMetrics;
  invalidLines: number;
} {
  const sessionsRoot = resolveSessionsRoot(options.home);
  const files = listSessionEventFiles(sessionsRoot, options.session, {
    excludePrefixes: options.excludePrefixes,
  });
  let invalidLines = 0;
  const diagnostics: SessionDiagnostic[] = [];
  for (const file of files) {
    const { events, invalidLines: bad } = readSessionEventFile(file.eventsPath);
    if (options.minEvents > 0 && events.length < options.minEvents) continue;
    invalidLines += bad;
    const diagnostic = inspectSessionEvents(events, file.sessionId);
    if (bad > 0) {
      diagnostic.violations.push({
        code: 'INVALID_EVENT_LINE',
        sessionId: file.sessionId,
        detail: { invalidLines: bad },
      });
    }
    appendProjectionViolation(diagnostic, dirname(file.eventsPath));
    diagnostics.push(diagnostic);
  }
  return {
    sessionsRoot,
    diagnostics,
    metrics: collectSessionMetrics(diagnostics),
    invalidLines,
  };
}

function formatMetricsText(metrics: SessionMetrics): string[] {
  return [
    `会话数: ${metrics.sessions}`,
    `事件数: ${metrics.events}`,
    `违规数: ${metrics.violations}`,
    `未闭合 turn: ${metrics.openTurns}`,
    `重叠 turn: ${metrics.overlappingTurns}`,
    `挂起轮被 turn/end 关闭: ${metrics.suspendedTurnsEnded}`,
    `重复 tool/result: ${metrics.duplicateToolResults}`,
    `孤立 tool/result: ${metrics.orphanToolResults}`,
    `未收口 request: ${metrics.unclosedRequests}`,
    `压缩 done: ${metrics.compactionsDone}`,
    `压缩负收益: ${metrics.compactionsNonMonotonic}`,
    `压缩空摘要: ${metrics.compactionsEmptySummary}`,
    `压缩嵌套摘要: ${metrics.compactionsNestedSummary}`,
  ];
}

function formatDiagnosticsText(
  sessionsRoot: string,
  diagnostics: SessionDiagnostic[]
): string[] {
  const lines: string[] = [`会话事件根（只读）: ${sessionsRoot}`];
  for (const diagnostic of diagnostics) {
    if (diagnostic.violations.length === 0) {
      lines.push(
        `  ✓ ${diagnostic.sessionId}（${diagnostic.eventCount} 事件）`
      );
      continue;
    }
    lines.push(
      `  ✗ ${diagnostic.sessionId}（${diagnostic.eventCount} 事件，${diagnostic.violations.length} 条违规）`
    );
    for (const violation of diagnostic.violations) {
      lines.push(
        `    - ${violation.code}${violation.seq !== undefined ? ` @seq=${violation.seq}` : ''}${
          violation.turn !== undefined ? ` turn=${violation.turn}` : ''
        }`
      );
    }
  }
  const total = diagnostics.reduce((sum, d) => sum + d.violations.length, 0);
  lines.push(`完成：${diagnostics.length} 个会话，${total} 条违规。`);
  return lines;
}

function runCli(): void {
  const options = parseCliArgs(process.argv.slice(2));
  const result = scanSessions(options);
  if (options.json) {
    if (options.metrics) {
      console.log(
        JSON.stringify(
          {
            schemaVersion: 1,
            scope: {
              sessions: result.metrics.sessions,
              sessionFilter: options.session ?? null,
              excludePrefixes: options.excludePrefixes,
              minEvents: options.minEvents,
            },
            metrics: result.metrics,
          },
          null,
          2
        )
      );
    } else {
      console.log(
        JSON.stringify(
          {
            schemaVersion: 1,
            scope: {
              sessions: result.diagnostics.length,
              sessionFilter: options.session ?? null,
              excludePrefixes: options.excludePrefixes,
              minEvents: options.minEvents,
            },
            diagnostics: result.diagnostics,
            metrics: result.metrics,
          },
          null,
          2
        )
      );
    }
    return;
  }
  const lines = options.metrics
    ? [
        `会话事件根（只读）: ${result.sessionsRoot}`,
        ...formatMetricsText(result.metrics),
      ]
    : formatDiagnosticsText(result.sessionsRoot, result.diagnostics);
  for (const line of lines) console.log(line);
}

if (import.meta.main) {
  runCli();
  process.exit(0);
}
