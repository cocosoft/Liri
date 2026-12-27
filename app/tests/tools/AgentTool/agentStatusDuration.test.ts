/**
 * getAgentStatus 内存终态 duration 回归（issue #1057）。
 */
import { describe, expect, test } from 'bun:test';
import { AgentTool } from '@openliri/tool-agent/AgentTool/AgentTool';
import { getAgentRunLedger } from '@openliri/tool-agent/AgentTool/AgentRunLedger';

describe('getAgentStatus 内存 duration（issue #1057）', () => {
  test('终态 run duration 固定为 endTime - startTime，不随时间增长', async () => {
    const originalNow = Date.now;
    let fakeNow = 10_000;
    Date.now = () => fakeNow;
    try {
      const ledger = getAgentRunLedger();
      const id = 'status-duration-terminal';
      ledger.register({ id, name: id, type: 'general', startTime: 10_000 });
      fakeNow = 10_500;
      ledger.settle(id, 'completed');
      fakeNow = 60_000;

      const tool = new AgentTool();
      const status = await tool.getAgentStatus(id);
      expect(status.status).toBe('completed');
      expect(status.source).toBe('memory');
      expect(status.duration).toBe(500);
    } finally {
      Date.now = originalNow;
    }
  });

  test('活跃 run duration 继续按当前时间计算', async () => {
    const originalNow = Date.now;
    let fakeNow = 10_000;
    Date.now = () => fakeNow;
    try {
      const ledger = getAgentRunLedger();
      const id = 'status-duration-active';
      ledger.register({ id, name: id, type: 'general', startTime: 10_000 });
      fakeNow = 15_000;

      const tool = new AgentTool();
      const status = await tool.getAgentStatus(id);
      expect(status.status).toBe('running');
      expect(status.duration).toBe(5_000);
      ledger.settle(id, 'completed');
    } finally {
      Date.now = originalNow;
    }
  });
});
