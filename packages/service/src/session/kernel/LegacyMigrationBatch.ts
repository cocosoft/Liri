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

const logger = getLogger('session:kernel:migrationBatch');

const LEGACY_PROJECTION_FILE = 'messages.jsonl';

export type LegacyInventoryStatus =
  | 'ready'
  | 'already-migrated'
  | 'empty'
  | 'missing-legacy'
  | 'unreadable';

export interface LegacySessionInventory {
  sessionId: string;
  legacyFilePath: string;
  status: LegacyInventoryStatus;
  legacyMessages: number;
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
  const base = {
    sessionId,
    legacyFilePath,
    legacyMessages: 0,
    badLines: 0,
    estimatedLossy: false,
    existingKernelEvents: null as number | null,
    warnings: [] as string[],
  };

  // 1) 旧投影预检
  let raw: string;
  try {
    raw = await fs.readFile(legacyFilePath, 'utf-8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return { ...base, status: 'missing-legacy' };
    }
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
  const parsed = parseLegacyMessagesJsonl(raw);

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
        status: 'unreadable',
        badLines: parsed.badLines,
        legacyMessages: parsed.messages.length,
        warnings: ['新内核会话读取失败'],
      };
    }
  }

  const warnings: string[] = [];
  if (parsed.badLines > 0) {
    warnings.push(`legacy messages.jsonl 含 ${parsed.badLines} 行坏行`);
  }
  const baseResult = {
    ...base,
    legacyMessages: parsed.messages.length,
    badLines: parsed.badLines,
    estimatedLossy: parsed.badLines > 0,
    existingKernelEvents,
    warnings,
  };
  if (existingKernelEvents !== null && existingKernelEvents > 0) {
    return { ...baseResult, status: 'already-migrated' };
  }
  if (parsed.messages.length === 0) {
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
    if (entry.startsWith('.')) continue;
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
        const result = await migrateLegacyMessagesToKernel({
          legacyFilePath: inv.legacyFilePath,
          sessionId: inv.sessionId,
          port: options.port,
        });
        items.push({
          sessionId: inv.sessionId,
          status:
            result.status === 'migrated'
              ? 'migrated'
              : result.status === 'skipped-existing'
                ? 'skipped-existing'
                : 'empty',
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
