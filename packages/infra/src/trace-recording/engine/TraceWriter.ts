/**
 * Trace 写入器
 *
 * JSONL 格式写入器，按日轮换文件（`trace_YYYY-MM-DD.jsonl`）。
 * 使用异步文件追加，支持并发写入（锁机制）。
 *
 * ⚠️ **观测层**（2026-09-23，Spec `trajectory-single-source-convergence.md` v0.2 裁决 D1）：
 * 本模块落盘的 `traces/` 数据**不可作为业务判据**——模型可见输入/用量的唯一权威是
 * `events.jsonl`（用量 = `metric/timing`，压缩区间 = `context/compaction`）。
 * 业务模块禁止 import `trace-recording`（详见 `.trae/rules/architecture.md` §3.14）。
 *
 * **保留策略**：**不在本文件实现**（避免第二套清理机制，CS01/§3.11 实现唯一性）——
 * 统一由 [`session/ArtifactRetention.ts`](../session/ArtifactRetention.ts) 负责：
 * `DEFAULT_ARTIFACT_RETENTION.traceKeepDays = 7`（按 mtime 判龄，匹配
 * `trace_*.jsonl`，由 `SessionGateway.startPruneInterval` 的 5 分钟节拍驱动）。
 * 本写入器只做"按日轮换"，删除动作一律由上面那个唯一入口执行。
 *
 * **凭据**：落盘前已由拦截层剥离（`sanitizeHeaders` 整值脱敏 + `sanitizeUrl` 查参脱敏）。
 * 2026-12-01（§8.10）：拦截层只覆盖 **headers / URL**，请求体内（模型输入/工具结果）仍可能
 * 携带凭据（实测 `trace_2026-11-27.jsonl` 残留 46 处预签名 URL 的 STS token）⇒ 落盘前对
 * 整行再做一次已知秘密形态脱敏（与 `MessageService` 同一规则表）。
 *
 * 参考：claude-tap 的 TraceWriter (Python 实现)
 */

import fs from 'fs';
import path from 'path';
import type { TraceRecord } from '../types';
import { redactSecretsFully } from '../../security/scanner/secret/index.js';

import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
const logger = getLogger('trace-recording:engine:TraceWriter');

/** TraceWriter 统计 */
export interface WriterStats {
  totalWritten: number;
  currentFileSize: number;
  currentDate: string;
}

/**
 * JSONL Trace 写入器
 */
export class TraceWriter {
  private traceDir: string;
  private currentDate: string = '';
  private filePath: string = '';
  private writeQueue: Promise<void> = Promise.resolve();
  private totalWritten = 0;

  /**
   * @param traceDir 录制存储目录
   */
  constructor(traceDir: string) {
    this.traceDir = traceDir;
    if (!fs.existsSync(traceDir)) {
      fs.mkdirSync(traceDir, { recursive: true });
    }
  }

  /**
   * 写入一条录制记录
   * @param record 录制记录
   */
  async write(record: TraceRecord): Promise<void> {
    this.writeQueue = this.writeQueue.then(() => this.doWrite(record));
    return this.writeQueue;
  }

  /**
   * 执行写入操作
   */
  private async doWrite(record: TraceRecord): Promise<void> {
    try {
      // v5 方案 3.3：按记录发起时刻选文件（timestamp 即发起时刻），
      // 而非写入时刻——长流跨午夜时 pending/completed 同文件，读取去重才有效。
      const today = (record.timestamp || new Date().toISOString()).slice(0, 10);
      if (today !== this.currentDate) {
        this.rotateFile(today);
      }

      // §8.10（2026-12-01）：整行脱敏覆盖请求体/响应体；只替换已知秘密形态，
      // 不改写其它内容（trace 仍是调试数据，保留非敏感语义）。
      const { text: safeLine, hit } = redactSecretsFully(
        JSON.stringify(record)
      );
      if (hit) {
        logger.warn('trace:secret_redacted', { recordId: record.id });
      }
      fs.appendFileSync(this.filePath, safeLine + '\n', 'utf-8');
      this.totalWritten++;
    } catch (err) {
      // 磁盘满/目录被删除等场景：记录日志但不抛出，避免中断 fetch 调用链
      logger.error('trace:write_failed', {
        error: err instanceof Error ? err.message : String(err),
        recordId: record.id,
      });
    }
  }

  /**
   * 轮换文件
   * @param date 日期字符串 (YYYY-MM-DD)
   */
  private rotateFile(date: string): void {
    this.currentDate = date;
    this.filePath = path.join(this.traceDir, `trace_${date}.jsonl`);
    // 确保文件存在
    try {
      if (!fs.existsSync(this.filePath)) {
        fs.writeFileSync(this.filePath, '', 'utf-8');
      }
    } catch (err) {
      logger.error('trace:rotate_file_failed', {
        error: err instanceof Error ? err.message : String(err),
        filePath: this.filePath,
      });
    }
  }

  /**
   * 读取某日的所有记录
   * @param date 日期字符串 (YYYY-MM-DD)
   * @returns 记录列表
   */
  readRecordsByDate(date: string): TraceRecord[] {
    const filePath = path.join(this.traceDir, `trace_${date}.jsonl`);
    if (!fs.existsSync(filePath)) {
      return [];
    }

    const content = fs.readFileSync(filePath, 'utf-8');
    // v5 方案 3.3：按 id 去重（completed 覆盖 pending），再按 timestamp 降序
    const byId = new Map<string, TraceRecord>();
    for (const line of content.split('\n').filter(Boolean)) {
      try {
        const rec = JSON.parse(line) as TraceRecord;
        byId.set(rec.id, rec);
      } catch (err) {
        // 忽略无效行

        handleError(err, {
          module: 'trace-recording:engine',
          action: 'readRecordsParseLine',
        });
      }
    }
    return Array.from(byId.values()).sort((a, b) =>
      b.timestamp.localeCompare(a.timestamp)
    );
  }

  /**
   * 读取所有记录
   * @returns 记录列表
   */
  readAllRecords(): TraceRecord[] {
    if (!fs.existsSync(this.traceDir)) {
      return [];
    }

    // v5 方案 3.3：按 id 去重（completed 覆盖 pending），再按 timestamp 降序
    const byId = new Map<string, TraceRecord>();
    const files = fs
      .readdirSync(this.traceDir)
      .filter((f) => f.startsWith('trace_') && f.endsWith('.jsonl'))
      .sort();

    for (const file of files) {
      const filePath = path.join(this.traceDir, file);
      const content = fs.readFileSync(filePath, 'utf-8');
      for (const line of content.split('\n').filter(Boolean)) {
        try {
          const rec = JSON.parse(line) as TraceRecord;
          byId.set(rec.id, rec);
        } catch (err) {
          // 忽略无效行

          handleError(err, {
            module: 'trace-recording:engine',
            action: 'readRecordsFromPath',
          });
        }
      }
    }
    return Array.from(byId.values()).sort((a, b) =>
      b.timestamp.localeCompare(a.timestamp)
    );
  }

  /**
   * 获取可用日期列表
   * @returns 日期字符串数组
   */
  getAvailableDates(): string[] {
    if (!fs.existsSync(this.traceDir)) {
      return [];
    }
    return fs
      .readdirSync(this.traceDir)
      .filter((f) => f.startsWith('trace_') && f.endsWith('.jsonl'))
      .map((f) => f.replace('trace_', '').replace('.jsonl', ''))
      .sort()
      .reverse();
  }

  /**
   * 获取当前写入统计
   * @returns 统计快照
   */
  getStats(): WriterStats {
    let currentFileSize = 0;
    if (this.filePath && fs.existsSync(this.filePath)) {
      currentFileSize = fs.statSync(this.filePath).size;
    }
    return {
      totalWritten: this.totalWritten,
      currentFileSize,
      currentDate: this.currentDate,
    };
  }

  /**
   * 关闭写入器（等待写入队列完成）
   */
  async close(): Promise<void> {
    await this.writeQueue;
  }
}
