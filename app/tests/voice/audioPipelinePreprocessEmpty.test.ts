/**
 * AudioPipeline.preprocessForSTT 空音频处理回归（issue #2542）。
 */
import { describe, expect, it } from 'bun:test';
import { AudioPipeline } from '@openliri/service/services/voice/services/audioPipeline';

const pcmFormat = {
  format: 'pcm_s16le' as const,
  sampleRate: 16000,
  channels: 1,
};

describe('AudioPipeline.preprocessForSTT（issue #2542）', () => {
  it('空 Buffer 与 1 字节输入返回 0 字节而非伪样本', async () => {
    const empty = await AudioPipeline.fromBuffer(
      Buffer.alloc(0),
      pcmFormat
    ).preprocessForSTT();
    expect(empty.data.length).toBe(0);
    expect(empty.sampleRate).toBe(16000);

    const oneByte = await AudioPipeline.fromBuffer(
      Buffer.from([0x01]),
      pcmFormat
    ).preprocessForSTT();
    expect(oneByte.data.length).toBe(0);
  });

  it('全静音与正常短音频输出保持可用长度', async () => {
    const silence = await AudioPipeline.fromBuffer(
      Buffer.alloc(3200),
      pcmFormat
    ).preprocessForSTT();
    expect(silence.data.length).toBeGreaterThan(0);

    const pcm = Buffer.alloc(3200);
    for (let i = 0; i < 1600; i++) {
      pcm.writeInt16LE(1000, i * 2);
    }
    const normal = await AudioPipeline.fromBuffer(
      pcm,
      pcmFormat
    ).preprocessForSTT();
    expect(normal.data.length).toBe(3200);
  });
});
