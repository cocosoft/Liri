/**
 * L5（2026-12-12）：**跨挂起回合** —— 挂起轮不写 `turn/end`（`INV-EC-C3` 字面口径）。
 *
 * 口径：
 *  - 挂起事实由 `session/suspension{phase:'suspended', turn}` 承载（回放可归属 turn）；
 *  - 续跑写 `{phase:'resumed'}` 并在**同一 turn** 内继续，真正跑完才写唯一一条 `turn/end`；
 *  - 崩溃恢复（`EventLogRepair`）不得把挂起轮当成"残缺轮次"补 `canceled`；
 *  - `turnEndRegistry` 的"挂起中"与"已闭合"是两份登记：挂起**不占** turn/end 占位，
 *    否则续跑真正收尾时会被判重复而写不出终态。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { classifyTurnTail } from '@modules/session';
import type { LiriEvent } from '@modules/session/types/events';
import {
  __resetTurnEndRegistry,
  clearTurnSuspended,
  findSuspendedTurn,
  hasTurnEnded,
  hasTurnSuspended,
  markTurnSuspended,
  tryReserveTurnEnd,
} from '../../src/chat/turnEndRegistry';

const HASH = 'default';
const createdDirs: string[] = [];

afterEach(() => {
  __resetTurnEndRegistry();
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

function ev(
  seq: number,
  type: string,
  data: Record<string, unknown>
): LiriEvent {
  return {
    type: type as never,
    schemaVersion: 1,
    seq,
    time: 1700000000000 + seq * 1000,
    sessionId: 'l5',
    data: data as never,
  };
}

describe('L5：turn 尾部判定识别「挂起中」', () => {
  it('turn/start + suspension(suspended) ⇒ open 且 suspended，并带 turn 号', () => {
    const info = classifyTurnTail([
      ev(1, 'turn/start', { turn: 1 }),
      ev(2, 'assistant/tool_call', { toolCallId: 'c1' }),
      ev(3, 'session/suspension', { phase: 'suspended', turn: 1 }),
    ]);
    expect(info.open).toBe(true);
    expect(info.suspended).toBe(true);
    expect(info.turn).toBe(1);
  });

  it('续跑写 resumed ⇒ 不再挂起（但轮仍开放，直到真实 turn/end）', () => {
    const info = classifyTurnTail([
      ev(1, 'turn/start', { turn: 1 }),
      ev(2, 'session/suspension', { phase: 'suspended', turn: 1 }),
      ev(3, 'session/suspension', { phase: 'resumed', turn: 1 }),
    ]);
    expect(info.open).toBe(true);
    expect(info.suspended).toBe(false);
  });

  it('同一 turn 的真实 turn/end ⇒ 已闭合（挂起标记不改变收尾判定）', () => {
    const info = classifyTurnTail([
      ev(1, 'turn/start', { turn: 1 }),
      ev(2, 'session/suspension', { phase: 'suspended', turn: 1 }),
      ev(3, 'session/suspension', { phase: 'resumed', turn: 1 }),
      ev(4, 'turn/end', {
        turn: 1,
        finishReason: 'stop',
        terminationReason: 'completed',
      }),
    ]);
    expect(info.open).toBe(false);
    expect(info.terminationReason).toBe('completed');
  });

  it('别的 turn 的挂起标记不污染当前轮', () => {
    const info = classifyTurnTail([
      ev(1, 'turn/start', { turn: 1 }),
      ev(2, 'session/suspension', { phase: 'suspended', turn: 1 }),
      ev(3, 'turn/start', { turn: 2 }),
    ]);
    expect(info.open).toBe(true);
    expect(info.suspended).toBe(false);
    expect(info.turn).toBe(2);
  });

});
