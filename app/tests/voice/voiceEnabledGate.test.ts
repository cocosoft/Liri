/**
 * voiceEnabled 统一闸门回归（P1-09）
 */
import { describe, it, expect, afterEach, spyOn } from 'bun:test';
import type http from 'http';
import { getConfigManager } from '@openliri/infra/config';
import { TTSTool } from '@openliri/tool-media/TTSTool';
import { VoiceInputTool } from '@openliri/tool-media/VoiceInputTool/VoiceInputTool';
import { handleListVoices } from '../../src/infrastructure/http/handlers/voice-handlers';

let restore: (() => void) | null = null;

afterEach(() => {
  restore?.();
  restore = null;
});

function disableVoice(): void {
  const spy = spyOn(getConfigManager(), 'getGlobalConfig').mockReturnValue({
    voiceEnabled: false,
  } as never);
  restore = () => spy.mockRestore();
}

describe('voiceEnabled gate', () => {
  it('voiceEnabled=false 时 HTTP 语音入口返回 403 voice_disabled', async () => {
    disableVoice();
    let status = 0;
    let body = '';
    const res = {
      writeHead: (code: number) => {
        status = code;
      },
      end: (chunk?: string) => {
        body = chunk ?? '';
      },
    } as unknown as http.ServerResponse;

    await handleListVoices(
      { method: 'GET', url: '/v1/voice/voices' } as http.IncomingMessage,
      res
    );

    expect(status).toBe(403);
    const parsed = JSON.parse(body) as { error?: { code?: string } };
    expect(parsed.error?.code).toBe('voice_disabled');
  });

  it('voiceEnabled=false 时 TTS 工具与语音输入工具拒绝执行', async () => {
    disableVoice();
    const ttsResult = await new TTSTool().execute(
      { action: 'list-voices' },
      {} as never
    );
    expect(ttsResult.success).toBe(false);
    expect(String(ttsResult.error)).toContain('voice');

    const voiceResult = await new VoiceInputTool().execute({
      action: 'stop',
    });
    expect(voiceResult.status).toBe('failure');
    expect(String(voiceResult.error)).toContain('禁用');
  });
});
