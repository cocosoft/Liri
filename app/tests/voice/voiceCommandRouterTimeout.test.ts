/**
 * VoiceCommandRouter toolTimeoutMs 生效回归（Issue #1595）
 */
import { describe, it, expect } from 'bun:test';
import { VoiceCommandRouter } from '@openliri/service/voice/VoiceCommandRouter';

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

describe('VoiceCommandRouter toolTimeoutMs', () => {
  it('updateConfig 后的 toolTimeoutMs 作用于 processTranscript 工具执行', async () => {
    const router = new VoiceCommandRouter({
      wakeDetectionEnabled: false,
      toolTimeoutMs: 1000,
      rules: [
        {
          pattern: 'slow',
          isRegex: false,
          actionType: 'tool_exec',
          action: { toolName: 'slow_tool', paramKey: 'q' },
        },
      ],
    });
    router.updateConfig({ toolTimeoutMs: 20 });
    router.setToolDelegate({
      executeTool: async () => {
        await delay(100);
        return 'late';
      },
      getToolDeclarations: () => [],
    });

    const started = Date.now();
    const result = await router.processTranscript('slow');
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(80);
    expect(result.matched).toBe(true);
    expect(result.output).toBeNull();
    expect(result.error).toContain('超时');
  });

  it('updateConfig 同步 VoiceToolBridge 超时', async () => {
    const router = new VoiceCommandRouter({
      wakeDetectionEnabled: false,
      toolTimeoutMs: 1000,
      rules: [],
    });
    router.updateConfig({ toolTimeoutMs: 20 });
    router.setToolDelegate({
      executeTool: async () => {
        await delay(100);
        return 'late';
      },
      getToolDeclarations: () => [],
    });
    const outputs: string[] = [];
    const bridge = router.getToolBridge();
    bridge.setOnToolResult((_id, output) => outputs.push(output));

    void bridge.onToolCall({
      type: 'tool.call',
      id: 'call-1',
      name: 'slow_tool',
      arguments: '{}',
    });
    await delay(50);
    expect(outputs.some((o) => o.includes('超时'))).toBe(true);
    await delay(80);
  });
});
