/**
 * OpenAI TTS 超时/取消契约回归（P1-05）
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { EventEmitter } from 'events';
import type { ClientRequest, IncomingMessage } from 'http';
import type { RequestOptions } from 'https';
import {
  OpenAITTSProvider,
  setOpenAIRequestImpl,
  resetOpenAIRequestImpl,
} from '@openliri/service/services/voice/services/openAITTSProvider';

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

interface FakeReq extends EventEmitter {
  options: RequestOptions;
  write: (data: string) => void;
  end: () => void;
  destroy: (err?: Error) => void;
}

class FakeRequest extends EventEmitter implements FakeReq {
  destroyed = false;
  constructor(public options: RequestOptions) {
    super();
    options.signal?.addEventListener('abort', () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      this.destroyed = true;
      this.emit('error', err);
    });
  }
  write(): void {}
  end(): void {}
  destroy(err?: Error): void {
    this.destroyed = true;
    if (err) this.emit('error', err);
  }
}

let created: FakeRequest[] = [];
let respondOnEnd: ((req: FakeRequest) => void) | undefined;

function installFakeRequest(): void {
  setOpenAIRequestImpl(((options: RequestOptions) => {
    const req = new FakeRequest(options);
    created.push(req);
    const originalEnd = req.end.bind(req);
    req.end = () => {
      originalEnd();
      respondOnEnd?.(req);
    };
    return req as unknown as ClientRequest;
  }) as never);
}

async function race<T>(promise: Promise<T>): Promise<T | 'timeout'> {
  return Promise.race([promise, delay(600).then(() => 'timeout' as const)]);
}

afterEach(() => {
  resetOpenAIRequestImpl();
  created = [];
  respondOnEnd = undefined;
});

describe('OpenAITTSProvider timeout/cancel contract', () => {
  it('请求超时会失败而不是永久挂起', async () => {
    installFakeRequest();
    respondOnEnd = (req) => {
      setTimeout(() => req.emit('timeout'), 10);
    };

    const provider = new OpenAITTSProvider({
      apiKey: 'test-key',
      timeoutMs: 50,
    });
    const result = await race(provider.speak({ text: 'hello' }));

    expect(result).not.toBe('timeout');
    if (result !== 'timeout') {
      expect(result.success).toBe(false);
      expect(result.error).toContain('超时');
    }
    expect(created[0]?.options.timeout).toBe(50);
  });

  it('已 abort 的 signal 不发起请求并立即失败', async () => {
    installFakeRequest();
    const controller = new AbortController();
    controller.abort();

    const provider = new OpenAITTSProvider({ apiKey: 'test-key' });
    const result = await race(
      provider.speak({ text: 'hello', signal: controller.signal })
    );

    expect(result).not.toBe('timeout');
    if (result !== 'timeout') {
      expect(result.success).toBe(false);
      expect(result.error).toContain('取消');
    }
    expect(created).toHaveLength(0);
  });

  it('请求进行中外部 abort 会取消底层请求，stop 也会中止活跃请求', async () => {
    installFakeRequest();
    respondOnEnd = () => {};
    const controller = new AbortController();

    const provider = new OpenAITTSProvider({ apiKey: 'test-key' });
    const pending = race(
      provider.speak({ text: 'hello', signal: controller.signal })
    );
    await delay(10);
    expect(created).toHaveLength(1);
    controller.abort();
    const result = await pending;

    expect(result).not.toBe('timeout');
    if (result !== 'timeout') {
      expect(result.success).toBe(false);
      expect(result.error).toContain('取消');
    }
    expect(created[0]?.destroyed).toBe(true);

    const stopPending = race(provider.speak({ text: 'second request' }));
    await delay(10);
    expect(created).toHaveLength(2);
    provider.stop();
    const stopped = await stopPending;
    expect(stopped).not.toBe('timeout');
    expect(created[1]?.destroyed).toBe(true);
  });

  it('自定义 baseUrl 完整 URL 正确解析 hostname/port/路径前缀', async () => {
    installFakeRequest();
    respondOnEnd = (req) => {
      setTimeout(() => req.destroy(new Error('mock stop')), 5);
    };

    const provider = new OpenAITTSProvider({
      apiKey: 'test-key',
      baseUrl: 'https://proxy.example.com:8443/openai',
    });
    await race(provider.speak({ text: 'hello' }));

    expect(created).toHaveLength(1);
    const options = created[0]!.options;
    expect(options.hostname).toBe('proxy.example.com');
    expect(options.port).toBe(8443);
    expect(options.path).toBe('/openai/v1/audio/speech');
  });
});
