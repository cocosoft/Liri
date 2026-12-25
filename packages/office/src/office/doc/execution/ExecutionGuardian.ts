/**
 * 执行守护者 —— 原子操作包装器
 * 所有写操作套用临时文件 + 重命名策略
 * Phase 1 必须包含（方案 §5.1.8）
 *
 * 阶段 2（2026-12-25）增强：
 * - 临时文件保留目标扩展名（`<name>.tmp-<stamp><ext>`），供 officecli 按扩展名识别格式；
 * - 可选多级历史：写入 `<output>/.office-history/<sessionId>/<timestamp>-<filename>`
 *   并在 `manifest.json` 记录操作、前后 sha256、来源会话/轮次标识与变更摘要；
 * - `undo(target, { version })` 支持按历史版本回滚（0=最近一次），无历史时回落单级 `.backup`。
 */
import * as fs from 'fs';
import { createHash } from 'node:crypto';
import { basename, dirname, extname, join } from 'node:path';
import { AppError } from '@openliri/infra/error/types';
import { getLogger } from '@openliri/kernel/loggerFacade.js';
import {
  allocateHistoryBackup,
  appendHistoryEntry,
  findHistoryEntryForUndo,
  removeHistoryEntriesForTarget,
  resolveOfficeHistoryRoot,
  type OfficeHistoryEntry,
} from './OfficeHistoryStore';

const logger = getLogger('doc:execution');

export interface GuardedWriteHistoryOptions {
  /** 历史根目录（缺省 `<output>/.office-history`） */
  root?: string;
  /** 会话标识（决定子目录） */
  sessionId?: string;
  /** 操作标签（写入 manifest.label） */
  label?: string;
  turn?: number;
  toolUseId?: string;
  /** 额外元数据（可延迟求值，在写成功后求值并写入 manifest.metadata） */
  metadata?: Record<string, unknown> | (() => Record<string, unknown>);
}

export interface GuardedWriteOptions {
  history?: GuardedWriteHistoryOptions;
}

export interface GuardedWriteResult {
  targetPath: string;
  beforeSha256: string | null;
  afterSha256: string;
  beforeBytes: number;
  afterBytes: number;
  /** 历史条目 id（仅启用 history 且 manifest 写入成功时存在） */
  historyEntryId?: string;
  /** 历史备份文件名（相对会话目录；新建文件无备份） */
  historyBackupFile?: string | null;
}

export interface OfficeUndoOptions {
  /** 0 = 最近一次（默认），1 = 倒数第二次…… */
  version?: number;
  historyRoot?: string;
}

export interface OfficeUndoResult {
  targetPath: string;
  restored: true;
  historyEntryId?: string;
  operation?: string;
  label?: string;
  timestamp?: number;
}

function sha256Of(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * 执行守护者
 * 对文档的 create/edit/render 操作提供原子性保证
 */
export class ExecutionGuardian {
  /** 与目标同目录、保留扩展名的临时文件路径 */
  private buildTmpPath(targetPath: string): string {
    const ext = extname(targetPath);
    const stamp = `${process.pid}-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 8)}`;
    return join(
      dirname(targetPath),
      `${basename(targetPath, ext)}.tmp-${stamp}${ext}`
    );
  }

  /**
   * 原子化写操作
   * 流程：备份 → 写入临时文件 → 成功后重命名 → 失败则回滚
   */
  async guardedWrite(
    operation: 'create' | 'edit' | 'render',
    targetPath: string,
    execute: (tmpPath: string) => Promise<void>,
    options?: GuardedWriteOptions
  ): Promise<GuardedWriteResult> {
    const tmpPath = this.buildTmpPath(targetPath);
    const backupPath = targetPath + '.backup';
    const existed = fs.existsSync(targetPath);
    const beforeBuf = existed ? fs.readFileSync(targetPath) : null;
    const beforeSha256 = beforeBuf ? sha256Of(beforeBuf) : null;
    const beforeBytes = beforeBuf ? beforeBuf.length : 0;

    const history = options?.history;
    let historyRoot = '';
    let historySessionId = '';
    let historyBackupFile: string | null = null;
    let historyBackupAbs: string | null = null;
    let historyTimestamp = Date.now();
    if (history) {
      historyRoot = history.root ?? resolveOfficeHistoryRoot();
      historySessionId = history.sessionId ?? 'default';
      if (existed) {
        const allocated = allocateHistoryBackup(
          historyRoot,
          historySessionId,
          targetPath,
          Date.now()
        );
        fs.copyFileSync(targetPath, allocated.absPath);
        historyBackupFile = allocated.backupFile;
        historyBackupAbs = allocated.absPath;
        historyTimestamp = allocated.timestamp;
      }
    }

    // 备份已有文件：启用多级历史时由 .office-history 承担备份（不再写单级 .backup，
    // 避免失败尝试覆盖/遗留旧 .backup）；未启用历史时保持原单级 .backup 语义。
    if (existed && !history) {
      fs.copyFileSync(targetPath, backupPath);
      logger.debug('文件已备份', { target: targetPath, backup: backupPath });
    }

    try {
      // 写入临时文件
      await execute(tmpPath);

      // 验证输出文件存在且非空
      if (!fs.existsSync(tmpPath) || fs.statSync(tmpPath).size === 0) {
        throw new AppError(
          '操作输出文件为空',
          'EXECUTION' as any,
          'HIGH' as any,
          'DOC_COMMAND_FAILED'
        );
      }

      const afterBuf = fs.readFileSync(tmpPath);
      const afterSha256 = sha256Of(afterBuf);
      const afterBytes = afterBuf.length;

      // 原子重命名
      fs.renameSync(tmpPath, targetPath);

      // D-8 修复：保留 backup 供 undo 撤销使用（原删除后 undo 永远"无可用备份"）。
      // 下次 guardedWrite 会重新覆盖 backup，无累积风险。
      logger.info('文件操作完成', { operation, target: targetPath });

      let historyEntryId: string | undefined;
      if (history) {
        const id = `h-${historyTimestamp}-${Math.random().toString(36).slice(2, 8)}`;
        const metadata =
          typeof history.metadata === 'function'
            ? history.metadata()
            : history.metadata;
        const entry: OfficeHistoryEntry = {
          id,
          timestamp: historyTimestamp,
          sessionId: historySessionId,
          targetPath,
          fileName: basename(targetPath),
          backupFile: historyBackupFile,
          operation,
          ...(history.label ? { label: history.label } : {}),
          ...(typeof history.turn === 'number'
            ? { turn: history.turn }
            : {}),
          ...(history.toolUseId ? { toolUseId: history.toolUseId } : {}),
          beforeSha256,
          afterSha256,
          beforeBytes,
          afterBytes,
          ...(metadata && Object.keys(metadata).length > 0
            ? { metadata }
            : {}),
        };
        try {
          const removed = appendHistoryEntry(
            historyRoot,
            historySessionId,
            entry
          );
          historyEntryId = id;
          if (removed.length > 0) {
            logger.info('历史保留上限触发，已清理旧备份', {
              sessionId: historySessionId,
              removed: removed.map((item) => item.id),
            });
          }
        } catch (err) {
          // 目标文件已原子写入；清单失败不反转为"编辑失败"（避免报告与磁盘状态不一致）
          logger.warn('历史清单写入失败（目标已写入，但本次无法按历史撤销）', {
            target: targetPath,
            error: String(err),
          });
        }
      }

      return {
        targetPath,
        beforeSha256,
        afterSha256,
        beforeBytes,
        afterBytes,
        ...(historyEntryId ? { historyEntryId } : {}),
        ...(history ? { historyBackupFile } : {}),
      };
    } catch (err) {
      // 失败清理：删除临时文件与本轮历史备份
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // @ignore-catch — 失败清理不覆盖主错误
      }
      if (historyBackupAbs) {
        try {
          fs.rmSync(historyBackupAbs, { force: true });
        } catch {
          // @ignore-catch — 备份清理失败不覆盖主错误
        }
      }
      // 启用历史时目标文件从未被替换（原子 rename 未发生）⇒ 不回写旧备份，
      // 避免把编辑期间外部写入的新内容覆盖掉（并发版本校验失败场景）。
      if (!history && existed && fs.existsSync(backupPath)) {
        fs.renameSync(backupPath, targetPath);
        logger.info('文件已回滚', { target: targetPath });
      }
      throw err;
    }
  }

  /**
   * 撤销编辑：优先按多级历史回滚（`options.version` 指定第 N 近），
   * 无历史清单时回落到单级 `.backup`。
   */
  async undo(
    targetPath: string,
    options?: OfficeUndoOptions
  ): Promise<OfficeUndoResult> {
    const historyRoot = options?.historyRoot ?? resolveOfficeHistoryRoot();
    const version = options?.version ?? 0;
    const located = findHistoryEntryForUndo(historyRoot, targetPath, version);
    if (located) {
      const { entry, sessionId, backupAbsPath } = located;
      if (!backupAbsPath) {
        throw new AppError(
          '无更早版本可恢复（该次操作为新建文件），无法撤销',
          'EXECUTION' as any,
          'LOW' as any,
          'DOC_NO_BACKUP'
        );
      }
      if (!fs.existsSync(backupAbsPath)) {
        throw new AppError(
          '历史备份文件缺失，无法撤销',
          'EXECUTION' as any,
          'LOW' as any,
          'DOC_NO_BACKUP'
        );
      }
      // 原子恢复：先复制到同目录临时文件，再重命名覆盖目标
      const restoreTmp = `${targetPath}.undo-${process.pid}-${Date.now()}.tmp`;
      try {
        fs.copyFileSync(backupAbsPath, restoreTmp);
        fs.renameSync(restoreTmp, targetPath);
      } catch (err) {
        try {
          fs.rmSync(restoreTmp, { force: true });
        } catch {
          // @ignore-catch — 清理失败不覆盖主错误
        }
        throw err;
      }
      // 回滚到该版本前状态：该条目及其后的更新条目一并失效（避免下次 undo 反向回到新版本）
      removeHistoryEntriesForTarget(historyRoot, targetPath, entry.timestamp);
      logger.info('文档已按历史版本撤销', {
        target: targetPath,
        historyEntryId: entry.id,
        sessionId,
      });
      return {
        targetPath,
        restored: true,
        historyEntryId: entry.id,
        operation: entry.operation,
        ...(entry.label ? { label: entry.label } : {}),
        timestamp: entry.timestamp,
      };
    }

    const backupPath = targetPath + '.backup';
    if (!fs.existsSync(backupPath)) {
      throw new AppError(
        '无可用备份，无法撤销',
        'EXECUTION' as any,
        'LOW' as any,
        'DOC_NO_BACKUP'
      );
    }
    fs.renameSync(backupPath, targetPath);
    logger.info('文档已撤销', { target: targetPath });
    return { targetPath, restored: true };
  }
}
