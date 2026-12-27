/**
 * OpenAITTSProvider 同步异常 cleanup 回归（Issue #1684）
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { EventEmitter } from 'events';
import type { ClientRequest } from 'http';
import {
  OpenAITTSProvider,
  setOpenAIRequestImpl,
  resetOpenAIRequestImpl,
} from '@openliri/service/services/voice/services/openAITTSProvider';

afterEach(() => {
  resetOpenAIRequestImpl();
});

function activeControllerCount(provider: OpenAITTSProvider): number {
  return (provider as unknown as { activeControllers: Set<unknown> })
    .activeControllers.size;
}

describe('OpenAITTSProvider 同步异常 cleanup', () => {
  it('requestImpl 同步抛错后 activeControllers 清空', async () => {
    setOpenAIRequestImpl((() => {
      throw new Error('sync create failed');
    }) as never);
    const provider = new OpenAITTSProvider({ apiKey: 'k' });
    const controller = new AbortController();

    const result = await provider.speak({
      text: 'hello',
      signal: controller.signal,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('sync create failed');
    expect(activeControllerCount(provider)).toBe(0);
  });

  it('req.write 同步抛错后 cleanup 并 destroy 请求', async () => {
    let destroyed = 0;
    setOpenAIRequestImpl(((options: unknown, cb?: (res: unknown) => void) => {
      void options;
      void cb;
      const req = new EventEmitter() as EventEmitter & {
        write: (...args: unknown[]) => void;
        end: (...args: unknown[]) => void;
        destroy: (...args: unknown[]) => void;
      };
      req.write = () => {
        throw new Error('write failed');
      };
      req.end = () => {};
      req.destroy = () => {
        destroyed++;
      };
      return req as unknown as ClientRequest;
    }) as never);

    const provider = new OpenAITTSProvider({ apiKey: 'k' });
    const result = await provider.speak({ text: 'hello' });

    expect(result.success).toBe(false);
    expect(result.error).toContain('write failed');
    expect(activeControllerCount(provider)).toBe(0);
    expect(destroyed).toBeGreaterThanOrEqual(1);
  });
});
