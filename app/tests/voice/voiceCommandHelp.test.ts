/**
 * /voice 帮助文案诚实性回归（P0-06/P0-07 下线）
 */
import { describe, it, expect } from 'bun:test';
import voiceCommand from '../../src/commands/builtin/voice/Voice';

describe('/voice help', () => {
  it('不宣称实时语音双工可用，明确标注未接入', async () => {
    const result = await voiceCommand.execute('help', {} as never);
    expect(result.success).toBe(true);
    expect(result.message).toContain('暂未接入');
    expect(result.message).not.toContain('建立实时语音双工通信');
  });
});
