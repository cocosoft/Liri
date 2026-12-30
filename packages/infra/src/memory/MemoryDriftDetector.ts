/**
 * MemoryDriftDetector — 记忆外部漂移检测
 *
 * P2-7: 对标 hermes-agent 外部漂移检测。
 * 通过 checksum 校验检测 tool/shell/manual 对记忆文件的意外修改。
 *
 * 检测到漂移→备份 .bak.\<ts\> →拒绝变异→告警
 */
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'fs';
import { createHash } from 'crypto';
import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('memory:driftDetector');

export interface DriftSnapshot {
  filePath: string;
  checksum: string;
  size: number;
  mtime: number;
  /** P2-7 fix: 保存原始内容，用于恢复 */
  originalContent: Buffer;
}

export class MemoryDriftDetector {
  private snapshots = new Map<string, DriftSnapshot>();

  /** 拍摄快照 */
  snapshot(filePath: string): DriftSnapshot | null {
    if (!existsSync(filePath)) return null;
    try {
      const content = readFileSync(filePath);
      const snap: DriftSnapshot = {
        filePath,
        checksum: createHash('sha256').update(content).digest('hex'),
        size: content.length,
        mtime: Date.now(),
        originalContent: content,
      };
      this.snapshots.set(filePath, snap);
      return snap;
    } catch (err) {
      // KB-DRIFT-SNAP-LOG（2026-08-29）：快照读取失败静默 null → 漂移检测跳过该文件
      logger.warn('记忆快照读取失败', {
        filePath,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /**
   * 检查漂移：文件被外部修改但 checksum 不匹配。
   *
   * GitHub #159：记忆目录存在主应用 / CLI / MCP / 同步任务等多个合法写入方，
   * 外部修改通常是**更新的合法内容**而非损坏。默认只观测并采纳外部内容（刷新
   * 快照），不得把旧快照写回覆盖新内容；仅当调用方显式传 `restore: true` 时才
   * 备份并回滚（保留给明确需要防篡改的场景）。
   */
  check(
    filePath: string,
    options: { restore?: boolean } = {}
  ): { drifted: boolean; reason: string } {
    const snap = this.snapshots.get(filePath);
    if (!snap) return { drifted: false, reason: 'no snapshot' };
    if (!existsSync(filePath)) {
      this.snapshots.delete(filePath);
      return { drifted: true, reason: 'file deleted externally' };
    }

    try {
      const content = readFileSync(filePath);
      const currentChecksum = createHash('sha256')
        .update(content)
        .digest('hex');
      if (currentChecksum !== snap.checksum) {
        if (options.restore === true) {
          const bakPath = `${filePath}.bak.${Date.now()}`;
          writeFileSync(bakPath, content);
          try {
            writeFileSync(filePath, snap.originalContent);
          } catch (restoreError) {
            // #2282：回滚写入失败不得静默吞掉/伪装备份成功
            logger.warn('memoryDrift:restoreFailed', {
              filePath,
              error:
                restoreError instanceof Error
                  ? restoreError.message
                  : String(restoreError),
            });
            return {
              drifted: true,
              reason: `Checksum mismatch; restore failed: ${
                restoreError instanceof Error
                  ? restoreError.message
                  : String(restoreError)
              }. Backup saved to ${bakPath}`,
            };
          }
          this.snapshot(filePath);
          logger.warn('memoryDrift:restored', { filePath });
          logger.warn('memoryDrift:detected', {
            filePath,
            expected: snap.checksum.slice(0, 8),
            actual: currentChecksum.slice(0, 8),
            backup: bakPath,
          });
          return {
            drifted: true,
            reason: `Checksum mismatch. Backup saved to ${bakPath}`,
          };
        }

        // 默认：采纳外部新内容（跨进程合法写入），刷新快照，绝不回滚
        this.snapshot(filePath);
        logger.warn('memoryDrift:adoptedExternalChange', {
          filePath,
          previous: snap.checksum.slice(0, 8),
          current: currentChecksum.slice(0, 8),
        });
        return {
          drifted: true,
          reason: 'Checksum mismatch. Adopted external content',
        };
      }
      return { drifted: false, reason: 'checksum match' };
    } catch (err) {
      return { drifted: true, reason: `Read error: ${String(err)}` };
    }
  }

  /** 删除快照 */
  remove(filePath: string): void {
    this.snapshots.delete(filePath);
  }

  /** 获取所有被快照的文件 */
  getTrackedFiles(): string[] {
    return [...this.snapshots.keys()];
  }
}

/** P2-7: 全局单例 */
let _detector: MemoryDriftDetector;
export function getMemoryDriftDetector(): MemoryDriftDetector {
  if (!_detector) _detector = new MemoryDriftDetector();
  return _detector;
}
