/**
 * T4：媒体子域拆包、MediaModule 按 enabled pack 加载、media-mcp 子域隔离。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  createMediaAudioPackTools,
  createMediaImagePackTools,
  createMediaVideoPackTools,
} from '@openliri/tool-media';
import {
  MEDIA_AUDIO_PACK,
  MEDIA_IMAGE_PACK,
  MEDIA_VIDEO_PACK,
} from '../../src/tools/packs/mediaPacks';
import { capabilityPackRegistry } from '../../src/tools/packs/CapabilityPackRegistry';
import { MediaModule } from '../../src/tools/media/MediaModule';
import { getToolRegistry } from '../../src/tools/ToolRegistry';
import { getRuntimeToolMeta } from '../../src/tools/runtimeToolMeta';
import { createMediaMcpServer } from '@openliri/media-mcp/server';
import {
  executeMediaMcpTool,
  getMediaMcpToolDefinitions,
} from '@openliri/media-mcp/tools';
import {
  MEDIA_MCP_PROMPTS,
  MEDIA_MCP_RESOURCES,
  buildMediaPrompt,
  readMediaResource,
} from '@openliri/media-mcp/content';

const REPO_ROOT = join(import.meta.dir, '../../..');
const ALL_TEST_TOOLS = [
  ...MEDIA_IMAGE_PACK.tools,
  ...MEDIA_VIDEO_PACK.tools,
  ...MEDIA_AUDIO_PACK.tools,
];

afterEach(async () => {
  for (const id of capabilityPackRegistry.listLoaded()) {
    await capabilityPackRegistry.unload(id);
  }
  for (const name of ALL_TEST_TOOLS) {
    getToolRegistry().unregisterTool(name);
  }
});

describe('媒体子域拆包（T4）', () => {
  it('image/video/audio loader 工具清单各自独立且与 manifest 对齐', () => {
    const image = createMediaImagePackTools()
      .map((t) => t.name)
      .sort();
    const video = createMediaVideoPackTools()
      .map((t) => t.name)
      .sort();
    const audio = createMediaAudioPackTools()
      .map((t) => t.name)
      .sort();

    expect(image).toEqual([...MEDIA_IMAGE_PACK.tools].sort());
    expect(video).toEqual([...MEDIA_VIDEO_PACK.tools].sort());
    expect(audio).toEqual([...MEDIA_AUDIO_PACK.tools].sort());

    expect(image.some((n) => video.includes(n))).toBe(false);
    expect(video.some((n) => audio.includes(n))).toBe(false);
    expect(image.some((n) => audio.includes(n))).toBe(false);
  });

  it('image pack 源文件不静态引用 video/audio 模块（只加载自身依赖）', () => {
    const source = readFileSync(
      join(
        REPO_ROOT,
        'packages/tool-media/src/tool-media/mediaImagePackTools.ts'
      ),
      'utf8'
    );
    expect(source).not.toMatch(/from\s+['"]\.\/(?:Video|Music|Audio|Camera)/u);
  });

  it('只启用 media-image 时 MediaModule 只加载 image 包工具', async () => {
    capabilityPackRegistry.enable('media-image');
    const module = new MediaModule();
    await module.onReady();
    expect(getToolRegistry().getTool('image')).toBeDefined();
    expect(getToolRegistry().getTool('image_generate')).toBeDefined();
    expect(getToolRegistry().getTool('video')).toBeUndefined();
    expect(getToolRegistry().getTool('audio_play')).toBeUndefined();
    expect(getToolRegistry().getTool('doc_inspect')).toBeUndefined();
    expect(getRuntimeToolMeta('image')?.pack).toBe('media-image');
    expect(module.getCapabilities().toolCount).toBeGreaterThan(0);

    await module.onDestroy();
    expect(getToolRegistry().getTool('image')).toBeUndefined();
    expect(getRuntimeToolMeta('image')).toBeUndefined();
  });
});

describe('media-mcp server（T4）', () => {
  it('按 domain 暴露对应工具集，默认 image；描述受预算约束', () => {
    const image = getMediaMcpToolDefinitions('image');
    const video = getMediaMcpToolDefinitions('video');
    const audio = getMediaMcpToolDefinitions('audio');
    expect(image.map((t) => t.name)).toContain('image');
    expect(image.map((t) => t.name)).not.toContain('video');
    expect(video.map((t) => t.name)).toContain('video_generate');
    expect(video.map((t) => t.name)).not.toContain('tts');
    expect(audio.map((t) => t.name)).toContain('tts');
    for (const def of [...image, ...video, ...audio]) {
      expect(def.description?.length ?? 0).toBeLessThanOrEqual(800);
    }
    expect(typeof createMediaMcpServer).toBe('function');
    expect(typeof createMediaMcpServer({ domain: 'audio' })).toBe('object');
  });

  it('拒绝越界路径并返回结构化 workspace_escape', async () => {
    const outside = join(process.cwd(), '..', 'outside-media.png');
    const result = await executeMediaMcpTool(
      'media_info',
      { filePath: outside },
      { workspaceRoot: process.cwd() }
    );
    expect(result.isError).toBe(true);
    const payload = JSON.parse(
      String((result.content?.[0] as { text?: string } | undefined)?.text)
    ) as { failureKind?: string };
    expect(payload.failureKind).toBe('workspace_escape');
  });

  it('resources / prompts 可供 MCP client 读取', () => {
    expect(MEDIA_MCP_RESOURCES.length).toBeGreaterThan(0);
    expect(readMediaResource('media://capabilities')).toContain('sharp');
    expect(MEDIA_MCP_PROMPTS.map((p) => p.name)).toEqual(['media-generate']);
    expect(buildMediaPrompt('media-generate', { domain: 'image' })).toContain(
      'image'
    );
    expect(readMediaResource('media://missing')).toBeNull();
  });
});
