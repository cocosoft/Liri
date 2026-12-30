/**
 * T4：media-mcp 桥接默认未配置时返回 null，由 media pack 降级内置实现。
 */
import { afterEach, describe, expect, it } from 'bun:test';

import {
  MEDIA_MCP_SERVER_NAMES,
  tryLoadMediaMcpTools,
} from '../../src/tools/packs/mediaMcpBridge';

const ENV_KEYS = [
  'LIRI_MEDIA_MCP_COMMAND',
  'LIRI_MEDIA_MCP_AUTOSTART',
  'LIRI_MEDIA_IMAGE_MCP_COMMAND',
  'LIRI_MEDIA_IMAGE_MCP_AUTOSTART',
  'LIRI_MEDIA_VIDEO_MCP_COMMAND',
  'LIRI_MEDIA_VIDEO_MCP_AUTOSTART',
  'LIRI_MEDIA_AUDIO_MCP_COMMAND',
  'LIRI_MEDIA_AUDIO_MCP_AUTOSTART',
] as const;
const previous = new Map<string, string | undefined>();

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = previous.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  previous.clear();
});

describe('mediaMcpBridge（T4）', () => {
  it('server 名称映射到三个媒体子域', () => {
    expect(MEDIA_MCP_SERVER_NAMES).toEqual({
      image: 'media-image-mcp',
      video: 'media-video-mcp',
      audio: 'media-audio-mcp',
    });
  });

  it('未配置/未开启自动启动时三个子域桥接均返回 null', async () => {
    for (const key of ENV_KEYS) {
      previous.set(key, process.env[key]);
      delete process.env[key];
    }
    expect(await tryLoadMediaMcpTools('image')).toBeNull();
    expect(await tryLoadMediaMcpTools('video')).toBeNull();
    expect(await tryLoadMediaMcpTools('audio')).toBeNull();
  });
});
