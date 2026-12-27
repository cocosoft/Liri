/**
 * TTSTool.save 参数透传与文件落盘回归（P1-07）
 */
import { describe, it, expect, afterEach, spyOn } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import voiceService from '@openliri/service/services/voice';
import { TTSTool } from '@openliri/tool-media/TTSTool';

let restore: (() => void) | null = null;
let tempDir: string | null = null;

afterEach(() => {
  restore?.();
  restore = null;
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

describe('TTSTool.save', () => {
  it('将 voice/speed 传给 synthesizeSpeech 并写入文件', async () => {
    const synthSpy = spyOn(voiceService, 'synthesizeSpeech').mockResolvedValue(
      Buffer.from('audio-bytes')
    );
    restore = () => synthSpy.mockRestore();

    tempDir = mkdtempSync(join(tmpdir(), 'liri-tts-tool-'));
    const outputFile = join(tempDir, 'out.mp3');
    const tool = new TTSTool();

    const result = await tool.execute(
      {
        action: 'save',
        text: 'hello',
        voice: 'zh-CN-YunxiNeural',
        speed: 1.5,
        filename: outputFile,
      },
      { options: { cwd: tempDir } } as never
    );

    expect(result.success).toBe(true);
    expect(synthSpy).toHaveBeenCalled();
    const call = synthSpy.mock.calls[0] as unknown[];
    expect(call[0]).toBe('hello');
    expect(call[1]).toBe('mp3');
    expect(call[2]).toEqual({
      voice: 'zh-CN-YunxiNeural',
      speed: 1.5,
    });
    expect(existsSync(outputFile)).toBe(true);
    expect(readFileSync(outputFile, 'utf8')).toBe('audio-bytes');
  });

  it('相对 filename 按 context.options.cwd 解析并写入工作区', async () => {
    const synthSpy = spyOn(voiceService, 'synthesizeSpeech').mockResolvedValue(
      Buffer.from('audio-bytes')
    );
    restore = () => synthSpy.mockRestore();

    tempDir = mkdtempSync(join(tmpdir(), 'liri-tts-tool-'));
    const outputFile = join(tempDir, 'out.mp3');
    const tool = new TTSTool();

    const result = await tool.execute(
      {
        action: 'save',
        text: 'hello',
        filename: 'out.mp3',
      },
      { options: { cwd: tempDir } } as never
    );

    expect(result.success).toBe(true);
    expect(existsSync(outputFile)).toBe(true);
    expect(readFileSync(outputFile, 'utf8')).toBe('audio-bytes');
  });

  it('不支持的扩展名应明确失败且不写文件', async () => {
    const synthSpy = spyOn(voiceService, 'synthesizeSpeech').mockResolvedValue(
      Buffer.from('mp3-bytes')
    );
    restore = () => synthSpy.mockRestore();

    tempDir = mkdtempSync(join(tmpdir(), 'liri-tts-tool-'));
    const outputFile = join(tempDir, 'out.flac');
    const tool = new TTSTool();

    const result = await tool.execute(
      {
        action: 'save',
        text: 'hello',
        filename: 'out.flac',
      },
      { options: { cwd: tempDir } } as never
    );

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/unsupported|不支持|format|格式|扩展/i);
    expect(synthSpy).not.toHaveBeenCalled();
    expect(existsSync(outputFile)).toBe(false);
  });

  it('拒绝写入工作区之外的路径', async () => {
    const synthSpy = spyOn(voiceService, 'synthesizeSpeech').mockResolvedValue(
      Buffer.from('audio-bytes')
    );
    restore = () => synthSpy.mockRestore();

    tempDir = mkdtempSync(join(tmpdir(), 'liri-tts-tool-'));
    const escapeFile = join(tempDir, '..', `escape-${Date.now()}.mp3`);
    const tool = new TTSTool();

    const result = await tool.execute(
      {
        action: 'save',
        text: 'hello',
        filename: escapeFile,
      },
      { options: { cwd: tempDir } } as never
    );

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/允许|workspace|路径/i);
    expect(existsSync(escapeFile)).toBe(false);
    expect(synthSpy).not.toHaveBeenCalled();
  });
});
