/**
 * AudioFormatConverter.getFormatInfo 副本隔离回归（Issue #1669）
 */
import { describe, it, expect } from 'bun:test';
import { getFormatInfo } from '@openliri/service/services/voice/services/audioFormatConverter';

describe('getFormatInfo 副本隔离', () => {
  it('修改返回格式信息不影响后续查询', () => {
    const mp3 = getFormatInfo('mp3');
    const originalBitrate = mp3.defaultBitrate;
    const originalExt = mp3.extension;
    mp3.defaultBitrate = 'hacked';
    mp3.extension = '.bad';

    const again = getFormatInfo('mp3');
    expect(again.defaultBitrate).toBe(originalBitrate);
    expect(again.extension).toBe(originalExt);

    const wav = getFormatInfo('wav');
    wav.encoder = 'hacked-encoder';
    expect(getFormatInfo('wav').encoder).toBe('pcm_s16le');
  });
});
