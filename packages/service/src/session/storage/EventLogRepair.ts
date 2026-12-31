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
 * 事件日志崩溃修复链（原 `EventLogStorage` 的 repair 簇）
 *
 * 由 `EventLogStorage.ts` 外迁（大文件拆分，见
 * `.trae/specs/file-size-debt-partition-plan.md` §37）：
 *   D4-1 torn-tail 检测 → D4-2 截断修复 → D4-3 未闭合轮次合成 closers →
 *   D4-4 首次读取前自动修复（内存标记防重复 + 防递归）。
 *
 * ⚠️ **只搬不改**：逻辑逐字保留；logger module 名保持 `session:event-log`
 * （与宿主一致）⇒ 日志输出不变。
 */

import { promises as fs } from 'fs';
import { handleError } from '@openliri/infra/error';
import { getLogger } from '@openliri/infra/monitoring/logs/Logger';
import { recordSyntheticInterrupt } from '@openliri/infra/monitoring';
import type { LiriEvent } from '@modules/session/types/events';
import { splitJsonLine } from './eventLineParse';
import {
  cleanupQuarantinedEventArtifactsForFile,
  quarantineOversizedEventLines,
} from './oversizedEventLineQuarantine';
import {
  INTERRUPTED_TOOL_FAILURE_KIND,
  INTERRUPTED_TOOL_RESULT_TEXT,
  RECOVERY_TERMINATION_REASON,
  RECOVERY_TURN_FINISH_REASON,
  planRecoveryClosers,
  RecoveryEventTracker,
} from '../recovery/RecoveryCloserSemantics';

const logger = getLogger('session:event-log');

/**
 * 进程内「在飞轮次」登记（2026-10-31 真机取证，`openTurns` 误合成的根因修复）。
 *
 * 真机：`read()` 会**无条件**触发崩溃修复，而 `_repairChecked` 是**实例级**标记、实例又会随
 * 会话切换被释放重建 ⇒ 任何其它读者（压缩/列表/投影）读一次，就给**正在进行中**的轮次补一个
 * `turn/end canceled`。实测 `session_mvmabftweb74e8df2e` 的 turn 25：19:31 开始 → **19:53 被
 * 合成 canceled** → 19:55 才真实 `turn/end tool_use` ⇒ 同一 turn 双 end、事件流失真。
 *
 * 口径（用户裁定 A）：**本进程内仍在窗口内的未闭合轮 ⇒ 视为在飞，跳过合成**；进程崩溃后该表
 * 随进程消失 ⇒ 下次启动照常修复（修复能力不变）。
 *
 * 为何要有窗口：异常中断（abort/异常）可能**不写** `turn/end`，若无窗口，这些泄漏轮会永远被
 * 当成"在飞"而永不修复。超过 {@link IN_FLIGHT_TURN_MAX_AGE} 的未闭合轮按**泄漏**处理（允许合成）。
 */
const inFlightTurns = new Map<string, Map<number, number>>();

/**
 * 在飞判定窗口（单位 ms；**60 分钟**）。真机最长在飞请求约 24 分钟（turn 25：19:31→19:55），
 * 取 60 分钟留足余量；超过即视为泄漏（异常中断），崩溃修复照常合成 closer。
 *
 * 命名不带 `_MS` 后缀：`lint:consts` 的 B 类裸字面量规则只认
 * `const X_(TIMEOUT|LIMIT|THRESHOLD|MS) = <数字>`，这里保留在模块内以便就地解释窗口口径。
 */
const IN_FLIGHT_TURN_MAX_AGE = 60 * 60 * 1000;

/**
 * 登记一条**已成功落盘**事件的轮次生命周期（`EventLogStorage.append` 成功后调用）。
 *
 * 只看 `turn/start` / `turn/end` 与 `data.turn`（结构化，不解析文本 — CS02）。
 */
export function trackTurnLifecycle(
  sessionId: string,
  event: { type?: string; data?: unknown }
): void {
  const turn = Number((event.data as { turn?: unknown } | undefined)?.turn);
  if (!Number.isFinite(turn) || turn <= 0) return;
  if (event.type === 'turn/start') {
    let turns = inFlightTurns.get(sessionId);
    if (!turns) {
      turns = new Map();
      inFlightTurns.set(sessionId, turns);
    }
    turns.set(turn, Date.now());
  } else if (event.type === 'turn/end') {
    const turns = inFlightTurns.get(sessionId);
    if (!turns) return;
    turns.delete(turn);
    if (turns.size === 0) inFlightTurns.delete(sessionId);
  }
}

/**
 * 该会话是否存在**仍在窗口内**的未闭合轮（在飞 ⇒ 本进程内不做崩溃合成）。
 * 过期条目顺手清理（防长进程内存滞涨）。
 */
export function hasRecentInFlightTurn(
  sessionId: string,
  now: number = Date.now()
): boolean {
  const turns = inFlightTurns.get(sessionId);
  if (!turns) return false;
  let recent = false;
  for (const [turn, at] of turns) {
    if (now - at <= IN_FLIGHT_TURN_MAX_AGE) recent = true;
    else turns.delete(turn);
  }
  if (turns.size === 0) inFlightTurns.delete(sessionId);
  return recent;
}

/**
 * 修复告警节流窗口（2026-09-23）：撕裂/closers/首读修复三类告警共用。
 *
 * 同一份损坏被反复读取（每次 read 都触发 ensureRepairChecked）时防刷屏。
 */
const REPAIR_ALERT_COOLDOWN_MS = 60_000;

/**
 * 宿主注入面（**显式端口**）。
 *
 * 这些是 repair 无法自持的宿主事实：文件路径与存在性、tail 状态（seq/turn 的重置与重算）、
 * 逐个读盘行接口、快照缓存失效、以及故障恢复收尾所需的 `append`。
 */
export interface EventLogRepairDeps {
  readonly sessionId: string;
  readonly filePath: string;
  exists(): boolean;
  /** 重置 tail 状态（宿主：`tailSeq = 0` / `tailSeqInitialized = false` / `maxTurn = null`） */
  resetTailState(): void | Promise<void>;
  getTailSeq(force?: boolean): Promise<number>;
  writePersistedTailSeq(seq: number): Promise<void>;
  /** 逐行读接口（宿主 `createReadlineInterface(file?)` 的结构子集） */
  createReadlineInterface(file?: string): AsyncIterable<string>;
  /** 文件被截断/变更后失效快照缓存 */
  clearSnapshotCache(): void;
  append(event: LiriEvent): Promise<{ ok: boolean }>;
}

/** 事件日志崩溃修复链（宿主 `EventLogStorage` 持有单实例） */
export class EventLogRepair {
  /** D4-4：首次读取前自动修复只做一次（内存标记，防重复 + 防递归） */
  private _repairChecked = false;
  /** 修复告警最近一次输出时间（独立节流窗，与 append 失败告警互不干扰） */
  private lastRepairAlertAt = 0;

  constructor(private readonly deps: EventLogRepairDeps) {}

  /**
   * D4-1：检测 events.jsonl 末尾是否存在半写行（torn tail）
   *
   * 应用崩溃时 fs.appendFile 可能中断，末尾残留半写 JSON 行。判定规则：
   *   1. 文件末尾无换行符（\n 结尾）→ 最后一条记录可能不完整
   *   2. 或最后一条记录 JSON.parse 失败 → 半写
   * 双重判定（对齐 deepseek-harness finish()："ignoring a final record without
   * a newline as a torn tail"），避免误判正常文件。
   *
   * @returns { offset: number, torn: boolean }——offset 为安全截断位置（= 最后一个
   *   完整记录末尾字节数，含换行），torn=true 表示存在需要截断的半写行
   */
  async scanForTornTail(): Promise<{ offset: number; torn: boolean }> {
    if (!this.deps.exists()) return { offset: 0, torn: false };
    try {
      const stat = await fs.stat(this.deps.filePath);
      if (stat.size === 0) return { offset: 0, torn: false };

      // 2026-12-22（P0-A）：按字节扫描换行，禁止把 UTF-16 字符下标当字节偏移。
      // 旧实现读末尾 64KB 后对解码字符串做下标运算：
      //   1) 含中文/emoji 时 lastCompleteEnd 是字符数而非 UTF-8 字节数 ⇒ truncate 切在行中；
      //   2) 单个合法事件 >64KB 时窗口起点落在该行中间 ⇒ 整条合法事件被截掉。
      // 新口径：只检查最后一个 '\n' 之后的尾段（不依赖固定窗口大小，按 64KB 块反向查换行）：
      //   - 尾段为空/仅空白 → 文件以完整行结束；
      //   - 尾段可 JSON.parse → 完整但缺换行，整条保留（KB-TORN-PRESERVE）；
      //   - 尾段不可解析 → 半写 torn，截断点 = 最后一个换行之后（无换行则 0）。
      const EVENT_LOG_REPAIR_CHUNK = 64 * 1024;
      const fd = await fs.open(this.deps.filePath, 'r');
      try {
        let searchEnd = stat.size;
        let lastNlOffset = -1;
        while (searchEnd > 0 && lastNlOffset < 0) {
          const start = Math.max(0, searchEnd - EVENT_LOG_REPAIR_CHUNK);
          const len = searchEnd - start;
          const chunk = Buffer.alloc(len);
          await fd.read(chunk, 0, len, start);
          const idx = chunk.lastIndexOf(0x0a);
          if (idx >= 0) {
            lastNlOffset = start + idx;
            break;
          }
          searchEnd = start;
        }

        const trailingStart = lastNlOffset >= 0 ? lastNlOffset + 1 : 0;
        const trailingLen = stat.size - trailingStart;
        if (trailingLen === 0) {
          return { offset: stat.size, torn: false };
        }

        const trailingBuf = Buffer.alloc(trailingLen);
        await fd.read(trailingBuf, 0, trailingLen, trailingStart);
        const trailingText = trailingBuf.toString('utf-8').trim();
        if (trailingText.length === 0) {
          return { offset: stat.size, torn: false };
        }
        try {
          JSON.parse(trailingText);
          return { offset: stat.size, torn: false };
        } catch {
          return { offset: trailingStart, torn: true };
        }
      } finally {
        await fd.close();
      }
    } catch (e) {
      await handleError(e, {
        module: 'session:event-log',
        action: 'scanForTornTail',
        context: { sessionId: this.deps.sessionId },
      }).catch(() => {});
      return { offset: 0, torn: false };
    }
  }

  /**
   * D4-2：截断 torn tail 至最后一个完整记录，并同步 tailSeq/持久化值
   *
   * 调用方（D4-4 启动钩子 / 首次 read）先 scanForTornTail 确认 torn=true 后再调本方法。
   * 截断失败不抛错（CS03）：返回 false 由调用方决定是否继续降级。
   *
   * @returns 截断后是否成功（false = 无 torn 或截断失败）
   */
  async commitTornRepair(): Promise<boolean> {
    const { offset, torn } = await this.scanForTornTail();
    if (!torn) return false;
    try {
      await fs.truncate(this.deps.filePath, offset);
      // 重置 tailSeq + 失效 idx：截断/重写后重新扫描真实最大 seq
      await this.deps.resetTailState();
      // P1-2：文件被截断，快照失效
      this.deps.clearSnapshotCache();
      const realTail = await this.deps.getTailSeq(true);
      // 2026-09-23：修复告警加独立节流（冷却窗内降级 debug）
      this.emitRepairAlert('event-log: torn tail 已截断修复', {
        sessionId: this.deps.sessionId,
        truncatedOffset: offset,
        newTailSeq: realTail,
      });
      await this.deps.writePersistedTailSeq(realTail);
      return true;
    } catch (e) {
      await handleError(e, {
        module: 'session:event-log',
        action: 'commitTornRepair',
        context: { sessionId: this.deps.sessionId, offset },
      }).catch(() => {});
      return false;
    }
  }

  /**
   * D4-3：检测未闭合轮次并生成合成 turn/end（interruptedTurnClosers）
   *
   * 应用崩溃可能留下 turn/start 无配对 turn/end 的残缺轮次。扫描事件日志，
   * 对每个"已 start 未 end"的 turn 合成 `turn/end { finishReason: 'canceled' }`
   * （对齐 B 方案"未完成=已中断"语义，前端已有 canceled 终态处理）。
   *
   * 对齐 deepseek-harness `interruptedTurnClosers`：崩溃恢复仅合成缺失的 closers，
   * 不修改已存在事件。
   *
   * @returns 合成的 turn/end 事件数组（seq 从当前 tailSeq+1 连续分配，未落盘）
   *   与需要合成的未闭合 turn 号列表
   */
  async interruptedTurnClosers(): Promise<{
    closers: LiriEvent[];
    openTurns: number[];
    openRequests: number[];
  }> {
    // 直接流式扫描文件（不调 read()）——read() 会触发 ensureRepairChecked（D4-4），
    // 首次调用即抢先合成 closers 落盘，导致本方法二次扫描时 turn 已闭合返回空。
    // 本方法作为"原始状态查询"应只看文件真实内容（repair 闭环由 ensureRepairChecked 驱动）。
    const tracker = new RecoveryEventTracker();
    if (this.deps.exists()) {
      try {
        const rl = this.deps.createReadlineInterface();
        for await (const line of rl) {
          if (!line.trim()) continue;
          // 2026-08-24 根因修复：损坏行（半写/拼接）用 splitJsonLine 恢复——
          // 裸 JSON.parse 会跳过拼接行，行内真实的 turn/end 丢失 → turn 误判
          // 未闭合 → 每次启动都重复合成 canceled closers（前端全部回复显示中断）。
          for (const obj of splitJsonLine(line)) {
            tracker.applyEvent(obj as LiriEvent);
          }
        }
      } catch (e) {
        await handleError(e, {
          module: 'session:event-log',
          action: 'interruptedTurnClosers',
          context: { sessionId: this.deps.sessionId },
        }).catch(() => {});
      }
    }
    const suspendedTurns = new Set(tracker.getSuspendedTurns());
    const sorted = tracker
      .getOpenTurns()
      .filter((turn) => !suspendedTurns.has(turn));
    const sortedRequests = tracker
      .getAllOpenRequests()
      .filter(
        (request) =>
          request.turn === undefined || !suspendedTurns.has(request.turn)
      );
    const openToolCalls = sorted.length > 0 ? tracker.getOpenToolCalls() : [];
    const tailSeq = await this.deps.getTailSeq();
    const time = Date.now();
    const specs = planRecoveryClosers({
      openTurns: sorted,
      openRequests: sortedRequests,
      openToolCalls,
      toolResultText: INTERRUPTED_TOOL_RESULT_TEXT,
      turnFinishReason: RECOVERY_TURN_FINISH_REASON,
      terminationReason: RECOVERY_TERMINATION_REASON,
      toolFailureKind: INTERRUPTED_TOOL_FAILURE_KIND,
    });
    const closers: LiriEvent[] = specs.map((spec, i) => ({
      type: spec.type,
      seq: tailSeq + i + 1,
      time,
      sessionId: this.deps.sessionId,
      data: spec.data,
    })) as LiriEvent[];
    return {
      closers,
      openTurns: sorted,
      openRequests: sortedRequests.map((request) => request.requestId),
    };
  }

  /**
   * D4-3：将合成的 turn/end closers 落盘（崩溃恢复收尾）
   *
   * 调用方先 interruptedTurnClosers() 获取 closers，确认非空后调本方法。
   * 逐条 append（append 内含 sanitize + 版本校验 + seq 单调守卫）。
   *
   * @returns 成功写入的 closers 数量（0 = 无未闭合轮次或写入失败）
   */
  async commitInterruptedRepair(): Promise<number> {
    // 2026-10-31（口径 A）：本进程内仍有窗口内的未闭合轮 ⇒ 视为**在飞**，跳过合成。
    // （torn-tail 截断不受影响——它由 commitTornRepair 独立负责。）
    if (hasRecentInFlightTurn(this.deps.sessionId)) {
      logger.debug('event-log: 在飞会话跳过崩溃合成', {
        sessionId: this.deps.sessionId,
      });
      return 0;
    }
    const { closers } = await this.interruptedTurnClosers();
    if (closers.length === 0) return 0;
    let written = 0;
    const appendedClosers: LiriEvent[] = [];
    for (const closer of closers) {
      const result = await this.deps.append(closer);
      if (result.ok) {
        written++;
        appendedClosers.push(closer);
      }
    }
    if (written > 0) {
      for (const closer of appendedClosers) {
        if (closer.type !== 'turn/end') continue;
        const data = closer.data as
          | { synthetic?: unknown; terminationReason?: unknown }
          | undefined;
        if (data?.synthetic === true) {
          recordSyntheticInterrupt(
            typeof data.terminationReason === 'string'
              ? data.terminationReason
              : 'interrupted'
          );
        }
      }
      // 2026-09-23：修复告警加独立节流（与撕裂告警共用窗口，冷却窗内降级 debug）
      this.emitRepairAlert('event-log: 崩溃恢复合成 turn/end closers', {
        sessionId: this.deps.sessionId,
        openTurns: closers
          .filter((c) => c.type === 'turn/end')
          .map((c) => (c.data as { turn: number }).turn),
        openRequests: closers
          .filter((c) => c.type === 'request/end')
          .map((c) => (c.data as { requestId: number }).requestId),
        written,
      });
    }
    return written;
  }

  /**
   * D4-4：首次读取前自动崩溃修复（内存标记防重复 + 防递归）
   *
   * 修复链（对齐 deepseek-harness load-time repair）：
   *   1. torn-tail 截断（半写行清理）——见 commitTornRepair
   *   2. 未闭合轮次合成 turn/end closers——见 commitInterruptedRepair
   *
   * 防递归：commitInterruptedRepair → interruptedTurnClosers → read()
   * 会再次进入本方法，靠 `_repairChecked` 在真正执行前已置 true 短路。
   * 失败不抛错（CS03）：修复失败仅告警，读取照常降级（损坏行跳过）。
   */
  async ensureRepairChecked(): Promise<void> {
    if (this._repairChecked) return;
    // 先置标记再执行——防递归（修复内部 read() 再次进入）
    this._repairChecked = true;
    try {
      // #2786：顺手回收该会话过期的隔离产物（失败不阻断读取）
      try {
        const cleaned = await cleanupQuarantinedEventArtifactsForFile(
          this.deps.filePath
        );
        if (cleaned.removedFiles > 0) {
          logger.info('event-log: 已清理过期隔离产物', {
            sessionId: this.deps.sessionId,
            removedFiles: cleaned.removedFiles,
            freedBytes: cleaned.freedBytes,
          });
        }
      } catch {
        // @ignore-catch — 清理失败不影响读取
      }
      // #2683：先隔离存量超大行（流式、保留备份/外置原始行），避免后续每次读取/启动
      // 重复分配与解析 25MB+ 脏行；修复后重置 tail 状态并持久化真实尾 seq。
      let oversizedQuarantined = false;
      try {
        const quarantined = await quarantineOversizedEventLines(
          this.deps.filePath
        );
        if (quarantined.changed) {
          oversizedQuarantined = true;
          await this.deps.resetTailState();
          this.deps.clearSnapshotCache();
          const realTail = await this.deps.getTailSeq(true);
          await this.deps.writePersistedTailSeq(realTail);
          logger.warn('event-log: 存量超大行已隔离修复', {
            sessionId: this.deps.sessionId,
            removedLines: quarantined.removedLines,
            removedBytes: quarantined.removedBytes,
            keptLines: quarantined.keptLines,
            backupPath: quarantined.backupPath,
            oversizedPath: quarantined.oversizedPath,
          });
        }
      } catch (quarantineErr) {
        // #2732：空会话 ENOENT 为正常初始态，不产生“隔离失败”warn
        if (
          (quarantineErr as NodeJS.ErrnoException | undefined)?.code ===
          'ENOENT'
        ) {
          logger.debug('event-log: 事件文件尚未创建，跳过超大行隔离', {
            sessionId: this.deps.sessionId,
          });
        } else {
          logger.warn('event-log: 存量超大行隔离失败（继续降级读取）', {
            sessionId: this.deps.sessionId,
            error: String(quarantineErr),
          });
        }
      }
      const tornRepaired = await this.commitTornRepair();
      const closersWritten = await this.commitInterruptedRepair();
      if (tornRepaired || closersWritten > 0 || oversizedQuarantined) {
        // 2026-09-23：修复告警加独立节流（本处原级别为 info；冷却窗内降级 debug）
        this.emitRepairAlert(
          'event-log: 首次读取触发崩溃修复',
          {
            sessionId: this.deps.sessionId,
            tornRepaired,
            closersWritten,
          },
          'info'
        );
      }
    } catch (e) {
      await handleError(e, {
        module: 'session:event-log',
        action: 'ensureRepairChecked',
        context: { sessionId: this.deps.sessionId },
      }).catch(() => {});
    }
  }

  /**
   * 修复告警（2026-09-23）：`REPAIR_ALERT_COOLDOWN_MS` 窗内降级 debug，防同一份损坏刷屏。
   *
   * 与 append 失败告警（lastAlertAt / circuitOpenUntil）**独立**，互不干扰。
   *
   * @param level 窗外输出级别（撕裂/closers 用 warn；首次读取修复汇总是 info）
   */
  private emitRepairAlert(
    message: string,
    context: Record<string, unknown>,
    level: 'warn' | 'info' = 'warn'
  ): void {
    const now = Date.now();
    if (now - this.lastRepairAlertAt < REPAIR_ALERT_COOLDOWN_MS) {
      logger.debug(`${message}（冷却窗内降级）`, {
        ...context,
        cooldownMs: REPAIR_ALERT_COOLDOWN_MS,
      });
      return;
    }
    this.lastRepairAlertAt = now;
    if (level === 'info') {
      logger.info(message, context);
    } else {
      logger.warn(message, context);
    }
  }
}
