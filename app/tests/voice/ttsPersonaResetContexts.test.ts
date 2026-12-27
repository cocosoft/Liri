/**
 * TTSPersonaManager.reset 清空工作区上下文回归（Issue #1683）
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { TTSPersonaManager } from '@openliri/service/services/voice/services/ttsPersonaManager';

const workspace = 'ws-reset-persona-context-test';

afterEach(() => {
  TTSPersonaManager.removeContext(workspace);
});

describe('TTSPersonaManager.reset 工作区上下文清理', () => {
  it('reset 后 getContext 返回默认上下文', () => {
    TTSPersonaManager.setContext(workspace, {
      currentPersonaId: 'old-persona',
      volume: 0.5,
      rate: 1.0,
    });

    TTSPersonaManager.reset();

    const ctx = TTSPersonaManager.getContext(workspace);
    expect(ctx.currentPersonaId).toBeNull();
    expect(ctx.volume).toBe(1.0);
    expect(ctx.rate).toBe(1.0);
  });
});
