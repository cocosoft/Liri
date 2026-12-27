/**
 * TTS 合成与人设 HTTP 入参校验回归（Issue #1477 / #1478）
 */
import { describe, it, expect, afterEach, spyOn } from 'bun:test';
import type http from 'http';
import { TTSRegistry } from '@openliri/service/services/voice/services/ttsProvider';
import { TTSPersonaManager } from '@openliri/service/services/voice/services/ttsPersonaManager';
import {
  handleTTSSynthesize,
  handleCreatePersona,
  handleUpdatePersona,
} from '../../src/infrastructure/http/handlers/voice-handlers';

const restoreFns: Array<() => void> = [];

afterEach(() => {
  while (restoreFns.length) restoreFns.pop()!();
});

function createJsonReq(raw: string): http.IncomingMessage {
  const handlers: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    method: 'POST',
    url: '/v1/voice/tts',
    headers: { 'content-type': 'application/json' },
    on: (event: string, cb: (arg?: unknown) => void) => {
      (handlers[event] ??= []).push(cb);
      if (event === 'end') {
        queueMicrotask(() => {
          for (const h of handlers['data'] ?? []) h(Buffer.from(raw));
          for (const h of handlers['end'] ?? []) h();
        });
      }
    },
  } as unknown as http.IncomingMessage;
}

function createRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: Record<string, unknown> };
} {
  const out = { status: 0, raw: '' };
  const res = {
    writeHead: (code: number) => {
      out.status = code;
    },
    end: (chunk?: string) => {
      out.raw = chunk ?? '';
    },
  } as unknown as http.ServerResponse;
  return {
    res,
    read: () => ({
      status: out.status,
      body: out.raw ? (JSON.parse(out.raw) as Record<string, unknown>) : {},
    }),
  };
}

describe('TTS HTTP 入参校验', () => {
  it('合成接口拒绝缺失/非法 text、非法 JSON 与非法可选字段（400 且不调用 speak）', async () => {
    const speakSpy = spyOn(TTSRegistry, 'speak').mockResolvedValue({
      success: false,
      error: 'mock tts failure',
    } as never);
    restoreFns.push(() => speakSpy.mockRestore());

    const invalidBodies = [
      '{}',
      '{"text":""}',
      '{"text":"   "}',
      '{"text":123}',
      '{bad-json',
      '[]',
      '{"text":"hello","speed":"fast"}',
      '{"text":"hello","voiceId":123}',
      '{"text":"hello","provider":42}',
      '{"text":"hello","format":{}}',
    ];
    for (const raw of invalidBodies) {
      speakSpy.mockClear();
      const captured = createRes();
      await handleTTSSynthesize(createJsonReq(raw), captured.res);
      const result = captured.read();
      expect(result.status).toBe(400);
      const error = result.body['error'] as { code?: string } | undefined;
      expect(error?.code).toBe('invalid_request');
      expect(speakSpy).not.toHaveBeenCalled();
    }
  });

  it('创建人设拒绝缺失必填字段、非法类型、非法 JSON（400 且不调用 create）', async () => {
    const createSpy = spyOn(TTSPersonaManager, 'create').mockReturnValue({
      id: 'p1',
      name: 'x',
      provider: 'edge',
      voice: 'v',
      speed: 1,
      language: 'zh-CN',
    } as never);
    restoreFns.push(() => createSpy.mockRestore());

    const invalidBodies = [
      '{}',
      '{"name":"x"}',
      '{"name":"x","provider":"edge","voice":"v","language":"zh-CN"}',
      '{"name":"x","provider":"edge","voice":"v","speed":"fast","language":"zh-CN"}',
      '{"name":"","provider":"edge","voice":"v","speed":1,"language":"zh-CN"}',
      '{"name":123,"provider":"edge","voice":"v","speed":1,"language":"zh-CN"}',
      'null',
      '{bad-json',
    ];
    for (const raw of invalidBodies) {
      createSpy.mockClear();
      const captured = createRes();
      await handleCreatePersona(createJsonReq(raw), captured.res);
      const result = captured.read();
      expect(result.status).toBe(400);
      const error = result.body['error'] as { code?: string } | undefined;
      expect(error?.code).toBe('invalid_request');
      expect(createSpy).not.toHaveBeenCalled();
    }
  });

  it('更新人设拒绝非法字段类型/空更新/非法 JSON（400 且不调用 update）', async () => {
    const updateSpy = spyOn(TTSPersonaManager, 'update').mockReturnValue(true);
    const getSpy = spyOn(TTSPersonaManager, 'get').mockReturnValue({
      id: 'p1',
      name: 'x',
      provider: 'edge',
      voice: 'v',
      speed: 1,
      language: 'zh-CN',
    } as never);
    restoreFns.push(
      () => updateSpy.mockRestore(),
      () => getSpy.mockRestore()
    );

    const invalidBodies = [
      '{}',
      '{"id":"evil"}',
      '{"speed":"fast"}',
      '{"name":123}',
      '{"speed":-1}',
      '{"language":""}',
      'null',
      '{bad-json',
    ];
    for (const raw of invalidBodies) {
      updateSpy.mockClear();
      const captured = createRes();
      await handleUpdatePersona(createJsonReq(raw), captured.res, 'p1');
      const result = captured.read();
      expect(result.status).toBe(400);
      const error = result.body['error'] as { code?: string } | undefined;
      expect(error?.code).toBe('invalid_request');
      expect(updateSpy).not.toHaveBeenCalled();
    }
  });
});
