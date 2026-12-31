/**
 * #2744：QueryLogStore.getToolStats 单次 GROUP BY 聚合，大表下快速返回正确统计。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryLogStore } from '@modules/query/QueryLogStore';

let store: QueryLogStore;

beforeEach(async () => {
  store = new QueryLogStore(':memory:');
  await store.init();
});

afterEach(async () => {
  await store.close();
});

describe('#2744 QueryLogStore.getToolStats 聚合', () => {
  it('500 条工具调用聚合正确且低于 200ms', async () => {
    const tools = ['read_file', 'bash', 'search', 'edit', 'write'];
    for (let i = 0; i < 500; i++) {
      const toolIndex = Math.floor(i / 100);
      const withinTool = i % 100;
      await store.log({
        sessionId: `s-${i % 7}`,
        type: 'tool_call',
        toolName: tools[toolIndex],
        promptTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        durationMs: 5,
        success: withinTool % 10 !== 0,
        timestamp: Date.now() - i,
      });
    }

    const startedAt = performance.now();
    const stats = await store.getToolStats(3);
    expect(performance.now() - startedAt).toBeLessThan(200);

    expect(stats.totalToolCalls).toBe(500);
    expect(stats.uniqueToolsUsed).toBe(5);
    expect(stats.toolErrorCount).toBe(50);
    expect(stats.topTools).toHaveLength(3);
    for (const tool of stats.topTools) {
      expect(tool.count).toBe(100);
      expect(tool.successCount).toBe(90);
      expect(tool.errorCount).toBe(10);
    }
  });
});
