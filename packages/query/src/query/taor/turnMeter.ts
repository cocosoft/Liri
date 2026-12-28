// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * taor/turnMeter —— TAOR 循环的每轮上下文计量表注入（P0-1，2026-12-28 / issue #1816）
 *
 * 与 ReAct 路径共用纯函数 `buildTurnMeter`（`@modules/context-engine/meter/turnMeter`）；
 * 独立成文件是为了避免 `TAORLoop.ts`（已超 R04-001 豁免线）继续膨胀。
 *
 * 顺序契约（project_rules §1.6）：先落 `context/meter` 事件成功，再 push 消息；
 * 观测面缺失（无 `appendStreamEvent` / 无 sessionId）或落盘失败 ⇒ 不注入。
 */
import type { ChatMessage } from '@openliri/infra/utils/aiContract';
import { isContextMeterEnabled } from '@openliri/infra/config/contextMeterSetting';
import {
  buildTurnMeter,
  buildTurnMeterEventData,
  buildTurnMeterMessage,
} from '@modules/context-engine/meter/turnMeter';

export interface TaorTurnMeterDeps {
  messages: ChatMessage[];
  appendStreamEvent?: (
    sessionId: string,
    event: {
      type: string;
      seq: number;
      time: number;
      sessionId: string;
      data: Record<string, unknown>;
    }
  ) => Promise<{ ok: boolean }>;
  sessionId?: string;
  /** 已完成轮次（`turnCount`） */
  turn: number;
  contextTokens?: number;
  contextWindow?: number;
  elapsedMs?: number;
}

/**
 * 注入一条计量表消息并返回是否注入成功（调用方据此更新去重标记）。
 *
 * 开关关闭（默认）/ 首轮前（`turn <= 0`）/ 无事件通道 ⇒ 不注入、不写事件。
 */
export async function injectTaorTurnMeter(
  deps: TaorTurnMeterDeps
): Promise<boolean> {
  if (!isContextMeterEnabled()) return false;
  if (!deps.sessionId || !deps.appendStreamEvent) return false;
  if (deps.turn <= 0) return false;

  const meter = buildTurnMeter({
    turn: deps.turn,
    contextTokens: deps.contextTokens,
    contextWindow: deps.contextWindow,
    elapsedMs: deps.elapsedMs,
  });
  if (!meter) return false;

  const data = buildTurnMeterEventData(meter) as unknown as Record<
    string,
    unknown
  >;
  try {
    const written = await deps.appendStreamEvent(deps.sessionId, {
      type: 'context/meter',
      seq: 0,
      time: Date.now(),
      sessionId: deps.sessionId,
      data,
    });
    if (written && written.ok === false) return false;
  } catch {
    // @ignore-catch — 事件落盘属观测面，失败不得中断工具循环（CS03）
    return false;
  }
  deps.messages.push(buildTurnMeterMessage(meter) as unknown as ChatMessage);
  return true;
}
