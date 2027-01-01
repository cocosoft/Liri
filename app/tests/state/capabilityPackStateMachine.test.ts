/**
 * 能力包生命周期状态机迁移（P1 to-migrate，2027-01-02）。
 *
 * 断言：
 * ① `CapabilityPackState` 迁移到统一 `StateMachine` 引擎（4 态转移表）；
 * ② 每个 pack 实例注册到 `StateMachineRegistry` 且与 `getState` 同步；
 * ③ 目录登记 `capabilityPack` 条目（含规则表锚点），非法迁移 fail-fast。
 */
import { describe, expect, test } from 'bun:test';
import {
  CapabilityPackRegistry,
  type CapabilityPackRegistryOptions,
} from '../../src/tools/packs/CapabilityPackRegistry';
import { CAPABILITY_PACK_TRANSITIONS } from '../../src/tools/packs/types';
import { StateMachineRegistry } from '@openliri/infra/state/engine/StateMachineRegistry';
import { STATE_MACHINES } from '@openliri/infra/state/engine/stateMachineCatalog';
import { IllegalTransitionError } from '@openliri/infra/state/errors';
import type { StateMachine } from '@openliri/infra/state/engine/StateMachine';
import type { CapabilityPackState } from '../../src/tools/packs/types';

const STATES: CapabilityPackState[] = [
  'unloaded',
  'installed',
  'enabled',
  'loaded',
];

function makeRegistry(): CapabilityPackRegistry {
  const options: CapabilityPackRegistryOptions = {
    manifests: [{ id: 'test-pack', tools: [], risk: 'read' }],
    loaders: { 'test-pack': async () => ({ tools: [] }) },
    flagRules: {},
  };
  return new CapabilityPackRegistry(options);
}

describe('CapabilityPackState 状态机迁移', () => {
  test('转移规则表自洽且覆盖 4 态', () => {
    const rules = CAPABILITY_PACK_TRANSITIONS;
    expect(Object.keys(rules).sort()).toEqual([...STATES].sort());
    for (const [from, targets] of Object.entries(rules)) {
      for (const to of targets) {
        expect(STATES, `${from}→${to} 目标未登记`).toContain(to);
      }
      expect(targets.length, `${from} 为非终态但无出边`).toBeGreaterThan(0);
    }
  });

  test('生命周期迁移经 StateMachine 并注册到 StateMachineRegistry', async () => {
    const registry = makeRegistry();
    const machine = (
      registry as unknown as {
        getStateMachine?: (id: string) => StateMachine<CapabilityPackState>;
      }
    ).getStateMachine?.('test-pack');
    expect(machine).toBeDefined();
    expect(machine!.getState()).toBe('unloaded');

    const activeIds = StateMachineRegistry.getInstance().listActive();
    const packMachineId = activeIds.find(
      (id) => id.endsWith(':test-pack') && id.startsWith('capabilityPack:')
    );
    expect(packMachineId).toBeDefined();
    expect(StateMachineRegistry.getInstance().find(packMachineId!)).toBe(
      machine as unknown as StateMachine<string>
    );

    registry.install('test-pack');
    expect(machine!.getState()).toBe('installed');
    expect(registry.getState('test-pack')).toBe('installed');

    expect(registry.enable('test-pack')).toBe(true);
    expect(machine!.getState()).toBe('enabled');

    expect(await registry.load('test-pack')).toBe(true);
    expect(machine!.getState()).toBe('loaded');

    await registry.unload('test-pack');
    expect(machine!.getState()).toBe('unloaded');
    expect(registry.getState('test-pack')).toBe('unloaded');
  });

  test('非法迁移 fail-fast（unloaded 直接 loaded）', () => {
    const registry = makeRegistry();
    const machine = (
      registry as unknown as {
        getStateMachine?: (id: string) => StateMachine<CapabilityPackState>;
      }
    ).getStateMachine?.('test-pack');
    expect(machine).toBeDefined();
    expect(() => machine!.transition('loaded', 'illegal')).toThrow(
      IllegalTransitionError
    );
  });

  test('目录登记 capabilityPack 且锚点真实', () => {
    const entry = STATE_MACHINES.find((m) => m.id === 'capabilityPack');
    expect(entry).toBeDefined();
    expect(entry!.sourceFile).toBe('app/src/tools/packs/types.ts');
    expect(entry!.states).toEqual(STATES);
    expect(entry!.transitionRules).toEqual({
      module: 'app/src/tools/packs/types.ts',
      exportName: 'CAPABILITY_PACK_TRANSITIONS',
    });
  });
});
