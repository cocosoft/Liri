/**
 * T2：能力包三态（installed / enabled / loaded / unloaded）与动态工具注册。
 *
 * 断言：
 * - 未 loaded 的 pack 工具不可调用、不可发现、无 runtime meta；
 * - load 动态加载工具并登记 runtime meta；unload 注销工具与 meta，且幂等；
 * - unload 后重新 load 不重复注册；
 * - 旧 `TOOL_PACK_*` kill-switch 仍可关闭加载；
 * - profile 只做披露/默认选择，不承担加载。
 */
import { afterEach, describe, expect, it } from 'bun:test';

import {
  CapabilityPackRegistry,
  capabilityPackRegistry,
} from '../../src/tools/packs/CapabilityPackRegistry';
import { getToolRegistry } from '../../src/tools/ToolRegistry';
import { getRuntimeToolMeta } from '../../src/tools/runtimeToolMeta';
import { readToolSurfaceProfile } from '../../src/tools/toolSurfaceProfile';
import { ToolFactory } from '../../src/tools/ToolFactory';
import {
  getBuiltinToolLoaders,
  loadTools,
} from '../../src/tools/utils/ToolManagerUtils';

const OFFICE_TOOLS = ['doc_generate', 'pdf', 'file_convert'] as const;
const IMAGE_TOOLS = ['image', 'image_analysis', 'image_generate'] as const;
const VIDEO_TOOLS = ['video', 'video_analysis'] as const;

async function cleanup(): Promise<void> {
  for (const id of capabilityPackRegistry.listLoaded()) {
    await capabilityPackRegistry.unload(id);
  }
  for (const name of [
    ...OFFICE_TOOLS,
    ...IMAGE_TOOLS,
    ...VIDEO_TOOLS,
    'audio_play',
    'music',
    'tts',
    'voice_input',
    'office:edit',
    'doc_inspect',
    'media_pdf_extract',
    'document_render',
  ]) {
    getToolRegistry().unregisterTool(name);
  }
}

afterEach(async () => {
  delete process.env['FEATURE_TOOL_PACK_DOC_EXTRA'];
  delete process.env['FEATURE_TOOL_PACK_MEDIA_IMAGE'];
  delete process.env['FEATURE_TOOL_PACK_MEDIA_VIDEO'];
  delete process.env['FEATURE_TOOL_PACK_MEDIA_AUDIO'];
  await cleanup();
});

describe('CapabilityPackRegistry 三态与动态注册（T2）', () => {
  it('install / enable 只改变状态，不注册工具；load 后才注册工具与 runtime meta', async () => {
    const registry = capabilityPackRegistry;
    expect(registry.getState('office-doc')).toBe('unloaded');
    expect(registry.getState('media-image')).toBe('unloaded');

    registry.install('office-doc');
    expect(registry.getState('office-doc')).toBe('installed');
    registry.enable('office-doc');
    expect(registry.getState('office-doc')).toBe('enabled');
    for (const name of OFFICE_TOOLS) {
      expect(getToolRegistry().getTool(name)).toBeUndefined();
      expect(getRuntimeToolMeta(name)).toBeUndefined();
    }

    const loaded = await registry.load('office-doc');
    expect(loaded).toBe(true);
    expect(registry.getState('office-doc')).toBe('loaded');
    expect(registry.listLoaded()).toContain('office-doc');
    for (const name of OFFICE_TOOLS) {
      expect(getToolRegistry().getTool(name)).toBeDefined();
      expect(getRuntimeToolMeta(name)?.pack).toBe('office-doc');
      expect(getRuntimeToolMeta(name)?.riskClass).toBeDefined();
    }
    expect(
      getToolRegistry()
        .getToolSchemas()
        .some((schema) => schema.name === 'doc_generate')
    ).toBe(true);
  });

  it('load 幂等；unload 清理工具与 meta；未启用 pack 工具不可发现', async () => {
    const registry = capabilityPackRegistry;
    expect(await registry.load('media-image')).toBe(true);
    expect(registry.getState('media-image')).toBe('loaded');
    const first = getToolRegistry().getTool('image');
    expect(first).toBeDefined();

    expect(await registry.load('media-image')).toBe(true);
    expect(getToolRegistry().getTool('image')).toBeDefined();
    // 只加载 image pack 时，video/audio 工具不应被注册
    for (const name of VIDEO_TOOLS) {
      expect(getToolRegistry().getTool(name)).toBeUndefined();
      expect(getRuntimeToolMeta(name)).toBeUndefined();
    }

    await registry.unload('media-image');
    expect(registry.getState('media-image')).toBe('unloaded');
    expect(registry.listLoaded()).not.toContain('media-image');
    for (const name of IMAGE_TOOLS) {
      expect(getToolRegistry().getTool(name)).toBeUndefined();
      expect(getRuntimeToolMeta(name)).toBeUndefined();
    }
    // 幂等 unload
    await registry.unload('media-image');

    // 重新启用/加载不重复
    expect(await registry.load('media-image')).toBe(true);
    expect(getToolRegistry().getTool('image')).toBeDefined();
    await registry.unload('media-image');
  });

  it('旧 TOOL_PACK_* kill-switch 仍可关闭 pack 加载', async () => {
    process.env['FEATURE_TOOL_PACK_MEDIA_IMAGE'] = 'false';
    const registry = capabilityPackRegistry;
    const result = await registry.load('media-image');
    expect(result).toBe(false);
    expect(registry.getState('media-image')).not.toBe('loaded');
    for (const name of IMAGE_TOOLS) {
      expect(getToolRegistry().getTool(name)).toBeUndefined();
    }
  });

  it('readToolSurfaceProfile 只读披露档位，不触发 pack 加载', () => {
    const profile = readToolSurfaceProfile();
    expect(['minimal', 'lean', 'standard', 'full']).toContain(profile);
    expect(capabilityPackRegistry.listLoaded()).toEqual([]);
  });

  it('独立 registry 实例互不共享状态（可测试/可回滚）', async () => {
    const a = new CapabilityPackRegistry();
    const b = new CapabilityPackRegistry();
    a.install('office-doc');
    a.enable('office-doc');
    expect(a.getState('office-doc')).toBe('enabled');
    expect(b.getState('office-doc')).toBe('unloaded');
  });

  it('profile 默认选择来自 manifest defaultIn（声明性，不等于加载）', () => {
    const registry = capabilityPackRegistry;
    expect(registry.listProfileDefaultPacks('standard')).toContain(
      'office-doc'
    );
    expect(registry.listProfileDefaultPacks('minimal')).not.toContain(
      'office-doc'
    );
  });

  it('office-mail-calendar pack 动态加载 mail/calendar 工具并登记运行期元数据', async () => {
    const registry = new CapabilityPackRegistry({ flagRules: {} });
    try {
      expect(await registry.load('office-mail-calendar')).toBe(true);
      for (const name of [
        'mail:send',
        'calendar:add',
        'calendar:list',
        'calendar:update',
        'calendar:delete',
      ]) {
        expect(getToolRegistry().getTool(name)).toBeDefined();
        expect(getRuntimeToolMeta(name)?.pack).toBe('office-mail-calendar');
      }
    } finally {
      for (const id of registry.listLoaded()) {
        await registry.unload(id);
      }
    }
  });

  it('内置 fallback 结果 metadata 标记 backend/degradedReason', async () => {
    const registry = new CapabilityPackRegistry({ flagRules: {} });
    await registry.load('media-image');
    try {
      const tool = getToolRegistry().getTool('media_info');
      expect(tool).toBeDefined();
      const result = await tool!.execute(
        { filePath: 'missing-media-file.png' },
        {
          sessionId: 'test',
          toolUseId: 'test',
          abortController: new AbortController(),
          options: { cwd: process.cwd() },
          getAppState: () => ({}),
          setAppState: () => {},
        } as never
      );
      expect(result.metadata).toMatchObject({
        backend: 'builtin',
        degradedReason: 'mcp_unavailable',
      });
    } finally {
      for (const id of registry.listLoaded()) await registry.unload(id);
    }
  });

  it('unload 拒绝新调用并 drain 在飞调用后再注销工具', async () => {
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    const tool = {
      name: 'slow_pack_tool',
      description: 'slow',
      params: [],
      execute: async () => {
        startedResolve();
        await gate;
        return { ok: true };
      },
      isEnabled: () => true,
      isReadOnly: () => true,
      isDestructive: () => false,
      isConcurrencySafe: () => true,
    };
    const registry = new CapabilityPackRegistry({
      manifests: [{ id: 'slow-pack', tools: ['slow_pack_tool'], risk: 'read' }],
      loaders: {
        'slow-pack': async () => ({ tools: [tool as never] }),
      },
      flagRules: {},
      unloadDrainTimeoutMs: 1000,
    });
    try {
      await registry.load('slow-pack');
      const registered = getToolRegistry().getTool(
        'slow_pack_tool'
      ) as unknown as {
        execute: (input: unknown, ctx: unknown) => Promise<unknown>;
      };
      const inFlight = registered.execute({}, {});
      await started;
      let unloaded = false;
      const unloadPromise = registry.unload('slow-pack').then(() => {
        unloaded = true;
      });
      await expect(registered.execute({}, {})).rejects.toThrow(/unloading/u);
      await Promise.resolve();
      expect(unloaded).toBe(false);
      releaseGate();
      await inFlight;
      await unloadPromise;
      expect(unloaded).toBe(true);
      expect(registry.getState('slow-pack')).toBe('unloaded');
      expect(getToolRegistry().getTool('slow_pack_tool')).toBeUndefined();
    } finally {
      releaseGate();
      for (const id of registry.listLoaded()) await registry.unload(id);
    }
  });

  it('unload 在飞调用超过 drain 超时时间后继续清理', async () => {
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    const tool = {
      name: 'stuck_pack_tool',
      description: 'stuck',
      params: [],
      execute: async () => {
        startedResolve();
        await gate;
        return { ok: true };
      },
      isEnabled: () => true,
      isReadOnly: () => true,
      isDestructive: () => false,
      isConcurrencySafe: () => true,
    };
    const registry = new CapabilityPackRegistry({
      manifests: [
        { id: 'stuck-pack', tools: ['stuck_pack_tool'], risk: 'read' },
      ],
      loaders: {
        'stuck-pack': async () => ({ tools: [tool as never] }),
      },
      flagRules: {},
      unloadDrainTimeoutMs: 20,
    });
    try {
      await registry.load('stuck-pack');
      const registered = getToolRegistry().getTool(
        'stuck_pack_tool'
      ) as unknown as {
        execute: (input: unknown, ctx: unknown) => Promise<unknown>;
      };
      void registered.execute({}, {});
      await started;
      await registry.unload('stuck-pack');
      expect(registry.getState('stuck-pack')).toBe('unloaded');
      expect(getToolRegistry().getTool('stuck_pack_tool')).toBeUndefined();
    } finally {
      releaseGate();
      for (const id of registry.listLoaded()) await registry.unload(id);
    }
  });

  it('生效工具加载视图不构造未 loaded pack 工具；loaded 后才出现', async () => {
    const names = loadTools(new ToolFactory(), getBuiltinToolLoaders()).map(
      (tool) => tool.name
    );
    expect(names).not.toContain('doc_generate');
    expect(names).not.toContain('pdf');
    expect(names).not.toContain('image');
    expect(names).not.toContain('video');
    expect(names).not.toContain('tts');

    expect(await capabilityPackRegistry.load('media-image')).toBe(true);
    const loadedNames = loadTools(
      new ToolFactory(),
      getBuiltinToolLoaders()
    ).map((tool) => tool.name);
    expect(loadedNames).toContain('image');
  });
});
