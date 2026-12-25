import fs from 'fs/promises';
import { getLogger } from '@openliri/infra/monitoring';
import { JsonlSessionPersistence } from './JsonlSessionPersistence';
import { SESSION_FORMAT_GENERATION } from '../contracts/sessionPersistenceContract';
import {
  SESSION_FORMAT_V2_GENERATION,
  SESSION_FORMAT_V2_MIGRATIONS,
} from './SessionFormatV2Migration';

const logger = getLogger('session:kernel:format-upgrade');

export type UpgradeSessionFormatAction =
  | 'planned'
  | 'migrated'
  | 'already-current'
  | 'failed';

export interface UpgradeSessionFormatEntry {
  sessionId: string;
  fromGeneration: number | null;
  toGeneration?: number;
  action: UpgradeSessionFormatAction;
  eventCount?: number;
  lastSeq?: number;
  error?: string;
}

export interface UpgradeSessionFormatsReport {
  targetGeneration: number;
  dryRun: boolean;
  sessions: UpgradeSessionFormatEntry[];
  totals: {
    scanned: number;
    planned: number;
    migrated: number;
    alreadyCurrent: number;
    failed: number;
    /** 因 limit 本批未处理的待升级会话数 */
    remaining: number;
  };
}

export interface UpgradeSessionFormatsOptions {
  kernelSessionsDir: string;
  targetGeneration?: number;
  sessionId?: string;
  execute?: boolean;
  /** 单批最多处理多少个待升级会话（已当前代会话不占配额）；默认不限 */
  limit?: number;
  /** 仅演练/测试：允许目标代高于当前生产默认代；生产未切默认时必须显式传入 */
  allowTargetAheadOfDefault?: boolean;
}

/**
 * 2026-12-25：批量升级内核会话格式代际（默认 dry-run；--execute 才触发写打开迁移）。
 * 只使用生产相邻迁移链；单会话失败不阻断其余会话，报告如实给出失败原因。
 */
export async function upgradeKernelSessionFormats(
  options: UpgradeSessionFormatsOptions
): Promise<UpgradeSessionFormatsReport> {
  const target = options.targetGeneration ?? SESSION_FORMAT_V2_GENERATION;
  if (target !== SESSION_FORMAT_V2_GENERATION) {
    throw new Error(
      `upgrade-format 仅支持目标代 v${SESSION_FORMAT_V2_GENERATION}，收到 v${target}`
    );
  }
  if (
    options.execute === true &&
    target > SESSION_FORMAT_GENERATION &&
    options.allowTargetAheadOfDefault !== true
  ) {
    throw new Error(
      `upgrade-format 拒绝执行：目标代 v${target} 高于当前生产默认代 v${SESSION_FORMAT_GENERATION}，` +
        '默认读端口会 fail-closed；请先切换生产默认代，或显式传 allowTargetAheadOfDefault（仅演练/测试）'
    );
  }
  if (
    options.limit !== undefined &&
    (!Number.isInteger(options.limit) || options.limit < 1)
  ) {
    throw new Error(`upgrade-format limit must be a positive integer`);
  }
  const port = new JsonlSessionPersistence(options.kernelSessionsDir, {
    currentGeneration: target,
    migrations: [...SESSION_FORMAT_V2_MIGRATIONS],
  });
  let sessionIds: string[];
  if (options.sessionId) {
    sessionIds = [options.sessionId];
  } else {
    let entries: string[] = [];
    try {
      entries = await fs.readdir(options.kernelSessionsDir);
    } catch (err) {
      // @ignore-catch — 内核会话目录不存在视为没有待升级会话；其他错误继续上抛
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    sessionIds = entries
      .filter((entry) => entry.startsWith('s_'))
      .map((entry) => decodeURIComponent(entry.slice(2)))
      .sort((a, b) => a.localeCompare(b));
  }
  const sessions: UpgradeSessionFormatEntry[] = [];
  const totals = {
    scanned: 0,
    planned: 0,
    migrated: 0,
    alreadyCurrent: 0,
    failed: 0,
    remaining: 0,
  };
  let attemptsThisRun = 0;
  for (const sessionId of sessionIds) {
    try {
      const before = await port.stat(sessionId);
      const fromGeneration = before.generation;
      if (fromGeneration >= target) {
        totals.alreadyCurrent += 1;
        sessions.push({
          sessionId,
          fromGeneration,
          toGeneration: fromGeneration,
          action: 'already-current',
          lastSeq: before.lastSeq,
        });
        continue;
      }
      if (
        options.limit !== undefined &&
        attemptsThisRun >= options.limit
      ) {
        totals.remaining += 1;
        continue;
      }
      attemptsThisRun += 1;
      if (!options.execute) {
        const reader = await port.openReadOnly(sessionId);
        let eventCount = 0;
        let lastSeq = 0;
        try {
          for await (const event of reader.readAll()) {
            eventCount += 1;
            lastSeq = event.seq;
          }
        } finally {
          await reader.close();
        }
        totals.planned += 1;
        sessions.push({
          sessionId,
          fromGeneration,
          toGeneration: target,
          action: 'planned',
          eventCount,
          lastSeq,
        });
      } else {
        const writer = await port.openForWrite(sessionId);
        await writer.close();
        const verified = await port.verifyFormat(sessionId);
        totals.migrated += 1;
        sessions.push({
          sessionId,
          fromGeneration,
          toGeneration: verified.storedGeneration,
          action: 'migrated',
          eventCount: verified.eventCount,
          lastSeq: verified.lastSeq,
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn('upgrade-format 单会话失败', {
        sessionId,
        error: message,
      });
      totals.failed += 1;
      sessions.push({
        sessionId,
        fromGeneration: null,
        action: 'failed',
        error: message,
      });
    }
  }
  totals.scanned = sessions.length;
  return {
    targetGeneration: target,
    dryRun: options.execute !== true,
    sessions,
    totals,
  };
}
