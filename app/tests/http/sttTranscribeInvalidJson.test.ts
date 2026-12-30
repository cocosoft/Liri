/**
 * handleSTTTranscribe 非法 JSON/类型错误返回 400 回归（issue #2243）。
 */
import { describe, expect, it } from 'bun:test';
import type http from 'http';
import { EventEmitter } from 'node:events';
import { handleSTTTranscribe } from '../../src/infrastructure/http/handlers/voice-handlers';

function makeJsonRequest(body: string): http.IncomingMessage {
  const req = new EventEmitter() as EventEmitter & {
    headers: Record<string, string>;
  };
  req.headers = {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(body)),
  };
  queueMicrotask(() => {
    if (body) req.emit('data', Buffer.from(body));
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

describe('handleSTTTranscribe JSON 校验（issue #2243）', () => {
  it('非法 JSON、空体、非对象与非法字段类型均返回 400', async () => {
    for (const body of [
      '{bad json',
      '',
      'null',
      '[]',
      JSON.stringify({ audioData: 123 }),
      JSON.stringify({ audioData: 'YQ==', keyterms: 42 }),
    ]) {
      const captured = makeResponse();
      await handleSTTTranscribe(makeJsonRequest(body), captured.res);
      expect(captured.status()).toBe(400);
      expect(captured.body()).toContain('error');
    }
  });
});
