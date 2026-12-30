/**
 * 字幕接口 .webm MIME 消歧回归（issue #2228）。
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
import { videoProcessor } from '@openliri/infra/media/video/VideoProcessor';
import { handleMediaSubtitleGenerate } from '../../src/infrastructure/http/handlers/media-handlers';

const FAKE_PROVIDER_ID = 'fake-subtitle-webm-provider';
const originalTranscribe = STTRegistry.transcribe.bind(STTRegistry);
const originalProviders = STTRegistry.getAllProviders();
const originalDefaultId = STTRegistry.getDefaultProvider()?.id;

function makeFakeProvider(): STTProvider {
  return {
    id: FAKE_PROVIDER_ID,
    name: 'Fake Webm STT Provider',
    type: 'local',
    supportsStreaming: false,
    supportsKeyterms: false,
    isAvailable: () => true,
    transcribe: async () => ({
      text: '音频内容',
      confidence: 1,
      isFinal: true,
      provider: FAKE_PROVIDER_ID,
      language: 'zh',
    }),
  };
}

function makeRequest(
  fileName: string,
  partMime: string,
  data: Buffer
): http.IncomingMessage {
  const boundary = '----liriWebmBoundary';
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: ${partMime}\r\n\r\n`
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

function makeResponse() {
  let status = 0;
  let raw = '';
  const resObj = {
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

describe('media subtitle webm MIME（issue #2228）', () => {
  it('audio/webm 走音频直转 STT，不调用 videoProcessor.extractAudio', async () => {
    STTRegistry.transcribe = (async () => ({
      text: '音频内容',
      confidence: 1,
      isFinal: true,
      provider: FAKE_PROVIDER_ID,
      language: 'zh',
    })) as unknown as typeof STTRegistry.transcribe;
    const extractSpy = spyOn(videoProcessor, 'extractAudio').mockResolvedValue(
      false
    );
    try {
      const captured = makeResponse();
      await handleMediaSubtitleGenerate(
        makeRequest('recording.webm', 'audio/webm', Buffer.alloc(64, 1)),
        captured.res
      );
      expect(captured.status()).toBe(200);
      expect(extractSpy).not.toHaveBeenCalled();
    } finally {
      extractSpy.mockRestore();
    }
  });

  it('video/webm 仍按视频提取音频', async () => {
    const extractSpy = spyOn(videoProcessor, 'extractAudio').mockResolvedValue(
      false
    );
    try {
      const captured = makeResponse();
      await handleMediaSubtitleGenerate(
        makeRequest('clip.webm', 'video/webm', Buffer.alloc(64, 1)),
        captured.res
      );
      expect(captured.status()).toBe(500);
      expect(extractSpy).toHaveBeenCalledTimes(1);
    } finally {
      extractSpy.mockRestore();
    }
  });
});
