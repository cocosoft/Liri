/**
 * 阶段 P2（2026-12-22）：旧 v0 `messages.jsonl` → 新内核事件日志迁移桥。
 *
 * - 复用既有 `MessageToEventMigrator.convertMessage`（不复制第二套转换规则）；
 * - 坏行/转换失败/skipped 消息显式记录 warnings，并给迁移事件打 `provenance`/`lossy`；
 * - 目标会话已有事件时跳过（不重复追加、不覆盖已有数据）；
 * - 不删除旧文件（迁移可回退）。
 */
import fs from 'fs/promises';
import { getLogger } from '@openliri/infra/monitoring';
import type { LiriEvent } from '../types/events';
import type { Message } from '../types/message';
import type {
  SessionEventInput,
  SessionPersistencePort,
} from '../contracts/sessionPersistenceContract';
import { SessionNotFoundError } from '../contracts/sessionPersistenceContract';
import { MessageToEventMigrator } from '../storage/MessageToEventMigrator';
import type { EventLogStorage } from '../storage/EventLogStorage';

const logger = getLogger('session:kernel:migration');

export const LEGACY_MESSAGES_PROVENANCE = 'legacy-messages-jsonl';

export interface LegacyParseResult {
  messages: Message[];
  badLines: number;
  emptyLines: number;
}

export interface LegacyConvertResult {
  events: SessionEventInput[];
  lossy: boolean;
  warnings: string[];
}

export interface LegacyMigrationReport {
  status: 'migrated' | 'skipped-existing' | 'empty';
  sessionId: string;
  migratedMessages: number;
  generatedEvents: number;
  appendedEvents: number;
  badLines: number;
  lossy: boolean;
  warnings: string[];
}

export function parseLegacyMessagesJsonl(raw: string): LegacyParseResult {
  const messages: Message[] = [];
  let badLines = 0;
  let emptyLines = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) {
      emptyLines += 1;
      continue;
    }
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!parsed || typeof parsed !== 'object') {
        badLines += 1;
        continue;
      }
      messages.push(parsed as Message);
    } catch (err) {
      badLines += 1;
      logger.warn('legacy messages.jsonl 存在无法解析的行（计入 badLines）', {
        lineLength: line.length,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { messages, badLines, emptyLines };
}

/**
 * v0 messages.jsonl 顶层使用 `timestamp`（毫秒数/ISO 字符串），而 MessageToEventMigrator
 * 读取 createdAt/updatedAt/startedAt；此处解析旧时间字段作为 baseTime，避免迁移后
 * 所有事件时间退化为固定基准值（会破坏列表排序/最近活动时间）。
 */
function resolveLegacyMessageTimeMs(message: Message): number | null {
  const raw = message as unknown as {
    timestamp?: unknown;
    startedAt?: unknown;
    createdAt?: unknown;
    updatedAt?: unknown;
  };
  const candidates = [
    raw.startedAt,
    raw.createdAt,
    raw.updatedAt,
    raw.timestamp,
  ];
  for (const value of candidates) {
    if (value instanceof Date) {
      const ms = value.getTime();
      if (Number.isFinite(ms)) return ms;
      continue;
    }
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string') {
      const ms = Date.parse(value);
      if (Number.isFinite(ms)) return ms;
    }
  }
  return null;
}

export function convertLegacyMessagesToEvents(
  messages: readonly Message[],
  sessionId: string
): LegacyConvertResult {
  // convertMessage 不触达 EventLogStorage 的 I/O；用最小 stub 满足构造签名
  const migrator = new MessageToEventMigrator(
    {} as EventLogStorage,
    sessionId,
    'default'
  );
  const events: SessionEventInput[] = [];
  const warnings: string[] = [];
  let nextSeq = 1;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    try {
      const baseTime = resolveLegacyMessageTimeMs(message) ?? 1700000000000;
      const converted = migrator.convertMessage(
        message,
        nextSeq,
        baseTime
      );
      for (const event of converted.events) {
        events.push({
          type: event.type,
          time: event.time,
          data: event.data,
          ...(event.schemaVersion !== undefined
            ? { schemaVersion: event.schemaVersion }
            : {}),
          ...(event.sourceEventSeqs !== undefined
            ? { sourceEventSeqs: event.sourceEventSeqs }
            : {}),
          provenance: LEGACY_MESSAGES_PROVENANCE,
        });
      }
      if (converted.events.length === 0) {
        warnings.push(`message[${i}] 未产生事件（空内容/不支持的 role）`);
      }
      nextSeq = converted.nextSeq;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      warnings.push(`message[${i}] 转换失败: ${reason}`);
      logger.warn('legacy message 转换失败，已跳过', {
        sessionId,
        messageIndex: i,
        reason,
      });
    }
  }
  const lossy = warnings.length > 0;
  if (lossy) {
    for (const event of events) event.lossy = true;
  }
  return { events, lossy, warnings };
}

export interface MigrateLegacyOptions {
  /** 旧 messages.jsonl 文件路径 */
  legacyFilePath: string;
  sessionId: string;
  port: SessionPersistencePort;
}

export async function migrateLegacyMessagesToKernel(
  options: MigrateLegacyOptions
): Promise<LegacyMigrationReport> {
  const { legacyFilePath, sessionId, port } = options;

  // 已有会话：读取事件；非空即视为已迁移（幂等跳过），空日志才允许补迁
  try {
    const reader = await port.openReadOnly(sessionId);
    let existing = 0;
    for await (const _event of reader.readAll()) {
      existing += 1;
      break;
    }
    await reader.close();
    if (existing > 0) {
      return {
        status: 'skipped-existing',
        sessionId,
        migratedMessages: 0,
        generatedEvents: 0,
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
  const parsed = parseLegacyMessagesJsonl(raw);
  if (parsed.messages.length === 0) {
    return {
      status: 'empty',
      sessionId,
      migratedMessages: 0,
      generatedEvents: 0,
      appendedEvents: 0,
      badLines: parsed.badLines,
      lossy: parsed.badLines > 0,
      warnings:
        parsed.badLines > 0
          ? [`legacy messages.jsonl 含 ${parsed.badLines} 行坏行`]
          : [],
    };
  }
  const converted = convertLegacyMessagesToEvents(
    parsed.messages,
    sessionId
  );
  const warnings = [
    ...converted.warnings,
    ...(parsed.badLines > 0
      ? [`legacy messages.jsonl 含 ${parsed.badLines} 行坏行`]
      : []),
  ];
  const lossy = converted.lossy || parsed.badLines > 0;
  if (lossy) {
    for (const event of converted.events) event.lossy = true;
  }

  const handle = await port.openForWrite(sessionId);
  let appended = 0;
  try {
    for (const event of converted.events) {
      const result = await handle.append(event);
      if (!result.ok) {
        throw new Error(
          `append migration event failed: ${result.code} ${result.message}`
        );
      }
      appended += 1;
    }
    await handle.flush();
  } finally {
    await handle.close();
  }
  return {
    status: 'migrated',
    sessionId,
    migratedMessages: parsed.messages.length,
    generatedEvents: converted.events.length,
    appendedEvents: appended,
    badLines: parsed.badLines,
    lossy,
    warnings,
  };
}
