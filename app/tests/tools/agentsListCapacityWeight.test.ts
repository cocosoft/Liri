/**
 * agents_list capacity 并发权重回归（issue #1070）。
 */
import { describe, expect, test } from 'bun:test';
import {
  shapeAgentsList,
  type AgentEntry,
} from '@openliri/tool-agent';
import { getAgentRunLedger } from '@openliri/tool-agent/AgentTool/AgentRunLedger';

describe('agents_list capacity 权重统计（issue #1070）', () => {
  test('批次 weight=3 + 3 个 worker weight=0 ⇒ capacity.running=3 而非 4', () => {
    const raw = [
      {
        id: 'batch',
        name: 'batch',
        type: 'general',
        startTime: 1,
        status: 'running',
        weight: 3,
      },
      ...['w1', 'w2', 'w3'].map((id) => ({
        id,
        name: id,
        type: 'general',
        startTime: 2,
        status: 'running',
        weight: 0,
      })),
    ] as unknown as AgentEntry[];
    const result = shapeAgentsList(raw, {});
    expect(result.total).toBe(4);
    expect(result.capacity.running).toBe(3);
  });

  test('无 weight 输入按每条 1 计（兼容旧行为）', () => {
    const raw = [
      {
        id: 'a1',
        name: 'runner',
        type: 'general',
        startTime: 1,
        status: 'running',
      },
      {
        id: 'a2',
        name: 'explorer',
        type: 'explore',
        startTime: 2,
        status: 'cancel_requested',
      },
    ] as unknown as AgentEntry[];
    expect(shapeAgentsList(raw, {}).capacity.running).toBe(2);
  });

  test('AgentRunLedger 投影带出 weight', () => {
    const ledger = getAgentRunLedger();
    const id = `weight-view-${Date.now()}`;
    ledger.register({ id, name: id, type: 'general', weight: 3 });
    expect(ledger.viewActive(id)?.weight).toBe(3);
    ledger.settle(id, 'completed');
  });
});
