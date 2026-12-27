/**
 * Issue #1518：VideoUrlHelper / AudioUrlHelper 必须保留外部 URL（https/data/blob/协议相对），
 * 不得改写为本地静态路径。
 */
import { describe, it, expect } from 'bun:test';
import { VideoUrlHelper } from '../../../packages/tool-media/src/tool-media/VideoUrlHelper';
import { AudioUrlHelper } from '../../../packages/tool-media/src/tool-media/AudioUrlHelper';

describe('Video/AudioUrlHelper 外部 URL 保护（Issue #1518）', () => {
  it('toDisplayUrl 原样保留 https/data/blob 外部地址', () => {
    expect(VideoUrlHelper.toDisplayUrl('https://example.com/a.mp4')).toBe(
      'https://example.com/a.mp4'
    );
    expect(AudioUrlHelper.toDisplayUrl('https://example.com/a.mp3')).toBe(
      'https://example.com/a.mp3'
    );
    expect(VideoUrlHelper.toDisplayUrl('data:video/mp4;base64,AAAA')).toBe(
      'data:video/mp4;base64,AAAA'
    );
    expect(AudioUrlHelper.toDisplayUrl('blob:https://example.com/id')).toBe(
      'blob:https://example.com/id'
    );
  });

  it('toDisplayUrlOrNull 对 https/协议相对 URL 返回 null', () => {
    expect(
      VideoUrlHelper.toDisplayUrlOrNull('https://example.com/a.mp4')
    ).toBeNull();
    expect(
      AudioUrlHelper.toDisplayUrlOrNull('https://example.com/a.mp3')
    ).toBeNull();
    expect(
      VideoUrlHelper.toDisplayUrlOrNull('//cdn.example.com/a.mp4')
    ).toBeNull();
    expect(
      AudioUrlHelper.toDisplayUrlOrNull('//cdn.example.com/a.mp3')
    ).toBeNull();
  });

  it('负向对照：本地路径仍生成规范静态 URL', () => {
    expect(VideoUrlHelper.toDisplayUrl('/tmp/a.mp4')).toBe(
      '/v1/videos/static/a.mp4'
    );
    expect(AudioUrlHelper.toDisplayUrl('/tmp/a.mp3')).toBe(
      '/v1/audio/static/a.mp3'
    );
    expect(VideoUrlHelper.toDisplayUrlOrNull('E:\\media\\b.webm')).toBe(
      '/v1/videos/static/b.webm'
    );
    expect(AudioUrlHelper.toDisplayUrlOrNull('E:\\media\\b.wav')).toBe(
      '/v1/audio/static/b.wav'
    );
  });
});
