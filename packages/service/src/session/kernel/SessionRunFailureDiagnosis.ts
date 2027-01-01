/**
 * #2906：长任务失败分层定位 —— 对 run trace 按回合做时间二分，定位**首次异常**
 * 的轮次/seq 并输出结构化诊断记录（只读、大小有界、脱敏）。
 *
 * 与论文 macro-graph bisection 同构：先按 turn 边界聚合，再对“前缀是否存在异常”做
 * 二分查找；不扫描无关全量日志，不修改事件/投影。
 */
import fs from 'node:fs/promises';
import { redactSensitiveText } from './SessionCanonicalDigest';

export const RUN_FAILURE_DIAGNOSIS_SCHEMA_VERSION = 1;

export interface RunTraceEventLike {
  type: string;
  seq: number;
  time?: number;
  data?: Record<string, unknown>;
}

export interface RunFailureEvidence {
  kind:
    | 'tool-error'
    | 'turn-error'
    | 'status-error'
    | 'error-event'
    | 'aborted'
    | 'unknown';
  seq: number;
  turn?: number;
  toolName?: string;
  toolCallId?: string;
  message?: string;
  finishReason?: string;
  terminationReason?: string;
}

export interface RunFailureDiagnosis {
  schemaVersion: number;
  sessionId: string;
  failed: boolean;
  lastTurn?: number;
  firstDivergentTurn?: number;
  firstDivergentSeq?: number;
  reason?: string;
  evidence?: RunFailureEvidence;
  turnCount: number;
  comparisons: number;
}

interface TurnBucket {
  turn: number;
  events: RunTraceEventLike[];
  anomaly?: RunFailureEvidence;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function classifyAnomaly(
  event: RunTraceEventLike,
  turn: number
): RunFailureEvidence | null {
  const data = event.data ?? {};
  if (event.type === 'tool/result' && data.isError === true) {
    const raw = asString(data.result) ?? asString(data.error) ?? '';
    return {
      kind: 'tool-error',
      seq: event.seq,
      turn,
      ...(asString(data.toolName) ? { toolName: asString(data.toolName) } : {}),
      ...(asString(data.toolCallId)
        ? { toolCallId: asString(data.toolCallId) }
        : {}),
      ...(raw ? { message: redactSensitiveText(raw).slice(0, 300) } : {}),
    };
  }
  if (event.type === 'turn/end') {
    const finishReason = asString(data.finishReason);
    const terminationReason = asString(data.terminationReason);
    if (finishReason === 'error' || finishReason === 'canceled') {
      if (finishReason === 'canceled') {
        return {
          kind: 'aborted',
          seq: event.seq,
          turn,
          ...(finishReason ? { finishReason } : {}),
          ...(terminationReason ? { terminationReason } : {}),
        };
      }
      return {
        kind: 'turn-error',
        seq: event.seq,
        turn,
        ...(finishReason ? { finishReason } : {}),
        ...(terminationReason ? { terminationReason } : {}),
      };
    }
  }
  if (event.type === 'assistant/status' && data.statusType === 'error') {
    const message = asString(data.content);
    return {
      kind: 'status-error',
      seq: event.seq,
      turn,
      ...(message
        ? { message: redactSensitiveText(message).slice(0, 300) }
        : {}),
    };
  }
  if (event.type === 'error') {
    const message = asString(data.message) ?? asString(data.error);
    return {
      kind: 'error-event',
      seq: event.seq,
      turn,
      ...(message
        ? { message: redactSensitiveText(message).slice(0, 300) }
        : {}),
    };
  }
  return null;
}

function collectTurnBuckets(
  events: readonly RunTraceEventLike[]
): TurnBucket[] {
  const buckets: TurnBucket[] = [];
  let current: TurnBucket | null = null;
  let syntheticTurn = 0;
  let explicitTurnOpen = false;
  for (const event of events) {
    const data = event.data ?? {};
    if (event.type === 'turn/start') {
      syntheticTurn += 1;
      const turn =
        typeof data.turn === 'number' && Number.isFinite(data.turn)
          ? data.turn
          : syntheticTurn;
      current = { turn, events: [] };
      buckets.push(current);
      explicitTurnOpen = true;
    }
    if (!explicitTurnOpen && event.type === 'user/message') {
      // 无 turn/start 的手工 trace：每条用户消息开启一个合成回合
      syntheticTurn += 1;
      current = { turn: syntheticTurn, events: [] };
      buckets.push(current);
    }
    if (!current) {
      if (event.type === 'tool/result') {
        syntheticTurn += 1;
        current = { turn: syntheticTurn, events: [] };
        buckets.push(current);
      } else {
        continue;
      }
    }
    current.events.push(event);
    if (!current.anomaly) {
      const anomaly = classifyAnomaly(event, current.turn);
      if (anomaly) current.anomaly = anomaly;
    }
    if (event.type === 'turn/end') explicitTurnOpen = false;
  }
  return buckets;
}

/**
 * 时间二分定位首次异常回合：先构造每个前缀“是否存在异常”的单调数组，再二分最小下标。
 * 正常成功 run 返回 failed=false 且不产生证据。
 */
export function diagnoseFirstDivergentTurn(
  sessionId: string,
  events: readonly RunTraceEventLike[]
): RunFailureDiagnosis {
  const buckets = collectTurnBuckets(events);
  if (buckets.length === 0) {
    return {
      schemaVersion: RUN_FAILURE_DIAGNOSIS_SCHEMA_VERSION,
      sessionId,
      failed: false,
      turnCount: 0,
      comparisons: 0,
    };
  }
  const lastTurn = buckets[buckets.length - 1]!.turn;
  // 前缀异常存在性：monotonic true -> 可以二分找首个异常 turn
  const prefixHasAnomaly: boolean[] = new Array(buckets.length);
  let seen = false;
  for (let i = 0; i < buckets.length; i++) {
    if (buckets[i]!.anomaly) seen = true;
    prefixHasAnomaly[i] = seen;
  }
  const lastTurnAnomaly = buckets[buckets.length - 1]!.anomaly;
  const turnEndedError = buckets[buckets.length - 1]!.events.some((e) => {
    if (e.type !== 'turn/end') return false;
    const d = e.data ?? {};
    return (
      d.finishReason === 'error' ||
      d.finishReason === 'canceled' ||
      [
        'error',
        'failed',
        'aborted',
        'system_aborted',
        'reasoning_error',
      ].includes(String(d.terminationReason ?? ''))
    );
  });
  const failed = !!lastTurnAnomaly || turnEndedError || seen;
  if (seen) {
    let lo = 0;
    let hi = buckets.length - 1;
    let comparisons = 0;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      comparisons += 1;
      if (prefixHasAnomaly[mid]) hi = mid;
      else lo = mid + 1;
    }
    const bucket = buckets[lo]!;
    return {
      schemaVersion: RUN_FAILURE_DIAGNOSIS_SCHEMA_VERSION,
      sessionId,
      failed,
      lastTurn,
      firstDivergentTurn: bucket.turn,
      firstDivergentSeq: bucket.anomaly?.seq,
      reason: bucket.anomaly?.kind,
      ...(bucket.anomaly ? { evidence: bucket.anomaly } : {}),
      turnCount: buckets.length,
      comparisons,
    };
  }
  return {
    schemaVersion: RUN_FAILURE_DIAGNOSIS_SCHEMA_VERSION,
    sessionId,
    failed,
    lastTurn,
    reason: failed ? 'last-turn-failed-without-anomaly' : undefined,
    turnCount: buckets.length,
    comparisons: 0,
  };
}

/** 落盘结构化诊断（脱敏、有界；默认 JSON，原子替换避免半截文件）。 */
export async function writeRunFailureDiagnosis(
  filePath: string,
  diagnosis: RunFailureDiagnosis
): Promise<void> {
  const payload = JSON.stringify(
    {
      ...diagnosis,
      evidence: diagnosis.evidence
        ? {
            ...diagnosis.evidence,
            ...(diagnosis.evidence.message
              ? {
                  message: redactSensitiveText(
                    diagnosis.evidence.message
                  ).slice(0, 300),
                }
              : {}),
          }
        : undefined,
    },
    null,
    2
  );
  const tmp = `${filePath}.tmp`;
  await fs.writeFile(tmp, payload, 'utf-8');
  await fs.rename(tmp, filePath);
}
