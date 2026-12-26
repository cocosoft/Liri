// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * HTTP `/v1/voice/transcribe` 的 STT Provider 注册接线守卫（2026-12-16）。
 *
 * 锁死：空注册表时统一走 `STTRegistry.registerDefaults`（与 voice_input / bridge 同源，
 * 含 SenseVoice）且云端注册严格受 `LIRI_ALLOW_CLOUD_STT` 隐私门约束；已有 Provider 不重复注册。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import type http from 'http';
import { STTRegistry } from '@openliri/service/services/voice/services/sttRegistry';
import { TTSRegistry } from '@openliri/service/services/voice/services/ttsProvider';
import {
  handleListVoiceProviders,
  handleSTTTranscribe,
  handleVoiceHealth,
} from '../../src/infrastructure/http/handlers/voice-handlers';

function createJsonReq(payload: unknown): http.IncomingMessage {
  const text = JSON.stringify(payload);
  const handlers: Record<string, ((arg?: unknown) => void)[]> = {};
  return {
    method: 'POST',
    url: '/v1/voice/transcribe',
    headers: { 'content-type': 'application/json' },
    on: (event: string, cb: (arg?: unknown) => void) => {
      (handlers[event] ??= []).push(cb);
      if (event === 'end') {
        queueMicrotask(() => {
          for (const handler of handlers['data'] ?? []) {
            handler(Buffer.from(text));
          }
          for (const handler of handlers['end'] ?? []) handler();
        });
      }
    },
  } as unknown as http.IncomingMessage;
}

function createRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: Record<string, unknown> };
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
  return {
    res,
    read: () => ({
      status: out.status,
      body: out.body ? (JSON.parse(out.body) as Record<string, unknown>) : {},
    }),
  };
}

const originalAllowCloud = process.env['LIRI_ALLOW_CLOUD_STT'];

afterEach(() => {
  if (originalAllowCloud === undefined)
    delete process.env['LIRI_ALLOW_CLOUD_STT'];
  else process.env['LIRI_ALLOW_CLOUD_STT'] = originalAllowCloud;
});

describe('voice-handlers STT 注册接线', () => {
  it('空注册表 ⇒ registerDefaults(allowCloudSTT=false) 且完成转写', async () => {
    delete process.env['LIRI_ALLOW_CLOUD_STT'];
    const providers = spyOn(STTRegistry, 'getAllProviders').mockReturnValue([]);
    const register = spyOn(STTRegistry, 'registerDefaults').mockResolvedValue(
      undefined
    );
    const transcribe = spyOn(STTRegistry, 'transcribe').mockResolvedValue({
      text: '你好',
      confidence: 0.9,
      isFinal: true,
      duration: 1,
      language: 'zh-CN',
      provider: 'local',
    } as never);
    try {
      const { res, read } = createRes();
      await handleSTTTranscribe(
        createJsonReq({
          audioData: Buffer.from('RIFF....WAVE').toString('base64'),
          language: 'zh-CN',
        }),
        res
      );
      expect(read().status).toBe(200);
      expect(read().body['text']).toBe('你好');
      expect(register).toHaveBeenCalledTimes(1);
      const arg = register.mock.calls[0][0] as { allowCloudSTT?: boolean };
      expect(arg.allowCloudSTT).toBe(false);
      expect(transcribe).toHaveBeenCalledTimes(1);
    } finally {
      providers.mockRestore();
      register.mockRestore();
      transcribe.mockRestore();
    }
  });

  it('转写响应 provider 返回实际成功 Provider（故障转移后不使用请求 Provider）', async () => {
    const localProvider = {
      id: 'local',
      name: 'Local',
      type: 'local',
      isAvailable: async () => true,
    };
    const cloudProvider = {
      id: 'cloud',
      name: 'Cloud',
      type: 'cloud',
      isAvailable: async () => true,
    };
    const providers = spyOn(STTRegistry, 'getAllProviders').mockReturnValue([
      localProvider,
      cloudProvider,
    ] as never);
    const transcribe = spyOn(STTRegistry, 'transcribe').mockResolvedValue({
      text: '识别成功',
      confidence: 0.9,
      isFinal: true,
      duration: 1,
      language: 'zh-CN',
      provider: 'cloud',
    } as never);
    try {
      const { res, read } = createRes();
      await handleSTTTranscribe(
        createJsonReq({
          audioData: Buffer.from('RIFF....WAVE').toString('base64'),
          providerId: 'local',
        }),
        res
      );
      expect(read().status).toBe(200);
      const body = read().body as {
        provider?: { id?: string };
      };
      expect(body.provider?.id).toBe('cloud');
    } finally {
      providers.mockRestore();
      transcribe.mockRestore();
    }
  });

  it('显式 LIRI_ALLOW_CLOUD_STT=true ⇒ 透传 allowCloudSTT=true', async () => {
    process.env['LIRI_ALLOW_CLOUD_STT'] = 'true';
    const providers = spyOn(STTRegistry, 'getAllProviders').mockReturnValue([]);
    const register = spyOn(STTRegistry, 'registerDefaults').mockResolvedValue(
      undefined
    );
    const transcribe = spyOn(STTRegistry, 'transcribe').mockResolvedValue({
      text: 'ok',
      confidence: 0.9,
      isFinal: true,
      duration: 1,
      language: 'zh-CN',
      provider: 'local',
    } as never);
    try {
      const { res } = createRes();
      await handleSTTTranscribe(
        createJsonReq({
          audioData: Buffer.from('RIFF....WAVE').toString('base64'),
        }),
        res
      );
      const arg = register.mock.calls[0][0] as { allowCloudSTT?: boolean };
      expect(arg.allowCloudSTT).toBe(true);
    } finally {
      providers.mockRestore();
      register.mockRestore();
      transcribe.mockRestore();
    }
  });

  it('list providers 空注册表 ⇒ 复用 registerDefaults 并返回 provider ids', async () => {
    delete process.env['LIRI_ALLOW_CLOUD_STT'];
    const providers = spyOn(STTRegistry, 'getAllProviders').mockReturnValue([]);
    const register = spyOn(STTRegistry, 'registerDefaults').mockResolvedValue(
      undefined
    );
    const ids = spyOn(STTRegistry, 'getProviderIds').mockReturnValue([
      'local',
      'sensevoice',
    ]);
    try {
      const { res, read } = createRes();
      await handleListVoiceProviders(
        {} as unknown as http.IncomingMessage,
        res
      );
      expect(read().status).toBe(200);
      expect(read().body).toEqual(['local', 'sensevoice']);
      expect(register).toHaveBeenCalledTimes(1);
      const arg = register.mock.calls[0][0] as { allowCloudSTT?: boolean };
      expect(arg.allowCloudSTT).toBe(false);
    } finally {
      providers.mockRestore();
      register.mockRestore();
      ids.mockRestore();
    }
  });

  it('health 的 stt.available 取自真实可用性探测而非注册数量', async () => {
    const ttsNames = spyOn(TTSRegistry, 'getProviderNames').mockReturnValue([
      'edge',
    ]);
    const sttIds = spyOn(STTRegistry, 'getProviderIds').mockReturnValue([
      'local',
      'sensevoice',
    ]);
    const hasAvailable = spyOn(
      STTRegistry,
      'hasAvailableProvider'
    ).mockResolvedValue(false);
    try {
      const { res, read } = createRes();
      await handleVoiceHealth({} as unknown as http.IncomingMessage, res);
      const body = read().body as {
        stt: { available: boolean; providers: string[] };
      };
      expect(body.stt.available).toBe(false);
      expect(body.stt.providers).toEqual(['local', 'sensevoice']);
      expect(hasAvailable).toHaveBeenCalledTimes(1);
      hasAvailable.mockResolvedValue(true);
      const { res: res2, read: read2 } = createRes();
      await handleVoiceHealth({} as unknown as http.IncomingMessage, res2);
      expect(
        (read2().body as { stt: { available: boolean } }).stt.available
      ).toBe(true);
    } finally {
      ttsNames.mockRestore();
      sttIds.mockRestore();
      hasAvailable.mockRestore();
    }
  });

  it('已有 Provider ⇒ 不重复 registerDefaults', async () => {
    const providers = spyOn(STTRegistry, 'getAllProviders').mockReturnValue([
      { id: 'local', name: 'Local', type: 'local' },
    ] as never);
    const register = spyOn(STTRegistry, 'registerDefaults');
    const transcribe = spyOn(STTRegistry, 'transcribe').mockResolvedValue({
      text: 'ok',
      confidence: 0.9,
      isFinal: true,
      duration: 1,
      language: 'zh-CN',
      provider: 'local',
    } as never);
    const defaultProvider = spyOn(STTRegistry, 'getDefaultProvider');
    try {
      const { res, read } = createRes();
      await handleSTTTranscribe(
        createJsonReq({
          audioData: Buffer.from('RIFF....WAVE').toString('base64'),
        }),
        res
      );
      expect(read().status).toBe(200);
      expect(register).not.toHaveBeenCalled();
    } finally {
      providers.mockRestore();
      register.mockRestore();
      transcribe.mockRestore();
      defaultProvider.mockRestore();
    }
  });
});
