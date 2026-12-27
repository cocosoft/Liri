/**
 * 字幕 SRT 时间戳精度回归（Issue #1397）
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test';
import type http from 'http';
import { EventEmitter } from 'events';
import { STTRegistry } from '@openliri/service/services/voice/services/sttRegistry';
import type { STTProvider } from '@openliri/service/services/voice/services/sttProvider';
import {
  handleMediaSubtitleGenerate,
  handleMediaSubtitleDownload,
} from '../../src/infrastructure/http/handlers/media-handlers';

const FAKE_PROVIDER_ID = 'fake-subtitle-srt-provider';
const originalTranscribe = STTRegistry.transcribe.bind(STTRegistry);
const originalProviders = STTRegistry.getAllProviders();
const originalDefaultId = STTRegistry.getDefaultProvider()?.id;

function makeFakeProvider(): STTProvider {
  return {
    id: FAKE_PROVIDER_ID,
    name: 'Fake Subtitle SRT Provider',
    type: 'local',
    supportsStreaming: false,
    supportsKeyterms: false,
    isAvailable: () => true,
    transcribe: async () => ({
      text: 'hello next',
      confidence: 1,
      isFinal: true,
      provider: FAKE_PROVIDER_ID,
      language: 'zh',
      duration: 60,
    }),
  };
}

function makeRequest(fileName: string, data: Buffer): http.IncomingMessage {
  const boundary = '----liriSubtitleSrtBoundary';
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

describe('字幕 SRT 时间戳精度', () => {
  it('0.29 / 1.234 / 59.9996 正确四舍五入到毫秒并处理进位', async () => {
    STTRegistry.transcribe = (async () => ({
      text: 'hello next',
      confidence: 1,
      isFinal: true,
      provider: FAKE_PROVIDER_ID,
      language: 'zh',
      duration: 60,
      segments: [
        { text: 'hello', start: 0.29, end: 1.234 },
        { text: 'next', start: 59.9996, end: 60 },
      ],
    })) as unknown as typeof STTRegistry.transcribe;

    const genRes = makeResponse();
    await handleMediaSubtitleGenerate(
      makeRequest('srt.wav', Buffer.alloc(3200, 0x00)),
      genRes.res
    );
    expect(genRes.status()).toBe(200);
    const generated = JSON.parse(genRes.body()) as { id: string };

    const req = {
      url: `/v1/media/subtitle/${generated.id}/download?format=srt`,
      headers: {},
    } as unknown as http.IncomingMessage;
    const dlRes = makeResponse();
    await handleMediaSubtitleDownload(req, dlRes.res, generated.id);

    expect(dlRes.status()).toBe(200);
    const srt = dlRes.body();
    expect(srt).toContain('00:00:00,290 --> 00:00:01,234');
    expect(srt).toContain('00:01:00,000 --> 00:01:00,000');
  });
});
