/**
 * 状态机 P2 批次 1（2027-01-02）：单字段进程内状态域迁移。
 *
 * 断言：规则表自洽 + 目录登记完整 + 实例状态机注册到 StateMachineRegistry。
 */
import { describe, expect, test } from 'bun:test';
import {
  DSH_RUNTIME_TRANSITIONS,
  DshRuntimeSupervisor,
} from '../../../packages/dsh-compat/src/dsh-compat/runtimeSupervisor';
import {
  POLL_MANAGER_TRANSITIONS,
  PollManager,
} from '../../../packages/service/src/bridge/managers/PollManager';
import {
  HEARTBEAT_MANAGER_TRANSITIONS,
  HeartbeatManager,
} from '../../../packages/service/src/bridge/managers/HeartbeatManager';
import {
  WEBSOCKET_STATE_TRANSITIONS,
  WebSocketClient,
} from '../../../packages/service/src/bridge/websocket/WebSocketClient';
import {
  WAKE_WORD_ENGINE_TRANSITIONS,
  WakeWordEngine,
} from '../../../packages/service/src/voice/WakeWordEngine';
import {
  AUDIO_PLAYER_TRANSITIONS,
  PCMAudioPlayer,
} from '../../../packages/service/src/services/voice/services/audioPlayer';
import { KNOWLEDGE_SCHEDULER_TRANSITIONS } from '../../../packages/knowledge/src/knowledge/KnowledgeCompileScheduler';
import { STATE_MACHINES } from '@openliri/infra/state/engine/stateMachineCatalog';
import { StateMachineRegistry } from '@openliri/infra/state/engine/StateMachineRegistry';
import type { StateMachine } from '@openliri/infra/state/engine/StateMachine';

type Rules = Record<string, readonly string[]>;

const CASES: Array<{
  id: string;
  rules: Rules;
  states: string[];
  sourceFile: string;
  exportName: string;
}> = [
  {
    id: 'dshRuntime',
    rules: DSH_RUNTIME_TRANSITIONS as Rules,
    states: ['stopped', 'starting', 'running', 'stopping', 'failed'],
    sourceFile: 'packages/dsh-compat/src/dsh-compat/runtimeSupervisor.ts',
    exportName: 'DSH_RUNTIME_TRANSITIONS',
  },
  {
    id: 'bridgePoll',
    rules: POLL_MANAGER_TRANSITIONS as Rules,
    states: ['idle', 'running', 'paused', 'error'],
    sourceFile: 'packages/service/src/bridge/managers/PollManager.ts',
    exportName: 'POLL_MANAGER_TRANSITIONS',
  },
  {
    id: 'bridgeHeartbeat',
    rules: HEARTBEAT_MANAGER_TRANSITIONS as Rules,
    states: ['idle', 'running', 'paused'],
    sourceFile: 'packages/service/src/bridge/managers/HeartbeatManager.ts',
    exportName: 'HEARTBEAT_MANAGER_TRANSITIONS',
  },
  {
    id: 'bridgeWebSocket',
    rules: WEBSOCKET_STATE_TRANSITIONS as Rules,
    states: [
      'connecting',
      'connected',
      'reconnecting',
      'disconnected',
      'failed',
    ],
    sourceFile: 'packages/service/src/bridge/websocket/WebSocketClient.ts',
    exportName: 'WEBSOCKET_STATE_TRANSITIONS',
  },
  {
    id: 'wakeWordEngine',
    rules: WAKE_WORD_ENGINE_TRANSITIONS as Rules,
    states: ['idle', 'listening', 'processing', 'destroyed'],
    sourceFile: 'packages/service/src/voice/WakeWordEngine.ts',
    exportName: 'WAKE_WORD_ENGINE_TRANSITIONS',
  },
  {
    id: 'audioPlayer',
    rules: AUDIO_PLAYER_TRANSITIONS as Rules,
    states: ['idle', 'playing', 'paused', 'stopped'],
    sourceFile: 'packages/service/src/services/voice/services/audioPlayer.ts',
    exportName: 'AUDIO_PLAYER_TRANSITIONS',
  },
  {
    id: 'knowledgeScheduler',
    rules: KNOWLEDGE_SCHEDULER_TRANSITIONS as Rules,
    states: ['idle', 'running', 'waiting', 'stopped'],
    sourceFile: 'packages/knowledge/src/knowledge/KnowledgeCompileScheduler.ts',
    exportName: 'KNOWLEDGE_SCHEDULER_TRANSITIONS',
  },
];

describe('P2 批次 1：单字段进程内状态域迁移', () => {
  for (const c of CASES) {
    test(`${c.id}：规则表自洽 + 目录登记完整`, () => {
      expect(Object.keys(c.rules)).toEqual(c.states);
      for (const [from, targets] of Object.entries(c.rules)) {
        for (const to of targets) {
          expect(c.states, `${from}→${to} 目标未登记`).toContain(to);
        }
        expect(targets.length, `${from} 非终态无出边`).toBeGreaterThan(0);
      }
      const entry = STATE_MACHINES.find((m) => m.id === c.id);
      expect(entry).toBeDefined();
      expect(entry!.sourceFile).toBe(c.sourceFile);
      expect(entry!.states).toEqual(c.states);
      expect(entry!.terminalStates).toEqual([]);
      expect(entry!.transitionRules).toEqual({
        module: c.sourceFile,
        exportName: c.exportName,
      });
    });
  }

  test('实例创建即注册状态机（WebSocketClient / PCMAudioPlayer / WakeWordEngine）', () => {
    const ws = new WebSocketClient({ url: 'ws://127.0.0.1:1' });
    const wsMachine = (
      ws as unknown as { getStateMachine: () => StateMachine<string> }
    ).getStateMachine();
    expect(ws.getState()).toBe('disconnected');
    expect(wsMachine.getState()).toBe('disconnected');
    expect(
      StateMachineRegistry.getInstance()
        .listActive()
        .some(
          (id) =>
            id.startsWith('bridge:websocket:') &&
            StateMachineRegistry.getInstance().find(id) === wsMachine
        )
    ).toBe(true);

    const player = new PCMAudioPlayer();
    const playerMachine = (
      player as unknown as { getStateMachine: () => StateMachine<string> }
    ).getStateMachine();
    expect(player.state).toBe('idle');
    expect(playerMachine.getState()).toBe('idle');

    const wake = new WakeWordEngine();
    const wakeMachine = (
      wake as unknown as { getStateMachine: () => StateMachine<string> }
    ).getStateMachine();
    expect(wake.status).toBe('idle');
    expect(wakeMachine.getState()).toBe('idle');
  });

  test('DshRuntimeSupervisor 创建即注册状态机', () => {
    const sup = new DshRuntimeSupervisor({
      paths: {
        nodeBin: '/nonexistent/node',
        dshBin: '/nonexistent/dsh',
        profileName: 'default',
        dataRoot: '/tmp',
        runtimeDir: '/tmp/runtime',
        profileDir: '/tmp/profile',
        bridgeBundle: '/tmp/bridge',
        bridgeEntry: '/tmp/bridge/entry.js',
        patchDir: '/tmp/patches',
      } as never,
    });
    const machine = (
      sup as unknown as { getStateMachine: () => StateMachine<string> }
    ).getStateMachine();
    expect(machine.getState()).toBe('stopped');
    expect(
      StateMachineRegistry.getInstance()
        .listActive()
        .some(
          (id) =>
            id.startsWith('dsh:runtime:') &&
            StateMachineRegistry.getInstance().find(id) === machine
        )
    ).toBe(true);
  });

  test('PollManager / HeartbeatManager 创建即注册状态机', () => {
    const api = {} as never;
    const poll = new PollManager({
      api,
      environmentId: 'env',
      environmentSecret: 'secret',
      pollConfig: {
        general_initial_interval_ms: 1000,
        general_cap_interval_ms: 1000,
        exclusive_heartbeat_interval_ms: 1000,
        non_exclusive_heartbeat_interval_ms: 1000,
        max_exclusive_sessions: 1,
        max_sessions: 1,
      } as never,
      onWork: async () => {},
      onError: () => {},
    });
    const pollMachine = (
      poll as unknown as { getStateMachine: () => StateMachine<string> }
    ).getStateMachine();
    expect(pollMachine.getState()).toBe('idle');
    expect(poll.getState()).toBe('idle');

    const hb = new HeartbeatManager({
      api,
      environmentId: 'env',
      heartbeatIntervalMs: 1000,
      onError: () => {},
    });
    const hbMachine = (
      hb as unknown as { getStateMachine: () => StateMachine<string> }
    ).getStateMachine();
    expect(hbMachine.getState()).toBe('idle');
    expect(hb.getState()).toBe('idle');
  });
});
