/**
 * MCP 传输连接状态机迁移（P1 to-migrate，2027-01-02）。
 *
 * 断言：
 * ① `MCPClientState` 迁移到统一 `StateMachine` 引擎（每传输一台，注册 `mcp:transport:<n>`）；
 * ② `connect()/disconnect()` 与子类 `connected = true/false` 写入统一经转移表；
 * ③ 目录登记 `mcpTransport` 条目且规则表锚点真实。
 */
import { describe, expect, test } from 'bun:test';
import {
  MCPTransport,
  MCP_TRANSPORT_TRANSITIONS,
} from '@openliri/mcp/transports/MCPTransport';
import type { MCPClientState } from '@openliri/mcp/types';
import { StateMachineRegistry } from '@openliri/infra/state/engine/StateMachineRegistry';
import { STATE_MACHINES } from '@openliri/infra/state/engine/stateMachineCatalog';
import type { StateMachine } from '@openliri/infra/state/engine/StateMachine';

const STATES: MCPClientState[] = [
  'disconnected',
  'connecting',
  'connected',
  'authenticating',
  'ready',
  'error',
  'disconnecting',
];

class TestTransport extends MCPTransport {
  async send(): Promise<never> {
    throw new Error('not used');
  }
}

function getMachine(t: MCPTransport): StateMachine<MCPClientState> {
  return (
    t as unknown as {
      getStateMachine: () => StateMachine<MCPClientState>;
    }
  ).getStateMachine();
}

describe('MCPClientState 状态机迁移', () => {
  test('转移规则表自洽且覆盖 7 态', () => {
    const rules = MCP_TRANSPORT_TRANSITIONS;
    expect(Object.keys(rules).sort()).toEqual([...STATES].sort());
    for (const [from, targets] of Object.entries(rules)) {
      for (const to of targets) {
        expect(STATES, `${from}→${to} 目标未登记`).toContain(to);
      }
      expect(targets.length, `${from} 非终态无出边`).toBeGreaterThan(0);
    }
  });

  test('connect/disconnect 状态经 StateMachine 并注册到 StateMachineRegistry', async () => {
    const transport = new TestTransport();
    const machine = getMachine(transport);
    expect(machine.getState()).toBe('disconnected');

    const registry = StateMachineRegistry.getInstance();
    const registryId = registry
      .listActive()
      .find(
        (id) =>
          registry.find(id) === (machine as unknown as StateMachine<string>)
      );
    expect(registryId?.startsWith('mcp:transport:')).toBe(true);

    await transport.connect();
    expect(transport.state).toBe('connected');
    expect(transport.isConnected()).toBe(true);
    expect(machine.getState()).toBe('connected');

    transport.disconnect();
    expect(transport.state).toBe('disconnected');
    expect(transport.isConnected()).toBe(false);
    expect(machine.getState()).toBe('disconnected');
  });

  test('目录登记 mcpTransport 且锚点真实', () => {
    const entry = STATE_MACHINES.find((m) => m.id === 'mcpTransport');
    expect(entry).toBeDefined();
    expect(entry!.sourceFile).toBe('packages/mcp/src/mcp/types/index.ts');
    expect(entry!.states).toEqual(STATES);
    expect(entry!.transitionRules).toEqual({
      module: 'packages/mcp/src/mcp/transports/MCPTransport.ts',
      exportName: 'MCP_TRANSPORT_TRANSITIONS',
    });
  });
});
