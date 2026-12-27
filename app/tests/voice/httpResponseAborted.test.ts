/**
 * HTTP 响应流 aborted 不悬挂回归（Issue #1579）
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { EventEmitter } from 'events';
import type { ClientRequest, IncomingMessage } from 'http';
import type { RequestOptions } from 'https';
import * as httpModule from 'http';
import {
  OpenAITTSProvider,
  setOpenAIRequestImpl,
  resetOpenAIRequestImpl,
} from '@openliri/service/services/voice/services/openAITTSProvider';
import { CloudSTTProvider } from '@openliri/service/services/voice/services/cloudSTTProvider';

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function installFakeOpenAIRequest(): void {
  setOpenAIRequestImpl(((
    options: RequestOptions,
    onResponse?: (res: IncomingMessage) => void
  ) => {
    const req = new EventEmitter() as EventEmitter & {
      write: (...args: unknown[]) => void;
      end: (...args: unknown[]) => void;
      destroy: (...args: unknown[]) => void;
    };
    req.write = () => {};
    req.destroy = () => {};
    req.end = () => {
      queueMicrotask(() => {
        const res = new EventEmitter() as IncomingMessage & EventEmitter;
        res.statusCode = 200;
        onResponse?.(res);
        res.emit('aborted');
      });
    };
    return req as unknown as ClientRequest;
  }) as never);
}

let httpSpy: ReturnType<typeof spyOn> | null = null;

afterEach(() => {
  resetOpenAIRequestImpl();
  httpSpy?.mockRestore();
  httpSpy = null;
});

describe('HTTP 响应流 aborted 处理', () => {
  it('OpenAI TTS 响应 aborted 后不挂起并返回失败', async () => {
    installFakeOpenAIRequest();
    const provider = new OpenAITTSProvider({ apiKey: 'test-key' });

    const result = await Promise.race([
      provider.speak({ text: 'hello' }),
      delay(100).then(() => 'timeout' as const),
    ]);

    expect(result).not.toBe('timeout');
    if (result !== 'timeout') {
      expect(result.success).toBe(false);
      expect(result.error).toContain('中止');
    }
  });

  it('CloudSTT 响应 aborted 后不挂起并返回 error 结果', async () => {
    httpSpy = spyOn(httpModule, 'request').mockImplementation(((
      _options: unknown,
      onResponse?: (res: IncomingMessage) => void
    ) => {
      const req = new EventEmitter() as EventEmitter & {
        write: (...args: unknown[]) => void;
        end: (...args: unknown[]) => void;
        destroy: (...args: unknown[]) => void;
      };
      req.write = () => {};
      req.destroy = () => {};
      req.end = () => {
        queueMicrotask(() => {
          const res = new EventEmitter() as IncomingMessage & EventEmitter;
          res.statusCode = 200;
          onResponse?.(res);
          res.emit('aborted');
        });
      };
      return req as unknown as ClientRequest;
    }) as never);

    const provider = new CloudSTTProvider({
      apiKey: 'sk-test',
      baseUrl: 'http://127.0.0.1:9',
    });
    const result = await Promise.race([
      provider.transcribe(Buffer.alloc(300, 1)),
      delay(100).then(() => 'timeout' as const),
    ]);

    expect(result).not.toBe('timeout');
    if (result !== 'timeout') {
      expect(result.error?.message).toContain('中止');
    }
  });
});
