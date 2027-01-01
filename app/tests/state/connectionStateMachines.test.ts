/**
 * Connection 域状态机迁移（核心骨架硬化 SM-2，2027-01-02）。
 *
 * 断言：
 * ① BridgeStateStore 的连接态（ready/connected/reconnecting/failed）接入统一
 *    `StateMachine` 引擎：状态变更经转移表、实例注册到 `StateMachineRegistry`；
 * ② 目录登记 `bridgeConnection`（运行时连接态）与 `connectionMonitor`（前端连接态）；
 * ③ 转移规则表自洽（键集合 = states，目标 ⊆ states，非终态有出边 —— 与 R09-008 同口径）。
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { bridgeStateStore } from '@openliri/service/bridge/state/BridgeStateStore';
import * as bridgeStateModule from '@openliri/service/bridge/state/BridgeStateStore';
import { StateMachineRegistry } from '@openliri/infra/state/engine/StateMachineRegistry';
import { STATE_MACHINES } from '@openliri/infra/state/engine/stateMachineCatalog';
import type { StateMachine } from '@openliri/infra/state/engine/StateMachine';

const STATES = ['ready', 'connected', 'reconnecting', 'failed'] as const;
const MACHINE_ID = 'bridge:connection';

type Rules = Record<string, readonly string[]>;

function getTransitions(): Rules | undefined {
  return (bridgeStateModule as Record<string, unknown>)
    .BRIDGE_STATE_TRANSITIONS as Rules | undefined;
}

function getBridgeMachine(): StateMachine<string> | undefined {
  const store = bridgeStateStore as unknown as {
    getStateMachine?: () => StateMachine<string>;
  };
  return store.getStateMachine?.();
}

afterAll(() => {
  bridgeStateStore.reset();
});

describe('Connection 域迁移（SM-2）', () => {
  test('转移规则表自洽：键集合 = 4 态，目标 ⊆ 4 态，非终态有出边', () => {
    const rules = getTransitions();
    expect(rules).toBeDefined();
    expect(Object.keys(rules ?? {}).sort()).toEqual([...STATES].sort());
    for (const [from, targets] of Object.entries(rules ?? {})) {
      for (const to of targets) {
        expect([...STATES], `${from}→${to} 目标未登记`).toContain(to);
      }
      expect(
        targets.length,
        `${from} 为非终态但无出边（活着的死胡同）`
      ).toBeGreaterThan(0);
    }
  });

  test('状态变更经 StateMachine 并注册到 StateMachineRegistry', () => {
    bridgeStateStore.reset();
    const machine = getBridgeMachine();
    expect(machine).toBeDefined();
    expect(machine!.getState()).toBe('ready');
    expect(StateMachineRegistry.getInstance().find(MACHINE_ID)).toBe(
      machine as unknown as StateMachine<string>
    );

    bridgeStateStore.setBridgeState('connected');
    expect(machine!.getState()).toBe('connected');
    expect(bridgeStateStore.getState().bridgeState).toBe('connected');

    bridgeStateStore.setBridgeState('reconnecting');
    expect(machine!.getState()).toBe('reconnecting');
    expect(bridgeStateStore.getState().bridgeState).toBe('reconnecting');

    bridgeStateStore.setError('boom');
    expect(machine!.getState()).toBe('failed');
    expect(bridgeStateStore.getState().bridgeState).toBe('failed');
    expect(bridgeStateStore.getState().error).toBe('boom');

    bridgeStateStore.reset();
    expect(machine!.getState()).toBe('ready');
    expect(bridgeStateStore.getState().bridgeState).toBe('ready');
  });

  test('目录登记：bridgeConnection 与 connectionMonitor 条目存在且锚点真实', () => {
    const bridge = STATE_MACHINES.find((m) => m.id === 'bridgeConnection');
    expect(bridge).toBeDefined();
    expect(bridge!.sourceFile).toBe(
      'packages/service/src/bridge/state/BridgeStateStore.ts'
    );
    expect(bridge!.transitionRules?.exportName).toBe(
      'BRIDGE_STATE_TRANSITIONS'
    );
    expect([...bridge!.states].sort()).toEqual([...STATES].sort());

    const connection = STATE_MACHINES.find((m) => m.id === 'connectionMonitor');
    expect(connection).toBeDefined();
    expect(connection!.sourceFile).toBe(
      'client/src/services/connectionMonitor.ts'
    );
    expect([...connection!.states].sort()).toEqual([
      'connected',
      'disconnected',
      'offline',
      'reconnecting',
    ]);
  });
});
