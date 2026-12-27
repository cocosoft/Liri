/**
 * OpenAITTSProvider 输入校验回归（Issue #1578）
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { EventEmitter } from 'events';
import type { ClientRequest, IncomingMessage } from 'http';
import type { RequestOptions } from 'https';
import { existsSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  OpenAITTSProvider,
  setOpenAIRequestImpl,
  resetOpenAIRequestImpl,
} from '@openliri/service/services/voice/services/openAITTSProvider';

let created = 0;

function installFakeRequest(): void {
  created = 0;
  setOpenAIRequestImpl(((
    options: RequestOptions,
    onResponse?: (res: IncomingMessage) => void
  ) => {
    created++;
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
        res.emit('data', Buffer.from('audio'));
        res.emit('end');
      });
    };
    return req as unknown as ClientRequest;
  }) as never);
}

afterEach(() => {
  resetOpenAIRequestImpl();
  created = 0;
});

describe('OpenAITTSProvider 输入校验', () => {
  it('无效 voice / 空文本不发起请求且返回失败', async () => {
    installFakeRequest();
    const provider = new OpenAITTSProvider({ apiKey: 'test-key' });

    const unknownVoice = await provider.speak({
      text: 'hello',
      voice: 'unknown-voice',
    });
    expect(unknownVoice.success).toBe(false);

    const file = join(tmpdir(), `openai-tts-validate-${Date.now()}.mp3`);
    try {
      const emptySave = await provider.save({
        text: '',
        voice: 'alloy',
        filename: file,
      });
      expect(emptySave.success).toBe(false);
      expect(existsSync(file)).toBe(false);

      const unknownSave = await provider.save({
        text: 'hello',
        voice: 'unknown-voice',
        filename: file,
      });
      expect(unknownSave.success).toBe(false);
      expect(existsSync(file)).toBe(false);
    } finally {
      if (existsSync(file)) unlinkSync(file);
    }

    expect(created).toBe(0);
  });
});
