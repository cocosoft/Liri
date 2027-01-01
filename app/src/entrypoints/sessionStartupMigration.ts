/**
 * v0.5.0：启动期一次性单向迁移（旧 v0/v1 → events.jsonl v2）。
 *
 * 双轨金丝雀路由/影子比对/反向导出已退休：仅保留这条极薄的启动升级漏斗。
 * - 先备份旧目录到 `<dataDir>/backups/legacy-v0.4-<timestamp>/<sessionId>`；
 * - 仅迁移还没有内核事件的旧会话；已迁移/空目录跳过；
 * - 单会话失败不阻断其他会话与启动。
 */
import fs from 'fs/promises';
import path from 'path';
import { getLogger } from '@openliri/infra/monitoring';
import {
  resolveScopedDataDir,
  resolveWorktreeHash,
} from '@openliri/infra/environment';
import { JsonlSessionPersistence } from '@openliri/service/session/kernel/JsonlSessionPersistence';
import {
  inventoryLegacySessions,
  type LegacyMigrationBatchItemResult,
} from '@openliri/service/session/kernel/LegacyMigrationBatch';
import { migrateLegacyEventsToKernel } from '@openliri/service/session/kernel/LegacyEventsMigration';
import { migrateLegacyMessagesToKernel } from '@openliri/service/session/kernel/LegacyMessagesMigration';

const logger = getLogger('entrypoints:session-startup-migration');

export interface StartupOneWayMigrationReport {
  backupDir: string;
  total: number;
  migrated: number;
  skippedExisting: number;
  failed: number;
  /** #2929：有损迁移会话数与受影响会话（坏行/非法字段/跳号等） */
  lossy: number;
  lossySessionIds: string[];
  lossyWarnings: Array<{ sessionId: string; warnings: string[] }>;
  items: LegacyMigrationBatchItemResult[];
}

async function copyDirRecursive(source: string, target: string): Promise<void> {
  await fs.mkdir(target, { recursive: true });
  const entries = await fs.readdir(source, { withFileTypes: true });
  for (const entry of entries) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) await copyDirRecursive(from, to);
    else if (entry.isFile()) await fs.copyFile(from, to);
  }
}

export async function runStartupOneWayMigration(options?: {
  dataDir?: string;
  worktreeHash?: string;
  legacySessionsDir?: string;
  backupDir?: string;
  execute?: boolean;
  now?: number;
}): Promise<StartupOneWayMigrationReport> {
  const dataDir = options?.dataDir ?? resolveScopedDataDir();
  const hash = options?.worktreeHash ?? resolveWorktreeHash();
  const legacySessionsDir =
    options?.legacySessionsDir ?? path.join(dataDir, 'sessions', hash);
  const kernelRoot = path.join(dataDir, 'session-kernel');
  const execute = options?.execute !== false;
  const backupDir =
    options?.backupDir ??
    path.join(dataDir, 'backups', `legacy-v0.4-${options?.now ?? Date.now()}`);
  const port = new JsonlSessionPersistence(kernelRoot);
  const inventory = await inventoryLegacySessions({ legacySessionsDir, port });
  const items: LegacyMigrationBatchItemResult[] = [];
  for (const inv of inventory.items) {
    if (inv.status === 'already-migrated') {
      // 内核已存在事件：旧目录仅作为历史兼容壳保留过；按 v0.5.0 退休策略
      // 归档到 backup 后移除活动旧目录（无用户的历史本地数据不再保留旧链回退面）。
      if (execute && inv.legacyFilePath) {
        try {
          const sourceDir = path.dirname(inv.legacyFilePath);
          let sessionJsonExists = true;
          try {
            await fs.access(path.join(sourceDir, 'session.json'));
          } catch {
            sessionJsonExists = false;
          }
          if (sessionJsonExists) {
            await copyDirRecursive(
              sourceDir,
              path.join(backupDir, inv.sessionId)
            );
            await fs.rm(sourceDir, { recursive: true, force: true });
          }
        } catch (error) {
          logger.warn('启动期归档已迁移旧会话目录失败（不阻断启动）', {
            sessionId: inv.sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      items.push({
        sessionId: inv.sessionId,
        status: 'skipped-existing',
        lossy: inv.estimatedLossy,
        appendedEvents: 0,
        warnings: inv.warnings,
      });
      continue;
    }
    if (inv.status === 'empty') {
      items.push({
        sessionId: inv.sessionId,
        status: 'empty',
        lossy: false,
        appendedEvents: 0,
        warnings: inv.warnings,
      });
      continue;
    }
    if (inv.status !== 'ready') {
      items.push({
        sessionId: inv.sessionId,
        status: inv.status === 'unreadable' ? 'unreadable' : 'missing-legacy',
        lossy: inv.estimatedLossy,
        appendedEvents: 0,
        warnings: inv.warnings,
      });
      continue;
    }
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
      // 先备份旧会话目录，再单向迁移；无 session.json 的孤儿/测试目录不迁移（避免污染内核）。
      const sourceDir = path.dirname(inv.legacyFilePath);
      const sessionJson = path.join(sourceDir, 'session.json');
      try {
        await fs.access(sessionJson);
      } catch {
        items.push({
          sessionId: inv.sessionId,
          status: 'missing-legacy',
          lossy: inv.estimatedLossy,
          appendedEvents: 0,
          warnings: [...inv.warnings, 'missing session.json (orphan/test dir skipped)'],
        });
        continue;
      }
      await copyDirRecursive(sourceDir, path.join(backupDir, inv.sessionId));
      const result =
        inv.migrationSource === 'events'
          ? await migrateLegacyEventsToKernel({
              legacyFilePath: inv.legacyFilePath,
              sessionId: inv.sessionId,
              port,
            })
          : await migrateLegacyMessagesToKernel({
              legacyFilePath: inv.legacyFilePath,
              sessionId: inv.sessionId,
              port,
            });
      const status =
        result.status === 'migrated'
          ? 'migrated'
          : result.status === 'skipped-existing'
            ? 'skipped-existing'
            : result.status === 'interrupted'
              ? 'migration-failed'
              : 'empty';
      if (status === 'migrated' || status === 'skipped-existing') {
        // 单向迁移完成后移除活动旧目录（备份已保留），v0.5.0 不再保留可回退双轨
        await fs.rm(sourceDir, { recursive: true, force: true });
      }
      items.push({
        sessionId: inv.sessionId,
        status,
        lossy: result.lossy,
        appendedEvents: result.appendedEvents,
        warnings: result.warnings,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn('启动期迁移单会话失败（继续其他会话）', {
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
  }
  const lossyItems = items.filter((i) => i.lossy === true);
  // #2929：为有损迁移会话落盘可诊断标记（内核会话目录旁车文件）
  for (const item of lossyItems) {
    try {
      const kernelSessionDir = path.join(
        kernelRoot,
        `s_${encodeURIComponent(item.sessionId)}`
      );
      await fs.mkdir(kernelSessionDir, { recursive: true });
      await fs.writeFile(
        path.join(kernelSessionDir, 'migration-lossy.json'),
        JSON.stringify(
          {
            sessionId: item.sessionId,
            lossy: true,
            status: item.status,
            warnings: item.warnings,
            backupDir,
            recordedAt: new Date().toISOString(),
          },
          null,
          2
        ),
        'utf-8'
      );
    } catch (error) {
      logger.warn('写有损迁移标记失败（不阻断启动）', {
        sessionId: item.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return {
    backupDir,
    total: items.length,
    migrated: items.filter((i) => i.status === 'migrated').length,
    skippedExisting: items.filter((i) => i.status === 'skipped-existing').length,
    failed: items.filter((i) => i.status === 'migration-failed').length,
    lossy: lossyItems.length,
    lossySessionIds: lossyItems.map((i) => i.sessionId),
    lossyWarnings: lossyItems.map((i) => ({
      sessionId: i.sessionId,
      warnings: i.warnings.slice(0, 5),
    })),
    items,
  };
}
