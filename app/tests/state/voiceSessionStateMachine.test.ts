/**
 * 语音会话状态机迁移（P1 to-migrate，2027-01-02）。
 *
 * 断言：
 * ① `VoiceSessionState` 迁移到统一 `StateMachine` 引擎（每会话一台，id=`voice:session:<id>`）；
 * ② 合法生命周期 idle→connecting→connected→active→disconnected 经转移表，非法迁移 fail-fast；
 * ③ 目录登记 `voiceSession` 条目且规则表锚点真实；断开清理时注销机器。
 */
import { describe, expect, test } from 'bun:test';
import { VoiceSession } from '@openliri/service/voice/VoiceSession';
import {
  VOICE_SESSION_TRANSITIONS,
  type VoiceConnection,
  type VoiceClientEvent,
  type VoiceServerEvent,
  type VoiceSessionState,
} from '@openliri/service/voice/types';
import { StateMachineRegistry } from '@openliri/infra/state/engine/StateMachineRegistry';
import { STATE_MACHINES } from '@openliri/infra/state/engine/stateMachineCatalog';
import { IllegalTransitionError } from '@openliri/infra/state/errors';
import type { StateMachine } from '@openliri/infra/state/engine/StateMachine';

const STATES: VoiceSessionState[] = [
  'idle',
  'connecting',
  'connected',
  'active',
  'rotating',
  'disconnected',
  'error',
];

function createMockConnection(id: string): VoiceConnection {
  return {
    id,
    connectedAt: Date.now(),
    send: (_event: VoiceServerEvent) => {},
    onMessage: (_handler: (event: VoiceClientEvent) => void) => {},
    onBinary: () => {},
    onClose: () => {},
    onError: () => {},
    close: () => {},
  } as unknown as VoiceConnection;
}

function getSessionMachine(
  session: VoiceSession
): StateMachine<VoiceSessionState> | undefined {
  return (
    session as unknown as {
      getStateMachine?: () => StateMachine<VoiceSessionState>;
    }
  ).getStateMachine?.();
}

function driveSetState(session: VoiceSession, state: VoiceSessionState): void {
  (
    session as unknown as {
      setState: (s: VoiceSessionState) => void;
    }
  ).setState(state);
}

describe('VoiceSessionState 状态机迁移', () => {
  test('转移规则表自洽且覆盖 7 态', () => {
    const rules = VOICE_SESSION_TRANSITIONS;
    expect(Object.keys(rules).sort()).toEqual([...STATES].sort());
    for (const [from, targets] of Object.entries(rules)) {
      for (const to of targets) {
        expect(STATES, `${from}→${to} 目标未登记`).toContain(to);
      }
      expect(targets.length, `${from} 非终态无出边`).toBeGreaterThan(0);
    }
  });

  test('会话状态经 StateMachine 并注册到 StateMachineRegistry', () => {
    const session = new VoiceSession(createMockConnection('voice-sm-1'));
    const machine = getSessionMachine(session);
    expect(machine).toBeDefined();
    expect(machine!.getState()).toBe('idle');
    expect(
      StateMachineRegistry.getInstance().find('voice:session:voice-sm-1')
    ).toBe(machine as unknown as StateMachine<string>);

    driveSetState(session, 'connecting');
    expect(session.state).toBe('connecting');
    expect(machine!.getState()).toBe('connecting');

    driveSetState(session, 'connected');
    driveSetState(session, 'active');
    expect(machine!.getState()).toBe('active');
    expect(session.bus.currentState).toBe('active');

    session.close();
    expect(session.state).toBe('disconnected');
    expect(machine!.getState()).toBe('disconnected');
    expect(
      StateMachineRegistry.getInstance().find('voice:session:voice-sm-1')
    ).toBeUndefined();
  });

  test('非法迁移 fail-fast（idle 直接 active）', () => {
    const session = new VoiceSession(createMockConnection('voice-sm-2'));
    expect(() => driveSetState(session, 'active')).toThrow(
      IllegalTransitionError
    );
    expect(session.state).toBe('idle');
  });

  test('目录登记 voiceSession 且锚点真实', () => {
    const entry = STATE_MACHINES.find((m) => m.id === 'voiceSession');
    expect(entry).toBeDefined();
    expect(entry!.sourceFile).toBe('packages/service/src/voice/types.ts');
    expect(entry!.states).toEqual(STATES);
    expect(entry!.transitionRules).toEqual({
      module: 'packages/service/src/voice/types.ts',
      exportName: 'VOICE_SESSION_TRANSITIONS',
    });
  });
});
