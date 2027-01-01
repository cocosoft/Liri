// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * RunLogger — Agent 循环运行日志记录器
 *
 * Phase 2 新增。对标 loop-engineering-main 的 loop-run-log.md。
 * 在每次 TAORLoop.run() 结束时记录结构化运行数据到 JSONL 文件。
 * 使用 Promise 链写入队列串行化，防止并发写入交错。
 */

import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
// C1（2026-10-09）：run id 熵源改用 crypto
import { formatApplicationDateKey } from '@openliri/infra/config';
import { randomIdSuffix } from '@openliri/infra/utils/common';
import { join } from 'node:path';
import { resolveDataDir } from '@openliri/infra/environment';

/** 停止原因类型 */
type StopReason = 'completed' | 'aborted' | 'error' | 'timeout' | 'max_turns';

/**
 * 细粒度 TAOR trace 条目（U 类增强：每步骤/每工具调用持久化）
 * 与 RunLogEntry（run 汇总）同写当天 JSONL，用 type 字段区分。
 */
export interface TAORTraceEntry {
  type: 'step' | 'tool' | 'loop';
  runId: string;
  sessionId: string;
  ts: string;
  /** 轮次（仅 step/tool） */
  turn?: number;
  /** 阶段名（仅 step） */
  phase?: string;
  /** 步骤/工具名称 */
  name?: string;
  /** 步骤描述 */
  description?: string;
  /** 状态：enter/ok/error */
  status?: string;
  /** 耗时（ms） */
  durationMs?: number;
  /** 工具参数摘要（截断） */
  argsHead?: string;
  /** 工具结果摘要（截断） */
  resultHead?: string;
  /** 错误信息 */
  error?: string;
  /** 循环事件（仅 type=loop）：start/end/detected/compressed/... */
  event?: string;
}

/** 运行日志条目 */
interface RunLogEntry {
  runId: string;
  sessionId: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  turnCount: number;
  reason: StopReason;
  tokenUsage: {
    input: number;
    output: number;
    total: number;
    cacheRead: number;
    cacheCreation: number;
  };
  toolCalls: {
    total: number;
    unique: number;
    failed: number;
    topTools: Array<{ name: string; count: number }>;
  };
  compressions: {
    count: number;
    totalTokensSaved: number;
    avgRatio: number;
  };
  loopDetections: {
    warnings: number;
    criticals: number;
  };
  errorRecoveries: {
    count: number;
    byType: Record<string, number>;
  };
  cost: {
    estimatedUsd: number;
    modelName: string;
  };
  featureFlags: {
    phase1: boolean;
    phase2: boolean;
  };
}

/** 默认日志目录 */
function getRunLogsDir(): string {
  return join(resolveDataDir(), 'run-logs');
}

/** 当天日志文件路径（dir 缺省为默认 run-logs） */
function getDailyLogPath(dir: string = getRunLogsDir()): string {
  const today = formatApplicationDateKey(); // YYYY-MM-DD（应用时区）
  return join(dir, `${today}.jsonl`);
}

export interface RunFailureDiagnosis {
  runId: string;
  sessionId?: string;
  stopReason?: string;
  firstDivergentSeq: number;
  firstDivergentTurn: number | null;
  firstDivergentEntry: TAORTraceEntry;
  probes: number;
  savedPath?: string;
  bounded: { totalEntries: number; capturedEntries: number };
}

function isDivergentTraceEntry(entry: TAORTraceEntry): boolean {
  if (entry.status === 'error' || entry.status === 'failed') return true;
  if (entry.error) return true;
  if (
    entry.type === 'loop' &&
    (entry.event === 'detected' ||
      entry.event === 'error' ||
      entry.event === 'circuit_breaker')
  ) {
    return true;
  }
  return false;
}

/**
 * #2906：对 trace 时间轴做二分定位首次异常条目（O(log N) 探针 + 线性后缀扫描有界）。
 * 利用单调谓词「后缀中存在异常」在有序 trace 上二分最早位置。
 */
export function bisectFirstDivergentTrace(
  entries: readonly TAORTraceEntry[],
  isDivergent: (entry: TAORTraceEntry) => boolean = isDivergentTraceEntry
): {
  index: number;
  entry: TAORTraceEntry;
  probes: number;
} | null {
  if (entries.length === 0) return null;
  const suffixHasDivergent = new Array<boolean>(entries.length + 1).fill(false);
  for (let i = entries.length - 1; i >= 0; i--) {
    suffixHasDivergent[i] =
      suffixHasDivergent[i + 1] === true || isDivergent(entries[i]!);
  }
  if (!suffixHasDivergent[0]) return null;
  let lo = 0;
  let hi = entries.length - 1;
  let probes = 0;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    probes += 1;
    if (suffixHasDivergent[mid] === true) hi = mid;
    else lo = mid + 1;
  }
  return { index: lo, entry: entries[lo]!, probes };
}

export const bisectFirstDivergentEntry = bisectFirstDivergentTrace;

export class RunLogger {
  private writeQueue: Promise<void> = Promise.resolve();
  private dir: string;

  constructor(dir?: string) {
    this.dir = dir ?? getRunLogsDir();
  }

  /**
   * 记录一条运行日志
   * 使用 Promise 链串行化写入，防止多会话并发交错。
   * .catch() 确保 writeQueue 始终 resolved，后续写入不会被阻断。
   */
  async record(entry: RunLogEntry): Promise<void> {
    this.writeQueue = this.writeQueue
      .then(() => this._ensureDir())
      .then(() => this._appendToFile(entry))
      .catch((err) => {
        // 日志写入失败不应影响主流程，使用 process.stderr 避免循环依赖 Logger
        process.stderr.write(`[RunLogger] write failed: ${String(err)}\n`);
      });
    return this.writeQueue;
  }

  /**
   * 确保日志目录存在
   */
  private async _ensureDir(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
  }

  /**
   * 记录一条细粒度 TAOR trace（每步骤/每工具调用）
   * 与 run 汇总同写当天 JSONL（type 字段区分），保证时序一致。
   */
  async recordTrace(entry: TAORTraceEntry): Promise<void> {
    this.writeQueue = this.writeQueue
      .then(() => this._ensureDir())
      .then(() => this._appendToFile(entry))
      .catch((err) => {
        process.stderr.write(
          `[RunLogger] trace write failed: ${String(err)}\n`
        );
      });
    return this.writeQueue;
  }

  /**
   * 追加一行 JSON 到当天日志文件
   */
  private async _appendToFile(
    entry: RunLogEntry | TAORTraceEntry
  ): Promise<void> {
    const line = JSON.stringify(entry) + '\n';
    // 2026-12-08 修复：写入必须与 `_ensureDir()` 使用同一个 `this.dir`。
    // 原实现固定走默认 `resolveDataDir()/run-logs` ⇒ 构造时传自定义 dir 会
    // “建 A 目录、写 B 目录”，trace 全部 ENOENT 静默丢失（真机测试日志实证）。
    await appendFile(getDailyLogPath(this.dir), line, 'utf-8');
  }

  /**
   * #2906：读取指定 run 的 trace 并二分定位首次异常轮次/条目，结构化落盘到 diagnostics 目录。
   * 成功 run（stopReason 非失败且无异常条目）返回 null 且不写入。
   */
  async diagnoseRunFailure(
    runId: string,
    options: { stopReason?: string; logFile?: string } = {}
  ): Promise<RunFailureDiagnosis | null> {
    if (!runId) return null;
    const failedStop =
      options.stopReason !== undefined &&
      options.stopReason !== 'completed';
    try {
      await this.writeQueue;
      const logFile = options.logFile ?? getDailyLogPath(this.dir);
      let raw: string;
      try {
        raw = await readFile(logFile, 'utf-8');
      } catch {
        // @ignore-catch — 日志文件不存在时返回 null，不阻断查询
        return null;
      }
      const entries: TAORTraceEntry[] = [];
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (parsed['runId'] !== runId) continue;
          if (
            parsed['type'] === 'step' ||
            parsed['type'] === 'tool' ||
            parsed['type'] === 'loop'
          ) {
            entries.push(parsed as unknown as TAORTraceEntry);
          }
        } catch {
          // @ignore-catch — 单行 JSON 损坏不影响其余 trace 定位
          // 单行 JSON 损坏不影响其余 trace 定位
        }
      }
      if (entries.length === 0) return null;
      const found = bisectFirstDivergentTrace(entries);
      if (!found && !failedStop) return null;
      const fallbackIndex = entries.length - 1;
      const index = found?.index ?? fallbackIndex;
      const entry = found?.entry ?? entries[fallbackIndex]!;
      const diagnosis: RunFailureDiagnosis = {
        runId,
        sessionId: entry.sessionId,
        ...(options.stopReason ? { stopReason: options.stopReason } : {}),
        firstDivergentSeq: index,
        firstDivergentTurn:
          typeof entry.turn === 'number' ? entry.turn : null,
        firstDivergentEntry: entry,
        probes: found?.probes ?? 0,
        bounded: {
          totalEntries: entries.length,
          capturedEntries: Math.min(entries.length, 3),
        },
      };
      try {
        const diagnosticsDir = join(this.dir, 'diagnostics');
        await mkdir(diagnosticsDir, { recursive: true });
        const savedPath = join(
          diagnosticsDir,
          `${runId.replace(/[^A-Za-z0-9_.-]/g, '_')}.json`
        );
        await writeFile(
          savedPath,
          JSON.stringify(diagnosis, null, 2),
          'utf-8'
        );
        diagnosis.savedPath = savedPath;
      } catch {
        // @ignore-catch — 诊断落盘失败不覆盖已定位结果
        // 诊断落盘失败不覆盖已定位结果
      }
      return diagnosis;
    } catch {
      // @ignore-catch — 诊断查询失败返回 null，不阻断主流程
      return null;
    }
  }

  /**
   * 生成运行 ID
   */
  static generateRunId(sessionId: string): string {
    return `run_${sessionId}_${Date.now()}_${randomIdSuffix(7)}`;
  }
}

/** 工厂函数 */
export function createRunLogger(dir?: string): RunLogger {
  return new RunLogger(dir);
}
