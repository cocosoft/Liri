/**
 * 阶段 P3（2026-12-22）：旧会话目录批量迁移预检/执行器。
 *
 * 目录约定：`<legacySessionsDir>/<sessionId>/messages.jsonl`。
 * - `inventoryLegacySessions`：只读预检（不创建新内核目录、不改旧文件）；
 * - `migrateLegacySessionsBatch`：默认 dry-run，仅 `execute: true` 才调用迁移桥写入；
 * - 已有内核事件 / 无旧消息 / 不可读等显式分类，失败不阻断其他会话。
 */
import fs from 'fs/promises';
import path from 'path';
import { getLogger } from '@openliri/infra/monitoring';
import type { SessionPersistencePort } from '../contracts/sessionPersistenceContract';
import { SessionNotFoundError } from '../contracts/sessionPersistenceContract';
import { parseLegacyMessagesJsonl } from './LegacyMessagesMigration';
import { migrateLegacyMessagesToKernel } from './LegacyMessagesMigration';
import {
  migrateLegacyEventsToKernel,
  parseLegacyEventsJsonl,
} from './LegacyEventsMigration';

const logger = getLogger('session:kernel:migrationBatch');

const LEGACY_PROJECTION_FILE = 'messages.jsonl';
const LEGACY_EVENTS_FILE = 'events.jsonl';

export type LegacyInventoryStatus =
  | 'ready'
  | 'already-migrated'
  | 'empty'
  | 'missing-legacy'
  | 'unreadable';

export type LegacyMigrationSource = 'events' | 'messages' | 'none';

export interface LegacySessionInventory {
  sessionId: string;
  /** 实际迁移源文件路径（events.jsonl 或 messages.jsonl） */
  legacyFilePath: string;
  status: LegacyInventoryStatus;
  migrationSource: LegacyMigrationSource;
  legacyMessages: number;
  legacyEvents: number;
  badLines: number;
  estimatedLossy: boolean;
  existingKernelEvents: number | null;
  warnings: string[];
}

export interface LegacyInventoryOptions {
  legacySessionsDir: string;
  port: SessionPersistencePort;
}

export async function inventoryLegacySession(
  sessionId: string,
  legacyFilePath: string,
  port: SessionPersistencePort
): Promise<LegacySessionInventory> {
  const eventsFilePath = path.join(
    path.dirname(legacyFilePath),
    LEGACY_EVENTS_FILE
  );
  const base = {
    sessionId,
    legacyFilePath,
    migrationSource: 'none' as LegacyMigrationSource,
    legacyMessages: 0,
    legacyEvents: 0,
    badLines: 0,
    estimatedLossy: false,
    existingKernelEvents: null as number | null,
    warnings: [] as string[],
  };

  // 1) 旧数据源预检：优先 events.jsonl（v1 事实源），否则 messages.jsonl（v0 投影）
  let source: LegacyMigrationSource = 'none';
  let sourcePath = legacyFilePath;
  let legacyMessages = 0;
  let legacyEvents = 0;
  let badLines = 0;
  let estimatedLossy = false;
  let sourceWarnings: string[] = [];

  let eventsRaw: string | undefined;
  try {
    eventsRaw = await fs.readFile(eventsFilePath, 'utf-8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      logger.warn('inventoryLegacySession: 旧事件日志读取失败', {
        sessionId,
        eventsFilePath,
        error: err instanceof Error ? err.message : String(err),
      });
      return {
        ...base,
        status: 'unreadable',
        warnings: [`旧事件日志读取失败: ${code ?? 'unknown'}`],
      };
    }
  }
  let eventsParsed: ReturnType<typeof parseLegacyEventsJsonl> | null = null;
  if (eventsRaw !== undefined) {
    eventsParsed = parseLegacyEventsJsonl(eventsRaw);
    if (eventsParsed.events.length > 0) {
      source = 'events';
      sourcePath = eventsFilePath;
      legacyEvents = eventsParsed.events.length;
      badLines = eventsParsed.badLines;
      estimatedLossy = eventsParsed.lossy;
      sourceWarnings = [...eventsParsed.warnings];
    }
  }

  if (source === 'none') {
    let messagesRaw: string | undefined;
    try {
      messagesRaw = await fs.readFile(legacyFilePath, 'utf-8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        logger.warn('inventoryLegacySession: 旧投影读取失败', {
          sessionId,
          legacyFilePath,
          error: err instanceof Error ? err.message : String(err),
        });
        return {
          ...base,
          status: 'unreadable',
          warnings: [`旧投影读取失败: ${code ?? 'unknown'}`],
        };
      }
    }
    if (messagesRaw !== undefined) {
      const parsed = parseLegacyMessagesJsonl(messagesRaw);
      source = 'messages';
      sourcePath = legacyFilePath;
      legacyMessages = parsed.messages.length;
      badLines = parsed.badLines;
      estimatedLossy = parsed.badLines > 0;
      sourceWarnings =
        parsed.badLines > 0
          ? [`legacy messages.jsonl 含 ${parsed.badLines} 行坏行`]
          : [];
    } else if (eventsParsed !== null) {
      // 只有 events.jsonl 但无合法事件：按空源处理（保留坏行/lossy 信息）
      source = 'events';
      sourcePath = eventsFilePath;
      badLines = eventsParsed.badLines;
      estimatedLossy = eventsParsed.lossy;
      sourceWarnings = [...eventsParsed.warnings];
    } else {
      return { ...base, status: 'missing-legacy' };
    }
  }

  // 2) 新内核已有事件检查（只读）
  let existingKernelEvents: number | null = null;
  try {
    const reader = await port.openReadOnly(sessionId);
    existingKernelEvents = 0;
    try {
      for await (const _event of reader.readAll()) {
        existingKernelEvents += 1;
      }
    } finally {
      await reader.close();
    }
  } catch (err) {
    if (err instanceof SessionNotFoundError) {
      existingKernelEvents = null;
    } else {
      logger.warn('inventoryLegacySession: 新内核会话读取失败', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return {
        ...base,
        legacyFilePath: sourcePath,
        migrationSource: source,
        status: 'unreadable',
        badLines,
        legacyMessages,
        legacyEvents,
        warnings: [...sourceWarnings, '新内核会话读取失败'],
      };
    }
  }

  const baseResult = {
    ...base,
    legacyFilePath: sourcePath,
    migrationSource: source,
    legacyMessages,
    legacyEvents,
    badLines,
    estimatedLossy,
    existingKernelEvents,
    warnings: sourceWarnings,
  };
  if (existingKernelEvents !== null && existingKernelEvents > 0) {
    return { ...baseResult, status: 'already-migrated' };
  }
  if (legacyMessages === 0 && legacyEvents === 0) {
    return { ...baseResult, status: 'empty' };
  }
  return { ...baseResult, status: 'ready' };
}

export interface LegacyInventoryReport {
  total: number;
  ready: number;
  alreadyMigrated: number;
  empty: number;
  unreadable: number;
  lossy: number;
  items: LegacySessionInventory[];
}

export async function inventoryLegacySessions(
  options: LegacyInventoryOptions
): Promise<LegacyInventoryReport> {
  const { legacySessionsDir, port } = options;
  let entries: string[];
  try {
    entries = await fs.readdir(legacySessionsDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        total: 0,
        ready: 0,
        alreadyMigrated: 0,
        empty: 0,
        unreadable: 0,
        lossy: 0,
        items: [],
      };
    }
    throw err;
  }

  const items: LegacySessionInventory[] = [];
  for (const entry of entries) {
    if (entry.startsWith('.') || entry === 'pid') continue;
    const dir = path.join(legacySessionsDir, entry);
    let isDir = false;
    try {
      isDir = (await fs.stat(dir)).isDirectory();
    } catch (err) {
      logger.warn('inventoryLegacySessions: 条目 stat 失败，跳过', {
        entry,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (!isDir) continue;
    items.push(
      await inventoryLegacySession(
        entry,
        path.join(dir, LEGACY_PROJECTION_FILE),
        port
      )
    );
  }
  items.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  return {
    total: items.length,
    ready: items.filter((i) => i.status === 'ready').length,
    alreadyMigrated: items.filter((i) => i.status === 'already-migrated')
      .length,
    empty: items.filter((i) => i.status === 'empty').length,
    unreadable: items.filter((i) => i.status === 'unreadable').length,
    lossy: items.filter((i) => i.estimatedLossy).length,
    items,
  };
}

export interface LegacyMigrationBatchOptions {
  legacySessionsDir: string;
  port: SessionPersistencePort;
  /** 默认 false（dry-run：只预检不写入） */
  execute?: boolean;
}

export interface LegacyMigrationBatchItemResult {
  sessionId: string;
  status:
    | 'migrated'
    | 'would-migrate'
    | 'skipped-existing'
    | 'empty'
    | 'missing-legacy'
    | 'unreadable'
    | 'migration-failed';
  lossy: boolean;
  appendedEvents: number;
  warnings: string[];
}

export interface LegacyMigrationBatchReport {
  execute: boolean;
  total: number;
  migrated: number;
  wouldMigrate: number;
  skippedExisting: number;
  failed: number;
  lossy: number;
  items: LegacyMigrationBatchItemResult[];
}

export async function migrateLegacySessionsBatch(
  options: LegacyMigrationBatchOptions
): Promise<LegacyMigrationBatchReport> {
  const execute = options.execute === true;
  const inventory = await inventoryLegacySessions({
    legacySessionsDir: options.legacySessionsDir,
    port: options.port,
  });
  const items: LegacyMigrationBatchItemResult[] = [];
  for (const inv of inventory.items) {
    if (inv.status === 'ready') {
      if (!execute) {
        items.push({
          sessionId: inv.sessionId,
          status: 'would-migrate',
          lossy: inv.estimatedLossy,
          appendedEvents: 0,
          warnings: inv.warnings,
        });
        continue;
      }
      try {
        const result =
          inv.migrationSource === 'events'
            ? await migrateLegacyEventsToKernel({
                legacyFilePath: inv.legacyFilePath,
                sessionId: inv.sessionId,
                port: options.port,
              })
            : await migrateLegacyMessagesToKernel({
                legacyFilePath: inv.legacyFilePath,
                sessionId: inv.sessionId,
                port: options.port,
              });
        const mappedStatus =
          result.status === 'migrated'
            ? 'migrated'
            : result.status === 'skipped-existing'
              ? 'skipped-existing'
              : 'empty';
        items.push({
          sessionId: inv.sessionId,
          status:
            result.status === 'interrupted' ? 'migration-failed' : mappedStatus,
          lossy: result.lossy,
          appendedEvents: result.appendedEvents,
          warnings: result.warnings,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.warn('migrateLegacySessionsBatch: 会话迁移失败', {
          sessionId: inv.sessionId,
          error: message,
        });
        items.push({
          sessionId: inv.sessionId,
          status: 'migration-failed',
          lossy: inv.estimatedLossy,
          appendedEvents: 0,
          warnings: [...inv.warnings, message],
        });
      }
      continue;
    }
    items.push({
      sessionId: inv.sessionId,
      status:
        inv.status === 'already-migrated'
          ? 'skipped-existing'
          : inv.status,
      lossy: inv.estimatedLossy,
      appendedEvents: 0,
      warnings: inv.warnings,
    });
  }
  return {
    execute,
    total: items.length,
    migrated: items.filter((i) => i.status === 'migrated').length,
    wouldMigrate: items.filter((i) => i.status === 'would-migrate').length,
    skippedExisting: items.filter((i) => i.status === 'skipped-existing')
      .length,
    failed: items.filter((i) => i.status === 'migration-failed').length,
    lossy: items.filter((i) => i.lossy).length,
    items,
  };
}
