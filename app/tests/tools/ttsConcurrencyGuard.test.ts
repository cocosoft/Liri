/**
 * Issue #1588：TTSTool 的 isSynthesizing 并发守卫必须在任何 await 之前同步置位，
 * 并发 speak/save 不得同时进入合成；所有出口都必须复位标志。
 */
import { describe, it, expect } from 'bun:test';
import { createTTSTool } from '../../../packages/tool-media/src/tool-media/TTSTool';
import voiceService from '@openliri/service/services/voice';
import { configManager } from '@openliri/infra/config';

type SpeakFn = typeof voiceService.speak;
type GetGlobalConfigFn = typeof configManager.getGlobalConfig;

interface GuardContext {
  release: () => void;
  maxActive: () => number;
  speakCalls: () => number;
}

async function withGatedVoice(
  run: (ctx: GuardContext) => Promise<void>
): Promise<void> {
  const originalSpeak = voiceService.speak;
  const originalGetGlobalConfig = configManager.getGlobalConfig;
  const originalGlobal = originalGetGlobalConfig.call(configManager);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let active = 0;
  let maxActive = 0;
  let speakCalls = 0;

  (voiceService as unknown as { speak: SpeakFn }).speak = (async () => {
    speakCalls += 1;
    active += 1;
    if (active > maxActive) maxActive = active;
    await gate;
    active -= 1;
  }) as unknown as SpeakFn;
  (
    configManager as unknown as { getGlobalConfig: GetGlobalConfigFn }
  ).getGlobalConfig = (() => ({
    ...originalGlobal,
    voiceEnabled: true,
  })) as unknown as GetGlobalConfigFn;

  try {
    await run({
      release,
      maxActive: () => maxActive,
      speakCalls: () => speakCalls,
    });
  } finally {
    release();
    (voiceService as unknown as { speak: SpeakFn }).speak = originalSpeak;
    (
      configManager as unknown as { getGlobalConfig: GetGlobalConfigFn }
    ).getGlobalConfig = originalGetGlobalConfig;
  }
}

describe('TTSTool 并发守卫（Issue #1588）', () => {
  it('并发 speak 只允许一个进入合成', async () => {
    await withGatedVoice(async (ctx) => {
      const tool = createTTSTool();
      const p1 = tool.execute({ action: 'speak', text: 'first' }, {} as never);
      const p2 = tool.execute({ action: 'speak', text: 'second' }, {} as never);
      await new Promise((resolve) => setTimeout(resolve, 20));
      ctx.release();
      const [r1, r2] = await Promise.all([p1, p2]);
      const successes = [r1, r2].filter((r) => r.success);
      const failures = [r1, r2].filter((r) => !r.success);

      expect(successes).toHaveLength(1);
      expect(failures).toHaveLength(1);
      expect(String(failures[0]!.error)).toContain('already in progress');
      expect(ctx.maxActive()).toBe(1);
      expect(ctx.speakCalls()).toBe(1);
    });
  });

  it('合成完成后标志复位，后续调用可成功', async () => {
    await withGatedVoice(async (ctx) => {
      const tool = createTTSTool();
      const p1 = tool.execute({ action: 'speak', text: 'first' }, {} as never);
      await new Promise((resolve) => setTimeout(resolve, 10));
      ctx.release();
      const r1 = await p1;
      expect(r1.success).toBe(true);

      const r2 = await tool.execute(
        { action: 'speak', text: 'second' },
        {} as never
      );
      expect(r2.success).toBe(true);
      expect(ctx.speakCalls()).toBe(2);
    });
  });

  it('save 缺 filename 失败后标志复位，后续 speak 仍可成功', async () => {
    await withGatedVoice(async (ctx) => {
      const tool = createTTSTool();
      const r1 = await tool.execute(
        { action: 'save', text: 'hello' },
        {} as never
      );
      expect(r1.success).toBe(false);
      expect(String(r1.error)).toContain('filename is required');

      const p2 = tool.execute({ action: 'speak', text: 'after' }, {} as never);
      await new Promise((resolve) => setTimeout(resolve, 10));
      ctx.release();
      const r2 = await p2;
      expect(r2.success).toBe(true);
    });
  });
});
