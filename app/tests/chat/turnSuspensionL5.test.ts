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
import { EventLogStorage } from '@modules/session/storage/EventLogStorage';
import { classifyTurnTail, readTurnTailFromLog } from '@modules/session';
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

function makeStorage(sessionId: string): EventLogStorage {
  const dir = mkdtempSync(join(tmpdir(), 'evtlog-l5-'));
  createdDirs.push(dir);
  mkdirSync(join(dir, HASH, sessionId), { recursive: true });
  return new EventLogStorage(sessionId, HASH, dir);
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

  it('SESS-14：尾部窗口只含 suspension（长回合）⇒ 扩窗找回 turn 边界而非误判无 turn', async () => {
    const log = {
      getTailSeq: async () => 2000,
      read: async (q: { fromSeq: number }) =>
        q.fromSeq > 1
          ? [ev(1990, 'session/suspension', { phase: 'suspended', turn: 7 })]
          : [
              ev(1, 'turn/start', { turn: 7 }),
              ev(1990, 'session/suspension', { phase: 'suspended', turn: 7 }),
            ],
    };
    const info = await readTurnTailFromLog(log);
    expect(info).toMatchObject({
      open: true,
      hasTurn: true,
      suspended: true,
      turn: 7,
    });
  });

  it('SESS-14 残余：窗口内匹配事件 >1000 条时分页读全，不得只看最早 1000 条', async () => {
    const sessionId = 'tail-many';
    const dir = mkdtempSync(join(tmpdir(), 'evtlog-l5-many-'));
    createdDirs.push(dir);
    mkdirSync(join(dir, HASH, sessionId), { recursive: true });
    const storage = new EventLogStorage(sessionId, HASH, dir);
    const lines: string[] = [];
    const mk = (seq: number, type: string, data: Record<string, unknown>) =>
      JSON.stringify(ev(seq, type, data));
    // 600 个已闭合小轮 = 1200 条匹配事件（> read() 默认 limit=1000）
    let seq = 1;
    for (let turn = 1; turn <= 600; turn++) {
      lines.push(mk(seq++, 'turn/start', { turn }));
      lines.push(mk(seq++, 'turn/end', { turn, finishReason: 'stop' }));
    }
    // 最后一个真实开放轮落在默认第一页之后
    lines.push(mk(seq++, 'turn/start', { turn: 601 }));
    writeFileSync(
      join(dir, HASH, sessionId, 'events.jsonl'),
      lines.join('\n') + '\n',
      'utf-8'
    );

    const info = await readTurnTailFromLog(storage);
    expect(info).toMatchObject({ open: true, hasTurn: true, turn: 601 });
  });
});

describe('L5：崩溃恢复不给挂起轮补 canceled', () => {
  it('挂起中的未闭合轮 ⇒ 不生成合成 closer', async () => {
    const storage = makeStorage('l5-suspended');
    await storage.append(ev(1, 'turn/start', { turn: 1 }));
    await storage.append(
      ev(2, 'session/suspension', { phase: 'suspended', turn: 1 })
    );

    const { closers, openTurns } = await storage.interruptedTurnClosers();
    expect(openTurns).toEqual([]);
    expect(closers).toEqual([]);
  });

  it('续跑（resumed）后崩溃 ⇒ 仍按"在飞/中断"补 closer', async () => {
    const storage = makeStorage('l5-resumed');
    await storage.append(ev(1, 'turn/start', { turn: 1 }));
    await storage.append(
      ev(2, 'session/suspension', { phase: 'suspended', turn: 1 })
    );
    await storage.append(
      ev(3, 'session/suspension', { phase: 'resumed', turn: 1 })
    );

    const { openTurns } = await storage.interruptedTurnClosers();
    expect(openTurns).toEqual([1]);
  });

  it('用户绕过审批发了新消息（更新的 turn/start）⇒ 旧挂起轮不再豁免', async () => {
    const storage = makeStorage('l5-superseded');
    await storage.append(ev(1, 'turn/start', { turn: 1 }));
    await storage.append(
      ev(2, 'session/suspension', { phase: 'suspended', turn: 1 })
    );
    await storage.append(ev(3, 'turn/start', { turn: 2 }));

    const { openTurns } = await storage.interruptedTurnClosers();
    expect(openTurns).toContain(1);
  });
});

describe('L5：挂起登记与 turn/end 占位互斥', () => {
  it('挂起不占 turn/end 占位（续跑收尾仍能写唯一一条 end）', () => {
    markTurnSuspended('s1', 3);
    expect(hasTurnSuspended('s1', 3)).toBe(true);
    expect(hasTurnEnded('s1', 3)).toBe(false);
    expect(findSuspendedTurn('s1')).toBe(3);
    // 续跑接管 ⇒ 摘标记，随后真正收尾可占位
    clearTurnSuspended('s1', 3);
    expect(hasTurnSuspended('s1', 3)).toBe(false);
    expect(tryReserveTurnEnd('s1', 3)).toBe(true);
  });

  it('多个挂起轮取最大 turn（只接管最近一轮）', () => {
    markTurnSuspended('s2', 2);
    markTurnSuspended('s2', 5);
    expect(findSuspendedTurn('s2')).toBe(5);
  });
});
