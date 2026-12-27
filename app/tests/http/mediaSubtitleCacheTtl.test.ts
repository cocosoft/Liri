/**
 * 字幕缓存 TTL / 过期回归（Issue #1396）
 */
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  afterEach,
  spyOn,
} from 'bun:test';
import type http from 'http';
import { EventEmitter } from 'events';
import { STTRegistry } from '@openliri/service/services/voice/services/sttRegistry';
import type { STTProvider } from '@openliri/service/services/voice/services/sttProvider';
import {
  handleMediaSubtitleGenerate,
  handleMediaSubtitleDownload,
} from '../../src/infrastructure/http/handlers/media-handlers';

const FAKE_PROVIDER_ID = 'fake-subtitle-cache-provider';
const originalTranscribe = STTRegistry.transcribe.bind(STTRegistry);
const originalProviders = STTRegistry.getAllProviders();
const originalDefaultId = STTRegistry.getDefaultProvider()?.id;
const restoreFns: Array<() => void> = [];

function makeFakeProvider(): STTProvider {
  return {
    id: FAKE_PROVIDER_ID,
    name: 'Fake Subtitle Cache Provider',
    type: 'local',
    supportsStreaming: false,
    supportsKeyterms: false,
    isAvailable: () => true,
    transcribe: async () => ({
      text: '缓存测试字幕',
      confidence: 1,
      isFinal: true,
      provider: FAKE_PROVIDER_ID,
      language: 'zh',
      duration: 2,
    }),
  };
}

function makeRequest(fileName: string, data: Buffer): http.IncomingMessage {
  const boundary = '----liriSubtitleCacheBoundary';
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

beforeAll(() => {
  STTRegistry.register(makeFakeProvider(), true);
});

afterEach(() => {
  while (restoreFns.length) restoreFns.pop()!();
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

describe('字幕缓存 TTL', () => {
  it('生成后可下载，超过 TTL 后下载返回 404 且不再保留', async () => {
    STTRegistry.transcribe = (async () => ({
      text: '缓存测试字幕',
      confidence: 1,
      isFinal: true,
      provider: FAKE_PROVIDER_ID,
      language: 'zh',
      duration: 2,
    })) as unknown as typeof STTRegistry.transcribe;

    const baseNow = 1_700_000_000_000;
    const nowSpy = spyOn(Date, 'now').mockReturnValue(baseNow);
    restoreFns.push(() => nowSpy.mockRestore());

    const genRes = makeResponse();
    await handleMediaSubtitleGenerate(
      makeRequest('cache.wav', Buffer.alloc(3200, 0x00)),
      genRes.res
    );
    expect(genRes.status()).toBe(200);
    const generated = JSON.parse(genRes.body()) as { id: string };
    expect(generated.id).toBeTruthy();

    // 未过期：可下载
    const req1 = {
      url: `/v1/media/subtitle/${generated.id}/download?format=srt`,
      headers: {},
    } as unknown as http.IncomingMessage;
    const dlRes1 = makeResponse();
    await handleMediaSubtitleDownload(req1, dlRes1.res, generated.id);
    expect(dlRes1.status()).toBe(200);
    expect(dlRes1.body()).toContain('缓存测试字幕');

    // 前进 24 小时（超过 TTL）
    nowSpy.mockReturnValue(baseNow + 24 * 60 * 60 * 1000);
    const req2 = {
      url: `/v1/media/subtitle/${generated.id}/download?format=srt`,
      headers: {},
    } as unknown as http.IncomingMessage;
    const dlRes2 = makeResponse();
    await handleMediaSubtitleDownload(req2, dlRes2.res, generated.id);
    expect(dlRes2.status()).toBe(404);
  });
});
