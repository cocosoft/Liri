/**
 * 阶段 P3（2026-12-22）：旧 v1 `events.jsonl` → 新内核事件日志迁移桥。
 *
 * - 逐行解析旧事件（坏行/字段非法计入 badLines，不中断其余事件）；
 * - 旧 seq 非单调/跳号显式记录 warnings 并标记 lossy；
 * - 目标会话已有事件时跳过（不重复追加、不覆盖已有数据）；
 * - 不删除旧文件（迁移可回退）；新内核按顺序重新分配 seq。
 */
import fs from 'fs/promises';
import { getLogger } from '@openliri/infra/monitoring';
import type { LiriEvent } from '../types/events';
import type {
  SessionEventInput,
  SessionPersistencePort,
} from '../contracts/sessionPersistenceContract';
import { SessionNotFoundError } from '../contracts/sessionPersistenceContract';

const logger = getLogger('session:kernel:legacyEvents');

export const LEGACY_EVENTS_PROVENANCE = 'legacy-events-jsonl';

export interface LegacyEventsParseResult {
  events: LiriEvent[];
  badLines: number;
  emptyLines: number;
  warnings: string[];
  lossy: boolean;
}

function isValidLegacyEvent(value: unknown): value is LiriEvent {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.type === 'string' &&
    rec.type.length > 0 &&
    typeof rec.seq === 'number' &&
    Number.isFinite(rec.seq) &&
    rec.seq >= 1 &&
    typeof rec.time === 'number' &&
    Number.isFinite(rec.time) &&
    rec.data !== undefined &&
    rec.data !== null &&
    typeof rec.data === 'object'
  );
}

export function parseLegacyEventsJsonl(raw: string): LegacyEventsParseResult {
  const events: LiriEvent[] = [];
  const warnings: string[] = [];
  let badLines = 0;
  let emptyLines = 0;
  let lastSeq = 0;
  let lossy = false;
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) {
      emptyLines += 1;
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      badLines += 1;
      lossy = true;
      logger.warn('legacy events.jsonl 存在无法解析的行（计入 badLines）', {
        lineNumber: i + 1,
        lineLength: line.length,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (!isValidLegacyEvent(parsed)) {
      badLines += 1;
      lossy = true;
      warnings.push(`line[${i + 1}] 字段非法，已跳过`);
      continue;
    }
    if (parsed.seq <= lastSeq) {
      badLines += 1;
      lossy = true;
      warnings.push(
        `line[${i + 1}] seq 非单调（${parsed.seq} <= ${lastSeq}），已跳过`
      );
      continue;
    }
    if (lastSeq > 0 && parsed.seq !== lastSeq + 1) {
      lossy = true;
      warnings.push(
        `line[${i + 1}] seq 跳号（${lastSeq} -> ${parsed.seq}）`
      );
    }
    lastSeq = parsed.seq;
    events.push(parsed);
  }
  return { events, badLines, emptyLines, warnings, lossy };
}

export interface MigrateLegacyEventsOptions {
  /** 旧 events.jsonl 文件路径 */
  legacyFilePath: string;
  sessionId: string;
  port: SessionPersistencePort;
}

export interface LegacyEventsMigrationReport {
  status: 'migrated' | 'skipped-existing' | 'empty' | 'interrupted';
  sessionId: string;
  legacyEvents: number;
  appendedEvents: number;
  badLines: number;
  lossy: boolean;
  warnings: string[];
}

export async function migrateLegacyEventsToKernel(
  options: MigrateLegacyEventsOptions
): Promise<LegacyEventsMigrationReport> {
  const { legacyFilePath, sessionId, port } = options;

  try {
    const reader = await port.openReadOnly(sessionId);
    let existing = 0;
    try {
      for await (const _event of reader.readAll()) {
        existing += 1;
        break;
      }
    } finally {
      await reader.close();
    }
    if (existing > 0) {
      return {
        status: 'skipped-existing',
        sessionId,
        legacyEvents: 0,
        appendedEvents: 0,
        badLines: 0,
        lossy: false,
        warnings: [],
      };
    }
  } catch (err) {
    if (!(err instanceof SessionNotFoundError)) throw err;
  }

  const raw = await fs.readFile(legacyFilePath, 'utf-8');
  const parsed = parseLegacyEventsJsonl(raw);
  if (parsed.events.length === 0) {
    return {
      status: 'empty',
      sessionId,
      legacyEvents: 0,
      appendedEvents: 0,
      badLines: parsed.badLines,
      lossy: parsed.lossy,
      warnings: parsed.warnings,
    };
  }

  const inputs: SessionEventInput[] = parsed.events.map((event) => ({
    type: event.type,
    time: event.time,
    data: event.data,
    ...(event.schemaVersion !== undefined
      ? { schemaVersion: event.schemaVersion }
      : {}),
    ...(event.sourceEventSeqs !== undefined
      ? { sourceEventSeqs: event.sourceEventSeqs }
      : {}),
    provenance: LEGACY_EVENTS_PROVENANCE,
    ...(parsed.lossy ? { lossy: true } : {}),
  })) as SessionEventInput[];

  let appendedEvents = 0;
  const warnings = [...parsed.warnings];
  let interrupted = false;
  const handle = await port.openForWrite(sessionId);
  try {
    for (const input of inputs) {
      const result = await handle.append(input);
      if (!result.ok) {
        interrupted = true;
        warnings.push(
          `追加中断于第 ${appendedEvents + 1} 条事件: ${result.code} ${result.message}`
        );
        break;
      }
      appendedEvents += 1;
    }
  } finally {
    await handle.close();
  }

  return {
    status: interrupted ? 'interrupted' : 'migrated',
    sessionId,
    legacyEvents: parsed.events.length,
    appendedEvents,
    badLines: parsed.badLines,
    lossy: parsed.lossy || interrupted,
    warnings,
  };
}
