/**
 * media multipart Content-Length 超限清理请求流回归（issue #2484）。
 */
import { describe, expect, it } from 'bun:test';
import type http from 'http';
import { EventEmitter } from 'node:events';
import { MAX_HTTP_BODY_BYTES } from '../../src/infrastructure/http/handlers/handler-utils';
import { handleMediaSubtitleGenerate } from '../../src/infrastructure/http/handlers/media-handlers';

describe('media multipart Content-Length 超限（issue #2484）', () => {
  it('超限时立即 destroy 请求流并返回 400', async () => {
    const req = new EventEmitter() as EventEmitter & {
      headers: Record<string, string>;
      destroy: () => void;
    };
    let destroyed = false;
    req.headers = {
      'content-type': 'multipart/form-data; boundary=x',
      'content-length': String(MAX_HTTP_BODY_BYTES + 1),
    };
    req.destroy = () => {
      destroyed = true;
    };

    let status = 0;
    const res = {
      writeHead: (code: number) => {
        status = code;
        return res;
      },
      end: () => {
        return res;
      },
    } as unknown as http.ServerResponse;

    await handleMediaSubtitleGenerate(
      req as unknown as http.IncomingMessage,
      res
    );

    expect(status).toBe(400);
    expect(destroyed).toBe(true);
  });
});
