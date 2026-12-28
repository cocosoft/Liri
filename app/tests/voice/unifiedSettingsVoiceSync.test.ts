/**
 * 统一设置 PUT /v1/settings/voice 同步 VoiceService 运行时配置回归（Issue #1728）
 */
import { describe, it, expect, afterEach, spyOn } from 'bun:test';
import type http from 'http';
import { configManager } from '@openliri/infra/config';
import voiceService from '@openliri/service/services/voice';
import { handleSetSettings } from '../../src/infrastructure/http/handlers/config-handlers';
import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';

const restoreFns: Array<() => void> = [];

afterEach(() => {
  while (restoreFns.length) restoreFns.pop()!();
});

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
    headersSent: false,
    write: () => true,
    statusCode: 200,
  } as unknown as http.ServerResponse;
  return { res, read: () => out };
}

function createCtx(payload: unknown): HandlerCtx {
  return {
    readRequestBody: async () => JSON.stringify(payload),
    sendError: () => {},
  } as unknown as HandlerCtx;
}

describe('统一设置 voice 命名空间同步运行时', () => {
  it('PUT /v1/settings/voice 同步 language/sttProvider 到默认 VoiceService', async () => {
    const setSpy = spyOn(configManager, 'setConfigValue').mockImplementation(
      () => {}
    );
    const updateSpy = spyOn(voiceService, 'updateConfig').mockImplementation(
      () => {}
    );
    restoreFns.push(
      () => setSpy.mockRestore(),
      () => updateSpy.mockRestore()
    );

    const payload = {
      config: {
        inputLanguage: 'en-US',
        outputLanguage: 'zh-CN',
        sttProviderId: 'cloud',
      },
      wakeWords: [],
      hotkeys: {},
    };
    const { res, read } = createRes();
    await handleSetSettings(
      createCtx(payload),
      {} as http.IncomingMessage,
      res,
      'voice'
    );

    expect(read().status).toBe(200);
    const body = JSON.parse(read().body) as {
      success?: boolean;
      namespace?: string;
      value?: typeof payload;
    };
    expect(body.success).toBe(true);
    expect(body.namespace).toBe('voice');
    expect(body.value).toEqual(payload);
    expect(updateSpy).toHaveBeenCalledWith({
      language: 'en-US',
      sttProvider: 'cloud',
    });
  });

  it('outputLanguage 作为 language 回退，非 voice 命名空间不更新运行时', async () => {
    const setSpy = spyOn(configManager, 'setConfigValue').mockImplementation(
      () => {}
    );
    const updateSpy = spyOn(voiceService, 'updateConfig').mockImplementation(
      () => {}
    );
    restoreFns.push(
      () => setSpy.mockRestore(),
      () => updateSpy.mockRestore()
    );

    const voiceRes = createRes();
    await handleSetSettings(
      createCtx({ config: { outputLanguage: 'ja-JP' } }),
      {} as http.IncomingMessage,
      voiceRes.res,
      'voice'
    );
    expect(updateSpy).toHaveBeenCalledWith({
      language: 'ja-JP',
      sttProvider: undefined,
    });

    updateSpy.mockClear();
    const otherRes = createRes();
    await handleSetSettings(
      createCtx({ foo: 'bar' }),
      {} as http.IncomingMessage,
      otherRes.res,
      'other'
    );
    expect(otherRes.read().status).toBe(200);
    expect(updateSpy).not.toHaveBeenCalled();
  });
});
