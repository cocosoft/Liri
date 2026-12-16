// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * G14（2026-12-16）：voice_input 流式实时字幕（partial）与唤醒词工具化回归。
 *
 * 锁死：
 * - partial 在录音中返回 interim（不结束录音）、复用尾部 30s 滑窗、STT 未就绪显式失败；
 * - 空结果 pending:true（不伪装最终成功）；
 * - wakeStatus / wakeStart（可更新并持久化 wakeWords）/ wakeStop 生命周期。
 */

import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  afterAll,
  spyOn,
} from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, existsSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import voiceService, {
  STTRegistry,
  STT_MIN_TRANSCRIBE_BYTES,
} from '@openliri/service/services/voice';
import {
  loadVoiceWakeConfig,
  resetWakeManager,
  isWakeListening,
} from '@openliri/service/voice/VoiceWakeManager';
import { VoiceInputTool } from '@openliri/tool-media/VoiceInputTool/VoiceInputTool';
import { VoiceInputOutputSchema } from '@openliri/tool-media/VoiceInputTool/schemas';

const HOME_KEY = 'LIRI_HOME';
const originalHome = process.env[HOME_KEY];
const testHome = mkdtempSync(join(tmpdir(), 'pyapp-voice-g14-'));
process.env[HOME_KEY] = testHome;
mkdirSync(join(testHome, 'settings'), { recursive: true });
const CONFIG_PATH = join(testHome, 'settings', 'voicewake.json');

afterAll(() => {
  resetWakeManager();
  rmSync(testHome, { recursive: true, force: true });
  if (originalHome === undefined) delete process.env[HOME_KEY];
  else process.env[HOME_KEY] = originalHome;
});

let restoreSpies: Array<() => void> = [];
let emitChunk: ((chunk: Buffer) => void) | null = null;
let stopRecordingSpy: ReturnType<typeof spyOn>;
let providersSpy: ReturnType<typeof spyOn>;
let hasAvailableSpy: ReturnType<typeof spyOn>;
let tool: InstanceType<typeof VoiceInputTool>;

beforeEach(() => {
  resetWakeManager();
  if (existsSync(CONFIG_PATH)) unlinkSync(CONFIG_PATH);
  emitChunk = null;
  tool = new VoiceInputTool();
  const startSpy = spyOn(voiceService, 'startRecording').mockImplementation(
    async (onData: (chunk: Buffer) => void) => {
      emitChunk = onData;
      return true;
    }
  );
  stopRecordingSpy = spyOn(voiceService, 'stopRecording').mockImplementation(
    () => {}
  );
  const recognizeSpy = spyOn(voiceService, 'recognize').mockResolvedValue({
    text: '最终识别',
    confidence: 0.9,
    isFinal: true,
    duration: 2,
    provider: 'local',
  });
  providersSpy = spyOn(STTRegistry, 'getAllProviders').mockReturnValue([
    { id: '__ready__' },
  ] as never);
  const registerSpy = spyOn(STTRegistry, 'registerDefaults').mockResolvedValue(
    undefined
  );
  hasAvailableSpy = spyOn(
    STTRegistry,
    'hasAvailableProvider'
  ).mockResolvedValue(true as never);
  restoreSpies = [
    () => startSpy.mockRestore(),
    () => stopRecordingSpy.mockRestore(),
    () => recognizeSpy.mockRestore(),
    () => providersSpy.mockRestore(),
    () => registerSpy.mockRestore(),
    () => hasAvailableSpy.mockRestore(),
  ];
});

afterEach(() => {
  for (const r of restoreSpies) r();
  restoreSpies = [];
  resetWakeManager();
});

describe('voice_input action=partial（G14 实时字幕）', () => {
  it('未开始录音 ⇒ 显式失败', async () => {
    const r = await tool.execute({ action: 'partial' });
    expect(r.status).toBe('failure');
    expect(r.data).toBeNull();
    expect(r.error).toContain('No recording in progress');
  });

  it('录音中返回 interim，且不结束录音/不清理缓冲', async () => {
    const transcribe = spyOn(STTRegistry, 'transcribe').mockResolvedValue({
      text: '实时字幕',
      confidence: 0.8,
      isFinal: false,
      language: 'zh-CN',
      provider: 'local',
    } as never);
    const stopSpy = stopRecordingSpy;
    try {
      await tool.execute({ action: 'start', language: 'zh-CN' });
      emitChunk?.(Buffer.alloc(1024, 1));

      const r = await tool.execute({ action: 'partial' });
      expect(r.status).toBe('success');
      expect(r.data).toMatchObject({
        text: '实时字幕',
        recording: true,
        isFinal: false,
        pending: false,
        provider: 'local',
      });
      expect(VoiceInputOutputSchema.safeParse(r.data).success).toBe(true);
      expect(stopSpy).not.toHaveBeenCalled();
      expect(transcribe).toHaveBeenCalledTimes(1);
    } finally {
      transcribe.mockRestore();
    }
  });

  it('超过 30s 窗口时只送尾部窗口（≤30s PCM16@16k）', async () => {
    const captured: Buffer[] = [];
    const transcribe = spyOn(STTRegistry, 'transcribe').mockImplementation(
      async (audio: Buffer) => {
        captured.push(audio);
        return {
          text: '尾窗字幕',
          confidence: 0.7,
          isFinal: false,
          language: 'zh-CN',
          provider: 'local',
        } as never;
      }
    );
    try {
      await tool.execute({ action: 'start' });
      // 40s @ 16kHz * 2B = 1,280,000 bytes
      emitChunk?.(Buffer.alloc(1_280_000, 2));

      const r = await tool.execute({ action: 'partial' });
      expect(r.status).toBe('success');
      expect(captured).toHaveLength(1);
      expect(captured[0].length).toBe(30 * 16000 * 2);
    } finally {
      transcribe.mockRestore();
    }
  });

  it('STT 未就绪 ⇒ 失败 + remediation，且不调用 transcribe', async () => {
    providersSpy.mockReturnValue([] as never);
    hasAvailableSpy.mockResolvedValue(false as never);
    const transcribe = spyOn(STTRegistry, 'transcribe');
    try {
      await tool.execute({ action: 'start' });
      emitChunk?.(Buffer.alloc(1024, 1));
      const r = await tool.execute({ action: 'partial' });
      expect(r.status).toBe('failure');
      expect(r.data).toBeNull();
      expect(r.error).toContain('STT 引擎未就绪');
      expect(r.error).toContain('pip install faster-whisper');
      expect(transcribe).not.toHaveBeenCalled();
    } finally {
      transcribe.mockRestore();
    }
  });

  it('音频过短 ⇒ pending:true（不算最终失败）', async () => {
    const transcribe = spyOn(STTRegistry, 'transcribe');
    try {
      await tool.execute({ action: 'start' });
      emitChunk?.(Buffer.alloc(STT_MIN_TRANSCRIBE_BYTES - 1, 1));
      const r = await tool.execute({ action: 'partial' });
      expect(r.status).toBe('success');
      expect(r.data).toMatchObject({
        text: '',
        recording: true,
        isFinal: false,
        pending: true,
      });
      expect(transcribe).not.toHaveBeenCalled();
    } finally {
      transcribe.mockRestore();
    }
  });

  it('空识别结果 ⇒ pending:true（不伪装已有字幕）', async () => {
    const transcribe = spyOn(STTRegistry, 'transcribe').mockResolvedValue({
      text: '   ',
      confidence: 0,
      isFinal: false,
      provider: 'local',
    } as never);
    try {
      await tool.execute({ action: 'start' });
      emitChunk?.(Buffer.alloc(1024, 1));
      const r = await tool.execute({ action: 'partial' });
      expect(r.status).toBe('success');
      expect(r.data).toMatchObject({
        text: '   ',
        isFinal: false,
        pending: true,
      });
    } finally {
      transcribe.mockRestore();
    }
  });
});

describe('voice_input wake*（G14 唤醒词工具化）', () => {
  it('wakeStatus 返回监听状态与已配置唤醒词', async () => {
    const r = await tool.execute({ action: 'wakeStatus' });
    expect(r.status).toBe('success');
    expect(r.data).toMatchObject({
      listening: false,
    });
    expect(Array.isArray((r.data as { wakeWords?: string[] }).wakeWords)).toBe(
      true
    );
    expect(VoiceInputOutputSchema.safeParse(r.data).success).toBe(true);
  });

  it('wakeStart 可更新并持久化 wakeWords，wakeStop 停止监听', async () => {
    const started = await tool.execute({
      action: 'wakeStart',
      wakeWords: ['Hello Liri', '小鸟小鸟'],
    });
    expect(started.status).toBe('success');
    expect(started.data).toMatchObject({
      listening: true,
      wakeWords: ['hello liri', '小鸟小鸟'],
    });
    expect(isWakeListening()).toBe(true);
    expect(VoiceInputOutputSchema.safeParse(started.data).success).toBe(true);

    const persisted = await loadVoiceWakeConfig();
    expect(persisted.triggers).toEqual(['hello liri', '小鸟小鸟']);

    const stopped = await tool.execute({ action: 'wakeStop' });
    expect(stopped.status).toBe('success');
    expect(stopped.data).toMatchObject({ listening: false });
    expect(isWakeListening()).toBe(false);
  });

  it('wakeStart 的 wakeWords 非法 ⇒ 校验失败', () => {
    const r = tool.validateInput({
      action: 'wakeStart',
      wakeWords: ['ok', '   '],
    });
    expect(r.result).toBe(false);
  });
});
