/**
 * handler-utils 请求体限额与错误处理回归（issue #2556 / #2557）。
 */
import { describe, expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import type http from 'node:http';
import {
  MAX_HTTP_BODY_BYTES,
  readBody,
  readRawBody,
  readRequestBody,
  sendError,
} from '../../src/infrastructure/http/handlers/handler-utils';

function makeReq(headers: Record<string, string> = {}) {
  const req = new EventEmitter() as EventEmitter & {
    headers: Record<string, string>;
    destroy: () => void;
  };
  let destroyed = false;
  req.headers = headers;
  req.destroy = () => {
    destroyed = true;
  };
  return { req, destroyed: () => destroyed };
}

function statusOf(err: unknown): unknown {
  return (err as { status?: unknown })?.status;
}

describe('handler-utils 请求体限额（issue #2556 / #2557）', () => {
  it('Content-Length 超限立即 destroy 并返回 413 错误', async () => {
    const { req, destroyed } = makeReq({ 'content-length': '11' });
    let caught: unknown;
    try {
      await readRequestBody(req as never, 10);
    } catch (err) {
      caught = err;
    }
    expect(statusOf(caught)).toBe(413);
    expect(destroyed()).toBe(true);

    const rawReq = makeReq({ 'content-length': '11' });
    let rawCaught: unknown;
    try {
      await readRawBody(rawReq.req as never, 10);
    } catch (err) {
      rawCaught = err;
    }
    expect(statusOf(rawCaught)).toBe(413);
    expect(rawReq.destroyed()).toBe(true);
  });

  it('分块超限返回 413 并 destroy', async () => {
    const { req, destroyed } = makeReq();
    const promise = readRequestBody(req as never, 4);
    req.emit('data', Buffer.alloc(5));
    let caught: unknown;
    try {
      await promise;
    } catch (err) {
      caught = err;
    }
    expect(statusOf(caught)).toBe(413);
    expect(destroyed()).toBe(true);
  });

  it('readBody 复用限额与错误处理，req error 不再悬挂', async () => {
    const { req, destroyed } = makeReq({
      'content-length': String(MAX_HTTP_BODY_BYTES + 1),
    });
    const promise = readBody(req as never);
    req.emit('data', Buffer.alloc(1));
    req.emit('end');
    let caught: unknown;
    try {
      await promise;
    } catch (err) {
      caught = err;
    }
    expect(statusOf(caught)).toBe(413);
    expect(destroyed()).toBe(true);

    const errReq = makeReq();
    const errPromise = readBody(errReq.req as never);
    errReq.req.emit('error', new Error('socket reset'));
    await expect(errPromise).rejects.toThrow('socket reset');
  });

  it('sendError 将 413 错误自动映射为 payload_too_large', async () => {
    let status = 0;
    let body = '';
    const res = {
      writeHead: (code: number) => {
        status = code;
        return res;
      },
      end: (chunk?: string) => {
        body = chunk ?? '';
        return res;
      },
    } as unknown as http.ServerResponse;

    let tooLarge: unknown;
    try {
      await readRequestBody(
        makeReq({ 'content-length': '11' }).req as never,
        10
      );
    } catch (err) {
      tooLarge = err;
    }
    sendError(res, tooLarge);
    expect(status).toBe(413);
    expect(JSON.parse(body).error.code).toBe('payload_too_large');
  });
});
