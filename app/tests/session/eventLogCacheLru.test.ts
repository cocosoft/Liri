/** rebuildToolCallSeqMap 读失败不标记已重建（重试成功后重建映射并标记）。 */
import { describe, test, expect } from 'bun:test';
import { ChatEventLogStore } from '../../src/chat/manager/eventLogStore';

describe('P2：rebuildToolCallSeqMap 读失败不标记已重建', () => {
  test('首次读取抛错 ⇒ 不写入已重建集合；重试成功后重建映射并标记', async () => {
    const rebuilt = new Set<string>();
    const seqMap = new Map<string, number>();
    const resultCallIds = new Set<string>();
    const nameMap = new Map<string, string>();
    let readCalls = 0;
    const host = Object.create(ChatEventLogStore.prototype) as {
      _kernelTextBuffers: Map<string, unknown>;
      deps: unknown;
      rebuildToolCallSeqMap: (sid: string) => Promise<void>;
    };
    host._kernelTextBuffers = new Map();
    host.deps = {
      getKernelStreamRead: () => ({
        readSessionEvents: async () => {
          readCalls += 1;
          if (readCalls === 1) throw new Error('io boom');
          return [
            {
              seq: 5,
              type: 'assistant/tool_call',
              data: { toolCallId: 'call-1', name: 'bash' },
            },
          ];
        },
      }),
      getToolCallSeqMapRebuilt: () => rebuilt,
      getToolCallSeqMap: () => seqMap,
      getToolResultCallIds: () => resultCallIds,
      getToolCallNameMap: () => nameMap,
    };

    await host.rebuildToolCallSeqMap('s-retry');
    expect(rebuilt.has('s-retry')).toBe(false);
    expect(seqMap.size).toBe(0);

    await host.rebuildToolCallSeqMap('s-retry');
    expect(readCalls).toBe(2);
    expect(rebuilt.has('s-retry')).toBe(true);
    expect(seqMap.get('call-1')).toBe(5);
    expect(nameMap.get('call-1')).toBe('bash');
  });
});
