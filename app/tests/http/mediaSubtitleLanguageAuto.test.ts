/**
 * 字幕 language=auto 时源语言/返回 language 不写死 zh 回归（issue #2528）。
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  spyOn,
} from 'bun:test';
import type http from 'http';
import { EventEmitter } from 'events';
import { STTRegistry } from '@openliri/service/services/voice/services/sttRegistry';
import type { STTProvider } from '@openliri/service/services/voice/services/sttProvider';
import { getCoreAPI } from '../../src/runtime/api/CoreAPIImpl';
import { handleMediaSubtitleGenerate } from '../../src/infrastructure/http/handlers/media-handlers';

const FAKE_PROVIDER_ID = 'fake-subtitle-auto-language-provider';
const originalTranscribe = STTRegistry.transcribe.bind(STTRegistry);
const originalProviders = STTRegistry.getAllProviders();
const originalDefaultId = STTRegistry.getDefaultProvider()?.id;

function makeFakeProvider(): STTProvider {
  return {
    id: FAKE_PROVIDER_ID,
    name: 'Fake Auto Language Provider',
    type: 'local',
    supportsStreaming: false,
    supportsKeyterms: false,
    isAvailable: () => true,
    transcribe: async () => ({
      text: 'hello',
      confidence: 1,
      isFinal: true,
      provider: FAKE_PROVIDER_ID,
      duration: 1,
    }),
  };
}

function makeRequest(fields: Record<string, string>): http.IncomingMessage {
  const boundary = '----liriSubtitleAutoLanguageBoundary';
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
      )
    );
  }
  parts.push(
    Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="sample.wav"\r\nContent-Type: audio/wav\r\n\r\n`
      ),
      Buffer.alloc(3200, 0),
      Buffer.from('\r\n'),
    ])
  );
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  const body = Buffer.concat(parts);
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

let aiOpsSpy: { mockRestore: () => void } | undefined;

beforeAll(() => {
  STTRegistry.register(makeFakeProvider(), true);
  aiOpsSpy = spyOn(getCoreAPI(), 'getAiOpsPort').mockResolvedValue({
    translateText: async () => ({ translatedText: '你好' }),
  } as never);
});

afterEach(() => {
  STTRegistry.transcribe =
    originalTranscribe as unknown as typeof STTRegistry.transcribe;
});

afterAll(() => {
  aiOpsSpy?.mockRestore();
  aiOpsSpy = undefined;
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

describe('字幕 language=auto（issue #2528）', () => {
  it('STT 未返回 language 时翻译源语言与响应 language 使用 auto', async () => {
    const capturedSources: string[] = [];
    STTRegistry.transcribe = (async () => ({
      text: 'hello world',
      confidence: 1,
      isFinal: true,
      provider: FAKE_PROVIDER_ID,
      duration: 1,
    })) as unknown as typeof STTRegistry.transcribe;
    aiOpsSpy?.mockRestore();
    aiOpsSpy = spyOn(getCoreAPI(), 'getAiOpsPort').mockResolvedValue({
      translateText: async (req: { sourceLang: string }) => {
        capturedSources.push(req.sourceLang);
        return { translatedText: '你好世界' };
      },
    } as never);

    const res = makeResponse();
    await handleMediaSubtitleGenerate(
      makeRequest({
        language: 'auto',
        targetLang: 'zh',
        autoTranslate: 'true',
      }),
      res.res
    );

    expect(res.status()).toBe(200);
    const body = JSON.parse(res.body());
    expect(body.language).toBe('auto');
    expect(capturedSources).toEqual(['auto']);
  });
});
