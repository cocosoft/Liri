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
 * 「最后一个 turn 是否已闭合」的**纯判定**（2026-11-25 由
 * `app/src/chat/manager/sessionStatusReconcile.ts` 下沉到 service，成为单一事实源）。
 *
 * 为什么下沉：崩溃恢复探针（app）与人工复位（`recover-stale`）必须**同一判据**，
 * 而 `recover-stale` 的调用方在 runtime（service 层）——判据留在 app 层会造成
 * `runtime → chat` 的分层违规（R00-001），或在两处复制同一逻辑（CS01 禁止）。
 */

/** 结构化事件（只取判定所需字段，便于纯函数单测） */
export interface TurnTailEvent {
  type: string;
  /** 事件序号（分页续读用；旧测试替身可不提供） */
  seq?: number;
  data?: unknown;
}

export interface TurnTailInfo {
  /** 最后一个 turn 仍未闭合（`turn/start` 之后无真实 `turn/end`） */
  open: boolean;
  /** 尾部窗口内是否读到过 turn 事件（`false` ⇒ 旧会话，从未被轮次包裹） */
  hasTurn: boolean;
  /** 真实 `turn/end` 的收尾原因（`open` 时不提供） */
  finishReason?: string;
  terminationReason?: string;
  /**
   * L5（2026-12-12）：未闭合的最后 turn 是否**挂起中**（等用户审批 / 操作）。
   *
   * 判据 = 该轮 `turn/start` 之后最近的 `session/suspension` 标记为 `suspended`
   *（`resumed` 之后视为已继续执行）。挂起轮**故意不写 `turn/end`**（`INV-EC-C3`
   * 字面口径「批准后无新 turn/start」），因此"未闭合"不等于"被中断"。
   */
  suspended?: boolean;
  /** L5：未闭合 / 挂起中的 turn 号（`open=true` 且可读出时提供） */
  turn?: number;
}

/**
 * 判定"最后一个 turn 是否已闭合"（纯函数）。
 *
 * - 最后一条 turn 事件是 `turn/start` ⇒ 未闭合；
 * - 最后一条是 **合成** `turn/end`（`data.synthetic=true`，崩溃恢复补写的 closer）⇒ 该轮实为中断
 *   ⇒ 视为未闭合（不得据此收回徽标）；
 * - 最后一条是真实 `turn/end` ⇒ 已闭合，并带回收尾原因。
 */
/** 尾部扫描窗口（事件条数）。`turn/end` 是每轮最后写入的事件之一 ⇒ 窗口内通常必命中 */
export const TURN_TAIL_SCAN_WINDOW = 500;

/** 窗口扩张上限（防病态日志拖慢启动；到上限仍无 turn 事件 ⇒ 按未闭合保守处理） */
export const TURN_TAIL_SCAN_CAP = 100_000;

/** 读事件的最小端口（`EventLogStorage` 天然满足；`types` 沿用事件类型联合） */
export interface TurnTailSource {
  getTailSeq(): Promise<number>;
  read(query: {
    fromSeq: number;
    limit?: number;
    types: Array<'turn/start' | 'turn/end' | 'session/suspension'>;
  }): Promise<readonly TurnTailEvent[]>;
}

const TURN_TAIL_PAGE_LIMIT = 10_000;

/**
 * 分页读窗口内全部匹配事件。
 *
 * `EventLogStorage.read()` 默认只返回最早 1000 条；窗口扩张后必须显式分页，
 * 否则长回合/高频挂起标记会把真正的尾部边界挤在页外（SESS-14 残余）。
 */
async function readTurnWindow(
  log: TurnTailSource,
  fromSeq: number,
  tail: number
): Promise<TurnTailEvent[]> {
  const events: TurnTailEvent[] = [];
  let cursor = fromSeq;
  while (cursor <= tail) {
    const page = await log.read({
      fromSeq: cursor,
      limit: TURN_TAIL_PAGE_LIMIT,
      types: ['turn/start', 'turn/end', 'session/suspension'],
    });
    if (page.length === 0) break;
    events.push(...page);
    const last = page[page.length - 1];
    if (typeof last.seq !== 'number') break;
    if (last.seq >= tail) break;
    if (last.seq < cursor) break;
    cursor = last.seq + 1;
  }
  return events;
}

/**
 * 从会话事件日志读「尾部 turn 判定」（窗口按 4 倍扩张直至命中 turn 事件或扫到日志开头）。
 *
 * 单一实现：崩溃恢复探针（app 层经 `ChatManager` / 网关默认接线）与人工复用同一口径。
 */
export async function readTurnTailFromLog(
  log: TurnTailSource
): Promise<TurnTailInfo> {
  const tail = await log.getTailSeq();
  if (!tail || tail <= 0) return { open: false, hasTurn: false };

  let window = TURN_TAIL_SCAN_WINDOW;
  for (;;) {
    const fromSeq = Math.max(1, tail - window);
    const events = await readTurnWindow(log, fromSeq, tail);
    // SESS-14（2026-12-20）：窗口内只有 `session/suspension`、没有 turn 边界时不得
    // 直接 classify（会把长回合挂起误判为「无 turn」）；继续扩窗直到命中 turn 边界
    // 或扫到日志开头（与 approvalExpiryCloseout 的 hasTurnBoundary 同口径）。
    if (events.some((e) => e.type === 'turn/start' || e.type === 'turn/end')) {
      return classifyTurnTail(events);
    }
    if (fromSeq === 1) return { open: false, hasTurn: false };
    if (window >= TURN_TAIL_SCAN_CAP) {
      // 到上限仍无 turn 边界 ⇒ 按未闭合保守处理（有挂起标记时保留 suspended 语义）
      return classifyTurnTail([{ type: 'turn/start', data: {} }, ...events]);
    }
    window *= 4;
  }
}

export function classifyTurnTail(
  events: readonly TurnTailEvent[]
): TurnTailInfo {
  let last: TurnTailEvent | undefined;
  let lastIndex = -1;
  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    if (event.type === 'turn/start' || event.type === 'turn/end') {
      last = event;
      lastIndex = i;
    }
  }
  if (!last) return { open: false, hasTurn: false };
  if (last.type === 'turn/start') {
    // L5：`turn/start` 之后若有挂起标记（且未被 `resumed` 覆盖）⇒ 该轮"挂起中"而非"被中断"。
    const startTurn = Number((last.data as { turn?: unknown })?.turn);
    const turn = Number.isInteger(startTurn) && startTurn > 0 ? startTurn : 0;
    let suspended = false;
    for (let i = lastIndex + 1; i < events.length; i++) {
      const event = events[i];
      if (event.type !== 'session/suspension') continue;
      const data = event.data as
        | { phase?: unknown; turn?: unknown }
        | undefined;
      // 只认同一 turn 的标记（载荷缺 turn 时按同轮处理，兼容早期写入）
      const markerTurn =
        typeof data?.turn === 'number' ? (data.turn as number) : 0;
      if (turn > 0 && markerTurn > 0 && markerTurn !== turn) continue;
      if (data?.phase === 'suspended') suspended = true;
      else if (
        data?.phase === 'resumed' ||
        data?.phase === 'expired' ||
        data?.phase === 'abandoned'
      ) {
        suspended = false;
      }
    }
    return {
      open: true,
      hasTurn: true,
      suspended,
      ...(turn > 0 ? { turn } : {}),
    };
  }

  const data = last.data as
    | {
        finishReason?: unknown;
        terminationReason?: unknown;
        synthetic?: unknown;
        turn?: unknown;
      }
    | undefined;
  const endTurn = Number(data?.turn);
  const turn = Number.isInteger(endTurn) && endTurn > 0 ? endTurn : 0;
  if (data?.synthetic === true)
    return {
      open: true,
      hasTurn: true,
      suspended: false,
      ...(turn > 0 ? { turn } : {}),
    };
  return {
    open: false,
    hasTurn: true,
    finishReason:
      typeof data?.finishReason === 'string' ? data.finishReason : undefined,
    terminationReason:
      typeof data?.terminationReason === 'string'
        ? data.terminationReason
        : undefined,
  };
}
