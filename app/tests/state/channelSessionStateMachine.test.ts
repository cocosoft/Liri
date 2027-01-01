/**
 * 通道会话状态机迁移（P1 to-migrate，2027-01-02）。
 *
 * 断言：
 * ① `ChannelSessionStatus` 迁移到统一 `StateMachine` 引擎（每会话一台，id=`channel:session:<id>`）；
 * ② 状态写入经转移表校验（closed 为终态，再迁移 fail-fast）；
 * ③ 目录登记 `channelSession` 条目且规则表锚点真实；会话回收时注销机器。
 */
import { describe, expect, test } from 'bun:test';
import {
  ChannelSessionManager,
  CHANNEL_SESSION_TRANSITIONS,
} from '@modules/channels/session/ChannelSessionManager.js';
import { StateMachineRegistry } from '@openliri/infra/state/engine/StateMachineRegistry';
import { STATE_MACHINES } from '@openliri/infra/state/engine/stateMachineCatalog';
import { IllegalTransitionError } from '@openliri/infra/state/errors';
import type { StateMachine } from '@openliri/infra/state/engine/StateMachine';
import type { ChannelSessionStatus } from '@modules/channels/session/ChannelSessionManager.js';

const STATES: ChannelSessionStatus[] = [
  'active',
  'idle',
  'waiting',
  'closed',
  'error',
];

describe('ChannelSessionStatus 状态机迁移', () => {
  test('转移规则表自洽：键集合 = states，目标 ⊆ states，非终态有出边', () => {
    const rules = CHANNEL_SESSION_TRANSITIONS;
    expect(Object.keys(rules).sort()).toEqual([...STATES].sort());
    for (const [from, targets] of Object.entries(rules)) {
      for (const to of targets) {
        expect(STATES, `${from}→${to} 目标未登记`).toContain(to);
      }
      if (from !== 'closed') {
        expect(targets.length, `${from} 非终态无出边`).toBeGreaterThan(0);
      }
    }
  });

  test('会话生命周期经 StateMachine 并注册到 StateMachineRegistry', () => {
    const mgr = new ChannelSessionManager(1000);
    const s = mgr.create('telegram', 'conv-sm-1', 'user-sm-1');
    const machine = (
      mgr as unknown as {
        getStateMachine?: (id: string) => StateMachine<ChannelSessionStatus>;
      }
    ).getStateMachine?.(s.id);
    expect(machine).toBeDefined();
    expect(machine!.getState()).toBe('active');
    expect(
      StateMachineRegistry.getInstance().find(`channel:session:${s.id}`)
    ).toBe(machine as unknown as StateMachine<string>);

    expect(mgr.setStatus(s.id, 'waiting')).toBe(true);
    expect(machine!.getState()).toBe('waiting');
    expect(s.status).toBe('waiting');

    s.lastActivityAt = Date.now() - 10_000;
    expect(mgr.cleanIdle()).toBe(1);
    expect(machine!.getState()).toBe('idle');
    expect(s.status).toBe('idle');

    expect(mgr.close(s.id)).toBe(true);
    expect(machine!.getState()).toBe('closed');
    expect(s.status).toBe('closed');
  });

  test('终态 closed 再迁移 fail-fast，回收时会话机器注销', () => {
    const mgr = new ChannelSessionManager(1000);
    const s = mgr.create('telegram', 'conv-sm-2', 'user-sm-2');
    mgr.close(s.id);
    const machine = (
      mgr as unknown as {
        getStateMachine?: (id: string) => StateMachine<ChannelSessionStatus>;
      }
    ).getStateMachine?.(s.id);
    expect(machine).toBeDefined();
    expect(() => machine!.transition('active', 'illegal')).toThrow(
      IllegalTransitionError
    );
    expect(() => mgr.setStatus(s.id, 'active')).toThrow(IllegalTransitionError);

    s.lastActivityAt = Date.now() - 10_000;
    expect(mgr.cleanIdle()).toBe(1);
    expect(mgr.get(s.id)).toBeUndefined();
    expect(
      StateMachineRegistry.getInstance().find(`channel:session:${s.id}`)
    ).toBeUndefined();
  });

  test('目录登记 channelSession 且锚点真实', () => {
    const entry = STATE_MACHINES.find((m) => m.id === 'channelSession');
    expect(entry).toBeDefined();
    expect(entry!.sourceFile).toBe(
      'packages/channels/src/channels/session/ChannelSessionManager.ts'
    );
    expect(entry!.states).toEqual(STATES);
    expect(entry!.terminalStates).toEqual(['closed']);
    expect(entry!.transitionRules).toEqual({
      module: 'packages/channels/src/channels/session/ChannelSessionManager.ts',
      exportName: 'CHANNEL_SESSION_TRANSITIONS',
    });
  });
});
