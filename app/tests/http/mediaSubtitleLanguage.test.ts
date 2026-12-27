/**
 * 媒体字幕 multipart language 字段回归（Issue #1567）
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test';
import type http from 'http';
import { EventEmitter } from 'events';
import { STTRegistry } from '@openliri/service/services/voice/services/sttRegistry';
import type { STTProvider } from '@openliri/service/services/voice/services/sttProvider';
import { handleMediaSubtitleGenerate } from '../../src/infrastructure/http/handlers/media-handlers';

const FAKE_PROVIDER_ID = 'fake-subtitle-language-provider';
const originalTranscribe = STTRegistry.transcribe.bind(STTRegistry);
const originalProviders = STTRegistry.getAllProviders();
const originalDefaultId = STTRegistry.getDefaultProvider()?.id;

function makeFakeProvider(): STTProvider {
  return {
    id: FAKE_PROVIDER_ID,
    name: 'Fake Subtitle Language Provider',
    type: 'local',
    supportsStreaming: false,
    supportsKeyterms: false,
    isAvailable: () => true,
    transcribe: async () => ({
      text: 'hello',
      confidence: 1,
      isFinal: true,
      provider: FAKE_PROVIDER_ID,
      language: 'en',
      duration: 1,
    }),
  };
}

function makeRequest(
  fileName: string,
  data: Buffer,
  language?: string
): http.IncomingMessage {
  const boundary = '----liriSubtitleLanguageBoundary';
  const parts: Buffer[] = [];
  const fieldPart = (name: string, value: string): Buffer =>
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
    );
  const filePart = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: audio/wav\r\n\r\n`
    ),
    data,
    Buffer.from('\r\n'),
  ]);
  if (language !== undefined) {
    if (language === 'after') {
      parts.push(filePart);
      parts.push(fieldPart('language', 'en'));
    } else {
      parts.push(fieldPart('language', language));
      parts.push(filePart);
    }
  } else {
    parts.push(filePart);
  }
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

describe('媒体字幕 language 字段', () => {
  it('multipart language 字段（文件前后）传入 STTRegistry.transcribe', async () => {
    const captured: Array<{ language?: string }> = [];
    STTRegistry.transcribe = (async (
      _data: Buffer,
      options?: { language?: string }
    ) => {
      captured.push({ language: options?.language });
      return {
        text: 'hello',
        confidence: 1,
        isFinal: true,
        provider: FAKE_PROVIDER_ID,
        language: 'en',
        duration: 1,
      };
    }) as unknown as typeof STTRegistry.transcribe;

    for (const language of ['en', 'after']) {
      const res = makeResponse();
      await handleMediaSubtitleGenerate(
        makeRequest('sample.wav', Buffer.alloc(3200, 0), language),
        res.res
      );
      expect(res.status()).toBe(200);
    }

    expect(captured.map((c) => c.language)).toEqual(['en', 'en']);
  });

  it('未提供 language 字段时保持默认 zh', async () => {
    const captured: Array<{ language?: string }> = [];
    STTRegistry.transcribe = (async (
      _data: Buffer,
      options?: { language?: string }
    ) => {
      captured.push({ language: options?.language });
      return {
        text: '你好',
        confidence: 1,
        isFinal: true,
        provider: FAKE_PROVIDER_ID,
        language: 'zh',
        duration: 1,
      };
    }) as unknown as typeof STTRegistry.transcribe;

    const res = makeResponse();
    await handleMediaSubtitleGenerate(
      makeRequest('sample.wav', Buffer.alloc(3200, 0)),
      res.res
    );
    expect(res.status()).toBe(200);
    expect(captured[0]?.language).toBe('zh');
  });
});
