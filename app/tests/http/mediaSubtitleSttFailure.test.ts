/**
 * 字幕接口 STT 失败态回归（Issue #1366）
 *
 * STT 无可用 Provider / 返回失败结果时必须返回非 2xx 错误，
 * 不能把空结果当作 200 成功字幕并缓存。
 */
import { describe, it, expect, afterAll, afterEach, beforeAll } from 'bun:test';
import type http from 'http';
import { EventEmitter } from 'events';
import { STTRegistry } from '@openliri/service/services/voice/services/sttRegistry';
import type { STTProvider } from '@openliri/service/services/voice/services/sttProvider';
import { handleMediaSubtitleGenerate } from '../../src/infrastructure/http/handlers/media-handlers';

const FAKE_PROVIDER_ID = 'fake-subtitle-provider';
const originalTranscribe = STTRegistry.transcribe.bind(STTRegistry);
const originalProviders = STTRegistry.getAllProviders();
const originalDefaultId = STTRegistry.getDefaultProvider()?.id;

function makeFakeProvider(): STTProvider {
  return {
    id: FAKE_PROVIDER_ID,
    name: 'Fake Subtitle Provider',
    type: 'local',
    supportsStreaming: false,
    supportsKeyterms: false,
    isAvailable: () => true,
    transcribe: async () => ({
      text: '',
      confidence: 0,
      isFinal: true,
      provider: undefined,
    }),
  };
}

function makeRequest(fileName: string, data: Buffer): http.IncomingMessage {
  const boundary = '----liriSubtitleBoundary';
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: audio/wav\r\n\r\n`
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const body = Buffer.concat([head, data, tail]);
  const req = new EventEmitter() as EventEmitter & {
    headers: Record<string, string>;
  };
  req.headers = {
    'content-type': `multipart/form-data; boundary=${boundary}`,
    'content-length': String(body.length),
  };
  queueMicrotask(() => {
    req.emit('data', body);
    req.emit('end');
  });
  return req as unknown as http.IncomingMessage;
}

function makeResponse(): {
  res: http.ServerResponse;
  status: () => number;
  body: () => unknown;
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
    body: () => (raw ? JSON.parse(raw) : null),
  };
}

beforeAll(() => {
  STTRegistry.register(makeFakeProvider(), true);
});

afterEach(() => {
  STTRegistry.transcribe =
    originalTranscribe as unknown as typeof STTRegistry.transcribe;
});

afterAll(() => {
  STTRegistry.transcribe =
    originalTranscribe as unknown as typeof STTRegistry.transcribe;
  STTRegistry.unregister(FAKE_PROVIDER_ID);
  for (const provider of originalProviders) {
    if (!STTRegistry.getProvider(provider.id)) {
      STTRegistry.register(provider, provider.id === originalDefaultId);
    }
  }
  if (originalDefaultId) STTRegistry.setDefaultProvider(originalDefaultId);
});

describe('POST /v1/media/subtitle STT failure handling', () => {
  it('STT 无可用结果（provider undefined）时返回 503 而非 200 空字幕', async () => {
    STTRegistry.transcribe = (async () => ({
      text: '',
      confidence: 0,
      isFinal: true,
      provider: undefined,
    })) as unknown as typeof STTRegistry.transcribe;

    const captured = makeResponse();
    await handleMediaSubtitleGenerate(
      makeRequest('sample.wav', Buffer.alloc(3200, 0x00)),
      captured.res
    );

    expect(captured.status()).toBe(503);
    const payload = captured.body() as { error?: unknown; id?: unknown };
    expect(payload.id).toBeUndefined();
    expect(payload.error).toBeDefined();
  });

  it('STT 返回 error 字段时返回 503 而非 200 空字幕', async () => {
    STTRegistry.transcribe = (async () => ({
      text: '',
      confidence: 0,
      isFinal: true,
      provider: FAKE_PROVIDER_ID,
      error: { code: 'TRANSCRIBE_FAILED', message: 'boom' },
    })) as unknown as typeof STTRegistry.transcribe;

    const captured = makeResponse();
    await handleMediaSubtitleGenerate(
      makeRequest('sample.wav', Buffer.alloc(3200, 0x00)),
      captured.res
    );

    expect(captured.status()).toBe(503);
    const payload = captured.body() as { id?: unknown };
    expect(payload.id).toBeUndefined();
  });

  it('STT 成功时返回 200 与字幕段落/下载地址', async () => {
    STTRegistry.transcribe = (async () => ({
      text: '你好世界',
      confidence: 1,
      isFinal: true,
      provider: FAKE_PROVIDER_ID,
      language: 'zh',
      duration: 2,
    })) as unknown as typeof STTRegistry.transcribe;

    const captured = makeResponse();
    await handleMediaSubtitleGenerate(
      makeRequest('sample.wav', Buffer.alloc(3200, 0x00)),
      captured.res
    );

    expect(captured.status()).toBe(200);
    const payload = captured.body() as {
      text?: string;
      segments?: unknown[];
      downloadSrt?: string;
    };
    expect(payload.text).toBe('你好世界');
    expect(Array.isArray(payload.segments)).toBe(true);
    expect(payload.segments!.length).toBeGreaterThan(0);
    expect(payload.downloadSrt).toContain('/download?format=srt');
  });
});
