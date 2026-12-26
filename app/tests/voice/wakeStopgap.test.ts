/**
 * 唤醒诚实化止血回归（P0-07）
 *
 * 音频源尚未接入时，wakeStart 不得假报 listening。
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import type http from 'http';
import { VoiceInputTool } from '@openliri/tool-media/VoiceInputTool/VoiceInputTool';
import {
  isWakeListening,
  resetWakeManager,
} from '@openliri/service/voice/VoiceWakeManager';
import { handleWakeStart } from '../../src/infrastructure/http/handlers/voice-handlers';

describe('wake stopgap', () => {
  beforeEach(() => resetWakeManager());
  afterEach(() => resetWakeManager());

  it('voice_input wakeStart 显式失败且不进入 listening', async () => {
    const tool = new VoiceInputTool();
    const result = await tool.execute({
      action: 'wakeStart',
      wakeWords: ['hello'],
    });

    expect(result.status).toBe('failure');
    expect(result.data).toBeNull();
    expect(result.error).toContain('音频源');
    expect(isWakeListening()).toBe(false);
  });

  it('HTTP /v1/voice/wake/start 返回 501 而不是 listening', async () => {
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

    await handleWakeStart({} as http.IncomingMessage, res);

    expect(status).toBe(501);
    const parsed = JSON.parse(body) as {
      error?: { code?: string; message?: string };
    };
    expect(parsed.error?.code).toBe('not_implemented');
    expect(parsed.error?.message).toContain('音频源');
    expect(isWakeListening()).toBe(false);
  });
});
