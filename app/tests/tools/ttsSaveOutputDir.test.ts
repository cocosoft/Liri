/**
 * Issue #1597：TTSTool save 必须在写入前创建输出父目录，
 * 支持工作区内的嵌套 filename，同时保持工作区路径守卫。
 */
import { describe, it, expect } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTTSTool } from '../../../packages/tool-media/src/tool-media/TTSTool';
import voiceService from '@openliri/service/services/voice';
import { configManager } from '@openliri/infra/config';

type SynthFn = typeof voiceService.synthesizeSpeech;
type GetGlobalConfigFn = typeof configManager.getGlobalConfig;

async function withStubbedTts(run: () => Promise<void>): Promise<void> {
  const originalSynth = voiceService.synthesizeSpeech;
  const originalGetGlobalConfig = configManager.getGlobalConfig;
  const originalGlobal = originalGetGlobalConfig.call(configManager);
  (voiceService as unknown as { synthesizeSpeech: SynthFn }).synthesizeSpeech =
    (async () => Buffer.from('audio')) as unknown as SynthFn;
  (
    configManager as unknown as { getGlobalConfig: GetGlobalConfigFn }
  ).getGlobalConfig = (() => ({
    ...originalGlobal,
    voiceEnabled: true,
  })) as unknown as GetGlobalConfigFn;
  try {
    await run();
  } finally {
    (
      voiceService as unknown as { synthesizeSpeech: SynthFn }
    ).synthesizeSpeech = originalSynth;
    (
      configManager as unknown as { getGlobalConfig: GetGlobalConfigFn }
    ).getGlobalConfig = originalGetGlobalConfig;
  }
}

describe('TTSTool save 输出目录（Issue #1597）', () => {
  it('嵌套 filename 自动创建父目录并落盘', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tts-save-dir-'));
    const workspace = join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    try {
      await withStubbedTts(async () => {
        const r = await createTTSTool().execute(
          {
            action: 'save',
            text: 'hello',
            filename: 'tts-nested/sub/out.wav',
          },
          { options: { cwd: workspace } } as never
        );
        expect(r.success).toBe(true);
        const expected = join(workspace, 'tts-nested', 'sub', 'out.wav');
        expect(existsSync(expected)).toBe(true);
        expect(readFileSync(expected, 'utf-8')).toBe('audio');
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('负向对照：平级 filename 仍成功', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tts-save-flat-'));
    const workspace = join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    try {
      await withStubbedTts(async () => {
        const r = await createTTSTool().execute(
          { action: 'save', text: 'hello', filename: 'speech.wav' },
          { options: { cwd: workspace } } as never
        );
        expect(r.success).toBe(true);
        expect(existsSync(join(workspace, 'speech.wav'))).toBe(true);
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('工作区外 filename 仍被拒绝且不写盘', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tts-save-escape-'));
    const workspace = join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    try {
      await withStubbedTts(async () => {
        const r = await createTTSTool().execute(
          { action: 'save', text: 'hello', filename: '../escape.wav' },
          { options: { cwd: workspace } } as never
        );
        expect(r.success).toBe(false);
        expect(String(r.error)).toContain('within the workspace');
        expect(existsSync(join(root, 'escape.wav'))).toBe(false);
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
