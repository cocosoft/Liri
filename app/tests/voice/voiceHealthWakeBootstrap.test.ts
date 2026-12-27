/**
 * health / wakeword test 懒初始化 STT Provider 回归（Issue #1458）
 */
import { describe, it, expect, afterEach, spyOn } from 'bun:test';
import type http from 'http';
import { EventEmitter } from 'events';
import { STTRegistry } from '@openliri/service/services/voice/services/sttRegistry';
import { TTSRegistry } from '@openliri/service/services/voice/services/ttsProvider';
import {
  handleVoiceHealth,
  handleTestWakeWord,
} from '../../src/infrastructure/http/handlers/voice-handlers';

const restoreFns: Array<() => void> = [];
const originalAllowCloud = process.env['LIRI_ALLOW_CLOUD_STT'];

afterEach(() => {
  while (restoreFns.length) restoreFns.pop()!();
  if (originalAllowCloud === undefined)
    delete process.env['LIRI_ALLOW_CLOUD_STT'];
  else process.env['LIRI_ALLOW_CLOUD_STT'] = originalAllowCloud;
});

function makeResponse(): {
  res: http.ServerResponse;
  status: () => number;
  body: () => string;
} {
  let status = 0;
  let raw = '';
  const resObj: {
    headersSent: boolean;
    writeHead: (code: number) => typeof resObj;
    end: (data?: string | Buffer) => typeof resObj;
  } = {
    headersSent: false,
    writeHead(code: number) {
      status = code;
      resObj.headersSent = true;
      return resObj;
    },
    end(data?: string | Buffer) {
      if (data !== undefined) raw += data.toString();
      resObj.headersSent = true;
      return resObj;
    },
  };
  return {
    res: resObj as unknown as http.ServerResponse,
    status: () => status,
    body: () => raw,
  };
}

describe('voice-handlers STT 懒初始化', () => {
  it('空注册表下 /v1/voice/health 先 registerDefaults 再探测可用性', async () => {
    delete process.env['LIRI_ALLOW_CLOUD_STT'];
    const allSpy = spyOn(STTRegistry, 'getAllProviders').mockReturnValue(
      [] as never
    );
    const regSpy = spyOn(STTRegistry, 'registerDefaults').mockResolvedValue(
      undefined
    );
    const idsSpy = spyOn(STTRegistry, 'getProviderIds').mockReturnValue([
      'local',
      'sensevoice',
    ]);
    const availSpy = spyOn(
      STTRegistry,
      'hasAvailableProvider'
    ).mockResolvedValue(true);
    const ttsSpy = spyOn(TTSRegistry, 'getProviderNames').mockReturnValue([]);
    restoreFns.push(
      () => allSpy.mockRestore(),
      () => regSpy.mockRestore(),
      () => idsSpy.mockRestore(),
      () => availSpy.mockRestore(),
      () => ttsSpy.mockRestore()
    );

    const captured = makeResponse();
    await handleVoiceHealth(
      {} as unknown as http.IncomingMessage,
      captured.res
    );

    expect(captured.status()).toBe(200);
    expect(regSpy).toHaveBeenCalledTimes(1);
    const arg = regSpy.mock.calls[0]?.[0] as { allowCloudSTT?: boolean };
    expect(arg.allowCloudSTT).toBe(false);
    const body = JSON.parse(captured.body()) as {
      stt: { available: boolean; providers: string[] };
    };
    expect(body.stt.available).toBe(true);
    expect(body.stt.providers).toEqual(['local', 'sensevoice']);
  });

  it('空注册表下 wakeword test 也先 registerDefaults 再转写检测', async () => {
    delete process.env['LIRI_ALLOW_CLOUD_STT'];
    const allSpy = spyOn(STTRegistry, 'getAllProviders').mockReturnValue(
      [] as never
    );
    const regSpy = spyOn(STTRegistry, 'registerDefaults').mockResolvedValue(
      undefined
    );
    const transcribeSpy = spyOn(STTRegistry, 'transcribe').mockResolvedValue({
      text: 'pyapp open settings',
      confidence: 0.9,
      isFinal: true,
      provider: 'local',
      language: 'zh',
      duration: 1,
    } as never);
    restoreFns.push(
      () => allSpy.mockRestore(),
      () => regSpy.mockRestore(),
      () => transcribeSpy.mockRestore()
    );

    const req = new EventEmitter() as EventEmitter & {
      headers: Record<string, string>;
    };
    req.headers = {};
    queueMicrotask(() => {
      req.emit('data', Buffer.alloc(256, 0x01));
      req.emit('end');
    });
    const captured = makeResponse();

    await handleTestWakeWord(
      req as unknown as http.IncomingMessage,
      captured.res,
      'pyapp'
    );

    expect(captured.status()).toBe(200);
    expect(regSpy).toHaveBeenCalledTimes(1);
    const body = JSON.parse(captured.body()) as {
      detected: boolean;
      matchedTrigger?: string | null;
      transcript?: string;
    };
    expect(body.detected).toBe(true);
    expect(body.matchedTrigger).toBe('pyapp');
  });
});
