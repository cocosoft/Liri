/**
 * 媒体字幕自动翻译回归（Issue #1781）
 *
 * POST /v1/media/subtitle 支持 targetLang / autoTranslate / bilingual：
 * - 生成原文后按段调用 TranslationService，保留时间轴；
 * - 下载接口支持译文/双语 SRT/TXT；
 * - 翻译失败、未配置模型、预算闸门拒发必须显式返回错误，不得缓存空译文。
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
  AppError,
  ErrorCategory,
  ErrorSeverity,
} from '@openliri/infra/error/types';
import { translationService } from '../../src/ai/translation/TranslationService';
import { getCoreAPI } from '../../src/runtime/api/CoreAPIImpl';
import {
  handleMediaSubtitleGenerate,
  handleMediaSubtitleDownload,
} from '../../src/infrastructure/http/handlers/media-handlers';

const FAKE_PROVIDER_ID = 'fake-subtitle-translation-provider';
const originalTranscribe = STTRegistry.transcribe.bind(STTRegistry);
const originalProviders = STTRegistry.getAllProviders();
const originalDefaultId = STTRegistry.getDefaultProvider()?.id;
const restoreFns: Array<() => void> = [];
let aiOpsSpy: { mockRestore: () => void } | undefined;

function makeFakeProvider(): STTProvider {
  return {
    id: FAKE_PROVIDER_ID,
    name: 'Fake Subtitle Translation Provider',
    type: 'local',
    supportsStreaming: false,
    supportsKeyterms: false,
    isAvailable: () => true,
    transcribe: async () => ({
      text: '你好世界。早上好。',
      confidence: 1,
      isFinal: true,
      provider: FAKE_PROVIDER_ID,
      language: 'zh',
      duration: 4,
    }),
  };
}

function makeRequest(
  fileName: string,
  data: Buffer,
  fields: Record<string, string> = {}
): http.IncomingMessage {
  const boundary = '----liriSubtitleTranslationBoundary';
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
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: audio/wav\r\n\r\n`
      ),
      data,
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

function makeDownloadRequest(format: string): http.IncomingMessage {
  return {
    url: `/v1/media/subtitle/x/download?format=${format}`,
    headers: {},
  } as unknown as http.IncomingMessage;
}

async function generateWithSegments(fields: Record<string, string>): Promise<{
  status: number;
  payload: Record<string, unknown>;
}> {
  STTRegistry.transcribe = (async () => ({
    text: '你好世界。早上好。',
    confidence: 1,
    isFinal: true,
    provider: FAKE_PROVIDER_ID,
    language: 'zh',
    duration: 4,
    segments: [
      { text: '你好世界。', start: 0.5, end: 2 },
      { text: '早上好。', start: 2.5, end: 4 },
    ],
  })) as unknown as typeof STTRegistry.transcribe;

  const res = makeResponse();
  await handleMediaSubtitleGenerate(
    makeRequest('sample.wav', Buffer.alloc(3200, 0x00), fields),
    res.res
  );
  const raw = res.body();
  return {
    status: res.status(),
    payload: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
  };
}

beforeAll(() => {
  STTRegistry.register(makeFakeProvider(), true);
  const spy = spyOn(getCoreAPI(), 'getAiOpsPort').mockResolvedValue({
    translateText: (request: {
      text: string;
      sourceLang: string;
      targetLang: string;
      model?: string;
    }) => translationService.translate(request as never),
  } as never);
  aiOpsSpy = spy;
});

afterEach(() => {
  while (restoreFns.length) restoreFns.pop()!();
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

describe('POST /v1/media/subtitle 自动翻译（Issue #1781）', () => {
  it('targetLang 触发按段翻译并保留时间轴，返回译文与双语下载链接', async () => {
    const translateSpy = spyOn(translationService, 'translate');
    translateSpy.mockImplementation((async (request: {
      text: string;
      sourceLang: string;
      targetLang: string;
    }) => {
      const text = request.text.includes('你好世界')
        ? 'Hello world.'
        : 'Good morning.';
      return {
        id: 't-1',
        sourceText: request.text,
        translatedText: text,
        sourceLang: request.sourceLang,
        targetLang: request.targetLang,
        model: 'fake-model',
        durationMs: 10,
        createdAt: 1,
      };
    }) as never);
    restoreFns.push(() => translateSpy.mockRestore());

    const generated = await generateWithSegments({
      targetLang: 'en',
      autoTranslate: 'true',
      bilingual: 'true',
    });

    expect(generated.status).toBe(200);
    expect(translateSpy).toHaveBeenCalledTimes(2);
    const calls = translateSpy.mock.calls as unknown as Array<
      [{ targetLang: string }]
    >;
    expect(calls.map((c) => c[0].targetLang)).toEqual(['en', 'en']);

    const payload = generated.payload as {
      id: string;
      segments: Array<{
        index: number;
        start: number;
        end: number;
        text: string;
      }>;
      translatedText?: string;
      translatedSegments?: Array<{
        index: number;
        start: number;
        end: number;
        text: string;
      }>;
      targetLang?: string;
      downloadTranslatedSrt?: string;
      downloadTranslatedTxt?: string;
      downloadBilingualSrt?: string;
      downloadBilingualTxt?: string;
    };

    expect(payload.targetLang).toBe('en');
    expect(payload.translatedText).toBe('Hello world.\nGood morning.');
    expect(payload.segments.map((s) => s.text)).toEqual([
      '你好世界。',
      '早上好。',
    ]);
    expect(payload.translatedSegments).toEqual([
      { index: 1, start: 0.5, end: 2, text: 'Hello world.' },
      { index: 2, start: 2.5, end: 4, text: 'Good morning.' },
    ]);
    expect(payload.downloadTranslatedSrt).toContain(
      `/v1/media/subtitle/${payload.id}/download?format=translated-srt`
    );
    expect(payload.downloadTranslatedTxt).toContain('format=translated-txt');
    expect(payload.downloadBilingualSrt).toContain('format=bilingual-srt');
    expect(payload.downloadBilingualTxt).toContain('format=bilingual-txt');

    const download = async (format: string): Promise<string> => {
      const dlRes = makeResponse();
      const req = makeDownloadRequest(format);
      (req as unknown as { url: string }).url =
        `/v1/media/subtitle/${payload.id}/download?format=${format}`;
      await handleMediaSubtitleDownload(req, dlRes.res, payload.id);
      expect(dlRes.status()).toBe(200);
      return dlRes.body();
    };

    const srt = await download('srt');
    expect(srt).toContain('你好世界。');
    expect(srt).not.toContain('Hello world.');

    const translatedSrt = await download('translated-srt');
    expect(translatedSrt).toContain('00:00:00,500 --> 00:00:02,000');
    expect(translatedSrt).toContain('Hello world.');
    expect(translatedSrt).toContain('00:00:02,500 --> 00:00:04,000');
    expect(translatedSrt).not.toContain('你好世界。');

    const bilingualSrt = await download('bilingual-srt');
    expect(bilingualSrt).toContain('00:00:00,500 --> 00:00:02,000');
    expect(bilingualSrt).toContain('你好世界。');
    expect(bilingualSrt).toContain('Hello world.');

    const translatedTxt = await download('translated-txt');
    expect(translatedTxt).toBe('Hello world.\nGood morning.');

    const bilingualTxt = await download('bilingual-txt');
    expect(bilingualTxt).toContain('你好世界。');
    expect(bilingualTxt).toContain('Hello world.');
    expect(bilingualTxt).toContain('早上好。');
    expect(bilingualTxt).toContain('Good morning.');
  });

  it('autoTranslate=false 时不调用翻译且不返回译文', async () => {
    const translateSpy = spyOn(
      translationService,
      'translate'
    ).mockResolvedValue({} as never);
    restoreFns.push(() => translateSpy.mockRestore());

    const generated = await generateWithSegments({
      targetLang: 'en',
      autoTranslate: 'false',
    });
    expect(generated.status).toBe(200);
    expect(translateSpy).not.toHaveBeenCalled();
    expect(generated.payload.translatedText).toBeUndefined();
    expect(generated.payload.downloadBilingualSrt).toBeUndefined();
  });

  it('autoTranslate=true 缺 targetLang 返回 400', async () => {
    const translateSpy = spyOn(
      translationService,
      'translate'
    ).mockResolvedValue({} as never);
    restoreFns.push(() => translateSpy.mockRestore());

    const generated = await generateWithSegments({ autoTranslate: 'true' });
    expect(generated.status).toBe(400);
    expect(translateSpy).not.toHaveBeenCalled();
    expect(
      (generated.payload as { error?: { code?: string; message?: string } })
        .error?.message
    ).toContain('targetLang');
  });

  it('未配置翻译模型时返回明确错误而非空译文', async () => {
    const translateSpy = spyOn(
      translationService,
      'translate'
    ).mockRejectedValue(
      new AppError(
        '未配置翻译模型，请在"模型管理 → 任务分工"中设置翻译模型',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'TRANSLATION_NO_MODEL'
      )
    );
    restoreFns.push(() => translateSpy.mockRestore());

    const generated = await generateWithSegments({ targetLang: 'en' });
    expect(generated.status).toBe(503);
    const error = (
      generated.payload as { error?: { code?: string; message?: string } }
    ).error;
    expect(error?.code).toBe('TRANSLATION_NO_MODEL');
    expect(error?.message).toContain('未配置翻译模型');
    expect(generated.payload.id).toBeUndefined();
  });

  it('翻译预算闸门拒发时返回 429 与 DAILY_BUDGET_EXCEEDED', async () => {
    const translateSpy = spyOn(
      translationService,
      'translate'
    ).mockRejectedValue(
      new AppError(
        '今日额度已用完，本次未调用模型',
        ErrorCategory.RESOURCE,
        ErrorSeverity.MEDIUM,
        'DAILY_BUDGET_EXCEEDED',
        { entry: 'translation' }
      )
    );
    restoreFns.push(() => translateSpy.mockRestore());

    const generated = await generateWithSegments({ targetLang: 'en' });
    expect(generated.status).toBe(429);
    const error = (
      generated.payload as { error?: { code?: string; message?: string } }
    ).error;
    expect(error?.code).toBe('DAILY_BUDGET_EXCEEDED');
    expect(error?.message).toContain('今日额度已用完');
  });

  it('未翻译的字幕请求译文/双语下载格式时返回 400', async () => {
    const res = makeResponse();
    await handleMediaSubtitleGenerate(
      makeRequest('sample.wav', Buffer.alloc(3200, 0x00)),
      res.res
    );
    expect(res.status()).toBe(200);
    const payload = JSON.parse(res.body()) as { id: string };

    const dlRes = makeResponse();
    await handleMediaSubtitleDownload(
      {
        url: `/v1/media/subtitle/${payload.id}/download?format=bilingual-srt`,
        headers: {},
      } as unknown as http.IncomingMessage,
      dlRes.res,
      payload.id
    );
    expect(dlRes.status()).toBe(400);
    expect(dlRes.body()).toContain('译文');
  });
});
