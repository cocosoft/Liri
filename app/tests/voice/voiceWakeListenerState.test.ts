/**
 * VoiceServiceBridge.checkWakeWord 监听状态守卫回归（issue #2559）。
 */
import { describe, expect, it, spyOn } from 'bun:test';
import { VoiceServiceBridge } from '@openliri/service/voice/VoiceServiceBridge';

describe('VoiceServiceBridge 唤醒监听状态（issue #2559）', () => {
  it('未启动/已停止时不触发回调与命令路由', async () => {
    let detectedCount = 0;
    const bridge = new VoiceServiceBridge({
      wake: {
        triggers: ['hey liri'],
        onWakeWordDetected: () => {
          detectedCount++;
        },
      },
    });
    const routeSpy = spyOn(bridge, 'routeTranscript').mockResolvedValue({
      matched: false,
    } as never);
    try {
      expect((await bridge.checkWakeWord('hey liri')).detected).toBe(false);
      expect(detectedCount).toBe(0);
      expect(routeSpy).not.toHaveBeenCalled();

      bridge.startWakeWordDetection();
      expect((await bridge.checkWakeWord('hey liri')).detected).toBe(true);
      expect(detectedCount).toBe(1);

      bridge.stopWakeWordDetection();
      expect((await bridge.checkWakeWord('hey liri')).detected).toBe(false);
      expect(detectedCount).toBe(1);
    } finally {
      routeSpy.mockRestore();
    }
  });
});
