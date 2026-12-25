/**
 * HTTP 语音设置更新作用于默认单例（P1-09）
 */
import { describe, it, expect, afterEach, spyOn } from 'bun:test';
import type http from 'http';
import { configManager } from '@openliri/infra/config';
import voiceService from '@openliri/service/services/voice';
import { handleUpdateVoiceSettings } from '../../src/infrastructure/http/handlers/voice-handlers';

function createJsonReq(payload: unknown): http.IncomingMessage {
  const text = JSON.stringify(payload);
  const handlers: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    method: 'PUT',
    url: '/v1/voice/settings',
    headers: { 'content-type': 'application/json' },
    on: (event: string, cb: (arg?: unknown) => void) => {
      (handlers[event] ??= []).push(cb);
      if (event === 'end') {
        queueMicrotask(() => {
          for (const handler of handlers.data ?? []) {
            handler(Buffer.from(text));
          }
          for (const handler of handlers.end ?? []) handler();
        });
      }
    },
  } as unknown as http.IncomingMessage;
}

function createRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: string };
} {
  const out = { status: 0, body: '' };
  const res = {
    writeHead: (code: number) => {
      out.status = code;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
  } as unknown as http.ServerResponse;
  return { res, read: () => out };
}

let restore: Array<() => void> = [];

afterEach(() => {
  for (const fn of restore.splice(0)) fn();
});

describe('handleUpdateVoiceSettings', () => {
  it('将设置同步到默认 VoiceService 单例而不是一次性实例', async () => {
    const setConfigSpy = spyOn(configManager, 'setConfigValue').mockImplementation(
      () => {}
    );
    const updateSpy = spyOn(voiceService, 'updateConfig').mockImplementation(
      () => {}
    );
    restore = [
      () => setConfigSpy.mockRestore(),
      () => updateSpy.mockRestore(),
    ];

    const req = createJsonReq({
      config: {
        inputLanguage: 'en-US',
        outputLanguage: 'en-US',
        sttProviderId: 'cloud',
      },
    });
    const { res, read } = createRes();

    await handleUpdateVoiceSettings(req, res);

    expect(read().status).toBe(200);
    const body = JSON.parse(read().body) as {
      value?: { config?: { inputLanguage?: string } };
    };
    expect(body.value?.config?.inputLanguage).toBe('en-US');
    expect(updateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        language: 'en-US',
        sttProvider: 'cloud',
      })
    );
  });
});
