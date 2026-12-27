/**
 * 字幕 fallback 切句不拆小数回归（Issue #1408）
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test';
import type http from 'http';
import { EventEmitter } from 'events';
import { STTRegistry } from '@openliri/service/services/voice/services/sttRegistry';
import type { STTProvider } from '@openliri/service/services/voice/services/sttProvider';
import { handleMediaSubtitleGenerate } from '../../src/infrastructure/http/handlers/media-handlers';

const FAKE_PROVIDER_ID = 'fake-subtitle-sentence-provider';
const originalTranscribe = STTRegistry.transcribe.bind(STTRegistry);
const originalProviders = STTRegistry.getAllProviders();
const originalDefaultId = STTRegistry.getDefaultProvider()?.id;

function makeFakeProvider(): STTProvider {
  return {
    id: FAKE_PROVIDER_ID,
    name: 'Fake Subtitle Sentence Provider',
    type: 'local',
    supportsStreaming: false,
    supportsKeyterms: false,
    isAvailable: () => true,
    transcribe: async () => ({
      text: '圆周率是3.14，很重要。Hello world. Next sentence!',
      confidence: 1,
      isFinal: true,
      provider: FAKE_PROVIDER_ID,
      language: 'zh',
      duration: 6,
    }),
  };
}

function makeRequest(fileName: string, data: Buffer): http.IncomingMessage {
  const boundary = '----liriSubtitleSentenceBoundary';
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

describe('字幕 fallback 切句', () => {
  it('小数 3.14 不被拆分，中英文句末正常切分', async () => {
    STTRegistry.transcribe = (async () => ({
      text: '圆周率是3.14，很重要。Hello world. Next sentence!',
      confidence: 1,
      isFinal: true,
      provider: FAKE_PROVIDER_ID,
      language: 'zh',
      duration: 6,
    })) as unknown as typeof STTRegistry.transcribe;

    const captured = makeResponse();
    await handleMediaSubtitleGenerate(
      makeRequest('sentence.wav', Buffer.alloc(3200, 0x00)),
      captured.res
    );

    expect(captured.status()).toBe(200);
    const payload = JSON.parse(captured.body()) as {
      segments: Array<{ text: string }>;
    };
    expect(payload.segments.map((s) => s.text)).toEqual([
      '圆周率是3.14，很重要。',
      'Hello world.',
      'Next sentence!',
    ]);
  });
});
