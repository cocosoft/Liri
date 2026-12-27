/**
 * CloudSTTProvider 自定义 baseUrl 回归（Issue #1365）
 *
 * 探测与真实转录必须使用一致的 URL 解析口径：
 * 支持完整 URL、端口、路径前缀以及已含 /v1 的 baseUrl。
 */
import { describe, it, expect, afterEach } from 'bun:test';
import http from 'http';
import type { AddressInfo } from 'net';
import { CloudSTTProvider } from '@openliri/service/services/voice/services/cloudSTTProvider';

interface TestHttpServer {
  port: number;
  close: () => Promise<void>;
}

let activeServer: TestHttpServer | null = null;

afterEach(async () => {
  if (activeServer) {
    const server = activeServer;
    activeServer = null;
    await server.close();
  }
});

async function startHttpServer(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse
  ) => void | Promise<void>
): Promise<TestHttpServer> {
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const handle: TestHttpServer = {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
  activeServer = handle;
  return handle;
}

function respondJson(
  res: http.ServerResponse,
  status: number,
  body: unknown
): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

describe('CloudSTTProvider baseUrl handling', () => {
  it('完整 baseUrl（带路径前缀）可完成转录并上报正确请求路径', async () => {
    const paths: string[] = [];
    const server = await startHttpServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      paths.push(url.pathname);
      if (url.pathname.endsWith('/models')) {
        respondJson(res, 200, { data: [] });
        return;
      }
      if (
        req.method === 'POST' &&
        url.pathname.endsWith('/v1/audio/transcriptions')
      ) {
        req.resume();
        req.on('end', () => respondJson(res, 200, { text: 'cloud-ok' }));
        return;
      }
      respondJson(res, 404, { error: 'not found' });
    });

    const baseUrl = `http://127.0.0.1:${server.port}/proxy`;
    const provider = new CloudSTTProvider({ apiKey: 'sk-test', baseUrl });

    const result = await provider.transcribe(Buffer.alloc(3200, 0x01));

    expect(result.error).toBeUndefined();
    expect(result.provider).toBe('cloud');
    expect(result.text).toBe('cloud-ok');
    expect(paths).toContain('/proxy/v1/audio/transcriptions');
  });

  it('baseUrl 已含 /v1 时不会重复拼接 /v1/v1，且探测与转写路径一致', async () => {
    const paths: string[] = [];
    let resolveModelsSeen: (() => void) | null = null;
    const modelsSeen = new Promise<void>((resolve) => {
      resolveModelsSeen = resolve;
    });

    const server = await startHttpServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      paths.push(url.pathname);
      if (url.pathname === '/v1/models') {
        resolveModelsSeen?.();
        respondJson(res, 200, { data: [] });
        return;
      }
      if (
        req.method === 'POST' &&
        url.pathname === '/v1/audio/transcriptions'
      ) {
        req.resume();
        req.on('end', () => respondJson(res, 200, { text: 'cloud-v1-ok' }));
        return;
      }
      respondJson(res, 404, { error: 'not found' });
    });

    const baseUrl = `http://127.0.0.1:${server.port}/v1`;
    const provider = new CloudSTTProvider({ apiKey: 'sk-test', baseUrl });

    // isAvailable() 首次调用会异步探测 /v1/models
    expect(provider.isAvailable()).toBe(true);
    await modelsSeen;

    const result = await provider.transcribe(Buffer.alloc(3200, 0x01));

    expect(result.error).toBeUndefined();
    expect(result.text).toBe('cloud-v1-ok');
    expect(paths).toContain('/v1/models');
    expect(paths).toContain('/v1/audio/transcriptions');
    expect(paths).not.toContain('/v1/v1/audio/transcriptions');
  });
});
