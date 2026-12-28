// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * turnMeter —— 每轮上下文计量表（P0-1，2026-12-28 / issue #1816）
 *
 * 对标 Freehand 的每轮状态行（`src/freehand/runtime/agent.py` L1823-1832）：
 * 只报数字、不给建议，让模型看到上下文水位、累计用量、成本与耗时后自行决定
 * 压缩 / 等待 / 收手。
 *
 * 边界：
 * - 纯函数（无 IO、无 app 依赖），ReAct 与 TAOR 两条工具循环共用；
 * - 缺失字段整段省略（不写占位值，不造 0 冒充未知）；无任何可用数字时返回 null；
 * - 注入通道走 `ContextualFragment(kind:'meter')`（`[METER] ` 前缀由片段类型拼装），
 *   调用方必须先落 `context/meter` 事件再 push 消息（project_rules §1.6）。
 */

import {
  createFragment,
  renderFragment,
  FRAGMENT_KIND_FIELD,
} from '../fragments/ContextualFragment';

export type TurnMeterCostStatus = 'unknown' | 'estimated' | 'actual';

export interface TurnMeterInput {
  /** 工具轮序号（已完成的工具轮次；该轮即将进行下一次模型调用） */
  turn: number;
  /** 本轮请求的上下文占用 tokens */
  contextTokens?: number;
  /** 模型上下文窗口 tokens */
  contextWindow?: number;
  /** 会话累计输入 tokens */
  inputTokens?: number;
  /** 会话累计缓存读命中 tokens */
  cachedTokens?: number;
  /** 会话累计输出 tokens */
  outputTokens?: number;
  /** 会话累计估算成本 USD（`costStatus==='unknown'` 时不注入） */
  costUsd?: number;
  costStatus?: TurnMeterCostStatus;
  /** 自本轮循环启动以来的墙钟耗时 ms */
  elapsedMs?: number;
}

/** 写入 `context/meter` 事件的数值快照（缺失项不出现） */
export interface TurnMeterSnapshot {
  turn: number;
  contextTokens?: number;
  contextWindow?: number;
  inputTokens?: number;
  cachedTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  costStatus?: TurnMeterCostStatus;
  elapsedMs?: number;
}

export interface TurnMeterResult {
  /** 注入正文（**不含** `[METER] ` 前缀；前缀由片段类型拼装） */
  text: string;
  snapshot: TurnMeterSnapshot;
}

/** `context/meter` 事件载荷：数值快照 + 实际注入的整行原文（逐字重建凭证） */
export type TurnMeterEventData = TurnMeterSnapshot & {
  /** 实际注入的整行原文（**含** `[METER] ` 前缀） */
  text: string;
};

/** 仅接受有限非负数；其他类型/NaN/Infinity/负数 ⇒ undefined（视为缺失，不造值） */
function validNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function formatNumber(value: number, digits = 0): string {
  return value.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function formatCostUsd(costUsd: number): string {
  // 大额保留 2 位（Freehand 口径）；小额保留 3 位以免 `$0.00` 丢失信息
  return `$${costUsd >= 1 ? costUsd.toFixed(2) : costUsd.toFixed(3)}`;
}

/**
 * 构造每轮计量表。
 *
 * 输出单行 `' | '` 分段，示例：
 * `turn 4 | context 45,678 / 200,000 (22.8%) | in 123,456 (cached 45,678) out 6,789 | $0.042 | 3.2 min`
 *
 * 只有 `turn`、没有任何可用数值时返回 `null`（不发无信息量的消息）。
 */
export function buildTurnMeter(
  input: TurnMeterInput
): TurnMeterResult | null {
  if (
    typeof input.turn !== 'number' ||
    !Number.isFinite(input.turn) ||
    input.turn < 0
  ) {
    return null;
  }
  const turn = Math.trunc(input.turn);
  const contextTokens = validNumber(input.contextTokens);
  const contextWindow =
    validNumber(input.contextWindow) !== undefined &&
    (input.contextWindow as number) > 0
      ? (input.contextWindow as number)
      : undefined;
  const inputTokens = validNumber(input.inputTokens);
  const cachedTokens = validNumber(input.cachedTokens);
  const outputTokens = validNumber(input.outputTokens);
  const elapsedMs = validNumber(input.elapsedMs);
  const costStatus: TurnMeterCostStatus =
    input.costStatus === 'estimated' || input.costStatus === 'actual'
      ? input.costStatus
      : 'unknown';
  const costUsd =
    costStatus !== 'unknown' ? validNumber(input.costUsd) : undefined;

  const segments: string[] = [`turn ${turn}`];

  if (contextTokens !== undefined) {
    if (contextWindow !== undefined) {
      const pct = ((contextTokens / contextWindow) * 100).toFixed(1);
      segments.push(
        `context ${formatNumber(contextTokens)} / ${formatNumber(contextWindow)} (${pct}%)`
      );
    } else {
      segments.push(`context ${formatNumber(contextTokens)}`);
    }
  }

  const usageParts: string[] = [];
  if (inputTokens !== undefined) {
    usageParts.push(
      cachedTokens !== undefined
        ? `in ${formatNumber(inputTokens)} (cached ${formatNumber(cachedTokens)})`
        : `in ${formatNumber(inputTokens)}`
    );
  } else if (cachedTokens !== undefined) {
    usageParts.push(`cached ${formatNumber(cachedTokens)}`);
  }
  if (outputTokens !== undefined) {
    usageParts.push(`out ${formatNumber(outputTokens)}`);
  }
  if (usageParts.length > 0) segments.push(usageParts.join(' '));

  if (costUsd !== undefined) segments.push(formatCostUsd(costUsd));

  if (elapsedMs !== undefined) {
    segments.push(`${(elapsedMs / 60_000).toFixed(1)} min`);
  }

  if (segments.length === 1) return null;

  const snapshot: TurnMeterSnapshot = { turn };
  if (contextTokens !== undefined) snapshot.contextTokens = contextTokens;
  if (contextWindow !== undefined) snapshot.contextWindow = contextWindow;
  if (inputTokens !== undefined) snapshot.inputTokens = inputTokens;
  if (cachedTokens !== undefined) snapshot.cachedTokens = cachedTokens;
  if (outputTokens !== undefined) snapshot.outputTokens = outputTokens;
  if (costUsd !== undefined) {
    snapshot.costUsd = costUsd;
    snapshot.costStatus = costStatus;
  }
  if (elapsedMs !== undefined) snapshot.elapsedMs = elapsedMs;

  return { text: segments.join(' | '), snapshot };
}

/** 渲染实际注入模型的整行（含 `[METER] ` 前缀）——唯一渲染入口走 `renderFragment` */
export function renderTurnMeterLine(meter: TurnMeterResult): string {
  return renderFragment(createFragment({ kind: 'meter', text: meter.text }));
}

/** 构造 `context/meter` 事件载荷（`text` = 实际注入的整行原文） */
export function buildTurnMeterEventData(
  meter: TurnMeterResult
): TurnMeterEventData {
  return { ...meter.snapshot, text: renderTurnMeterLine(meter) };
}

/** 构造注入消息（请求侧 API 消息，不入会话消息投影；结构化标记供清理判别） */
export function buildTurnMeterMessage(meter: TurnMeterResult): {
  role: 'user';
  content: string;
  fragmentKind: 'meter';
} {
  return {
    role: 'user',
    content: renderTurnMeterLine(meter),
    [FRAGMENT_KIND_FIELD]: 'meter',
  };
}
