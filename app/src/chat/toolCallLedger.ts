// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 工具调用账本（P2-1，2026-12-21）
 *
 * 跨轮统计同工具同参数调用，给出可判定决策：
 * - 只读工具第 2 次 ⇒ reuse（可复用已有结果）；
 * - 第 3 次起 ⇒ inject_correction（注入纠偏）；
 * - 第 5 次 ⇒ converge（交既有 forceConverge 机制收敛，不新造终止原因）。
 *
 * 参数 key 采用稳定序列化（对象键排序、数组保序、显式 volatile 键剔除）。
 */

import { READ_TOOLS } from '@openliri/infra/constants/toolKinds';

const DEFAULT_REUSE_THRESHOLD = 2;
const DEFAULT_CORRECTION_THRESHOLD = 3;
const DEFAULT_CONVERGE_THRESHOLD = 5;

export type ToolCallLedgerDecision =
  | 'allow'
  | 'reuse'
  | 'inject_correction'
  | 'converge';

export interface ToolCallInput {
  name: string;
  input?: Record<string, unknown>;
}

export interface ToolCallLedgerOptions {
  reuseThreshold?: number;
  correctionThreshold?: number;
  convergeThreshold?: number;
  volatileKeys?: readonly string[];
  readOnlyTools?: ReadonlySet<string>;
}

export interface ToolCallLedgerDecisionResult {
  key: string;
  toolName: string;
  count: number;
  decision: ToolCallLedgerDecision;
  isReadOnly: boolean;
}

export interface ToolCallLedgerSnapshot {
  totalCalls: number;
  uniqueKeys: number;
  duplicateGroups: number;
  repeatedCalls: number;
}

function normalizeValue(
  value: unknown,
  volatileKeys: ReadonlySet<string>,
  seen: Set<object>
): unknown {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'function' || typeof value === 'symbol') {
      return undefined;
    }
    return value;
  }
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) {
    const result = value.map((item) => normalizeValue(item, volatileKeys, seen));
    seen.delete(value);
    return result;
  }
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    if (volatileKeys.has(key)) continue;
    const normalized = normalizeValue(
      (value as Record<string, unknown>)[key],
      volatileKeys,
      seen
    );
    if (normalized !== undefined) result[key] = normalized;
  }
  seen.delete(value);
  return result;
}

/** 稳定序列化工具参数（键排序 + 显式 volatile 键剔除 + 循环引用安全） */
export function canonicalizeToolArgs(
  input: unknown,
  volatileKeys: readonly string[] = []
): string {
  const normalized = normalizeValue(
    input ?? {},
    new Set(volatileKeys),
    new Set<object>()
  );
  return JSON.stringify(normalized) ?? 'null';
}

export class ToolCallLedger {
  private readonly counts = new Map<string, number>();
  private totalCalls = 0;
  private readonly reuseThreshold: number;
  private readonly correctionThreshold: number;
  private readonly convergeThreshold: number;
  private readonly volatileKeys: readonly string[];
  private readonly readOnlyTools: ReadonlySet<string>;

  constructor(options: ToolCallLedgerOptions = {}) {
    this.reuseThreshold = options.reuseThreshold ?? DEFAULT_REUSE_THRESHOLD;
    this.correctionThreshold =
      options.correctionThreshold ?? DEFAULT_CORRECTION_THRESHOLD;
    this.convergeThreshold =
      options.convergeThreshold ?? DEFAULT_CONVERGE_THRESHOLD;
    this.volatileKeys = options.volatileKeys ?? [];
    this.readOnlyTools = options.readOnlyTools ?? READ_TOOLS;
  }

  record(call: ToolCallInput): ToolCallLedgerDecisionResult {
    const key = `${call.name}:${canonicalizeToolArgs(
      call.input ?? {},
      this.volatileKeys
    )}`;
    const count = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, count);
    this.totalCalls += 1;
    const isReadOnly = this.readOnlyTools.has(call.name);

    let decision: ToolCallLedgerDecision = 'allow';
    if (count >= this.convergeThreshold) {
      decision = 'converge';
    } else if (count >= this.correctionThreshold) {
      decision = 'inject_correction';
    } else if (count >= this.reuseThreshold && isReadOnly) {
      decision = 'reuse';
    }
    return { key, toolName: call.name, count, decision, isReadOnly };
  }

  snapshot(): ToolCallLedgerSnapshot {
    let duplicateGroups = 0;
    let repeatedCalls = 0;
    for (const count of this.counts.values()) {
      if (count > 1) {
        duplicateGroups += 1;
        repeatedCalls += count - 1;
      }
    }
    return {
      totalCalls: this.totalCalls,
      uniqueKeys: this.counts.size,
      duplicateGroups,
      repeatedCalls,
    };
  }

  reset(): void {
    this.counts.clear();
    this.totalCalls = 0;
  }
}
