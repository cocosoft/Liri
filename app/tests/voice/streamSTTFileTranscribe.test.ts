/**
 * StreamSTTProvider 文件转录握手时序回归（Issue #1364）
 *
 * WebSocket 握手完成前调用 send() 的音频块不得被丢弃；
 * finalize 的 CloseStream 也应在连接打开后补发。
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { StreamSTTProvider } from '@openliri/service/services/voice/services/streamSTTProvider';

interface TestWs {
  send(data: string | Uint8Array): void;
  close(): void;
}

interface TestWsServer {
  port: number;
  stop(force?: boolean): void;
}

interface TestWsServeOptions {
  port: number;
  fetch: (
    req: Request,
    server: { upgrade(req: Request): boolean }
  ) => Response | undefined;
  websocket: {
    open?: (ws: TestWs) => void;
    message?: (ws: TestWs, message: string | Uint8Array) => void;
  };
}

const bunGlobal = globalThis as unknown as {
  Bun: { serve(options: TestWsServeOptions): TestWsServer };
};

let server: TestWsServer | null = null;

afterEach(() => {
  server?.stop(true);
  server = null;
});

describe('StreamSTTProvider file transcribe buffering', () => {
  it('握手完成前发送的音频块全部送达，finalize 后返回最终文本', async () => {
    const received: Buffer[] = [];
    let closeStreamSeen = false;

    server = bunGlobal.Bun.serve({
      port: 0,
      fetch(req, srv) {
        if (srv.upgrade(req)) return;
        return new Response('upgrade required', { status: 400 });
      },
      websocket: {
        open(ws) {
          // 兜底：若客户端始终不发送 CloseStream，超时后关闭，避免测试挂满 120s
          const fallback = setTimeout(() => ws.close(), 1000);
          (
            ws as unknown as { __fallback?: ReturnType<typeof setTimeout> }
          ).__fallback = fallback;
        },
        message(ws, message) {
          if (typeof message === 'string') {
            let parsed: Record<string, unknown>;
            try {
              parsed = JSON.parse(message) as Record<string, unknown>;
            } catch {
              return;
            }
            if (parsed.type === 'KeepAlive') return;
            if (parsed.type === 'CloseStream') {
              closeStreamSeen = true;
              const fallback = (
                ws as unknown as { __fallback?: ReturnType<typeof setTimeout> }
              ).__fallback;
              if (fallback) clearTimeout(fallback);
              ws.send(
                JSON.stringify({ type: 'TranscriptText', data: 'stream-ok' })
              );
              ws.send(JSON.stringify({ type: 'TranscriptEndpoint' }));
              setTimeout(() => ws.close(), 20);
            }
            return;
          }
          if (message instanceof Uint8Array) {
            received.push(Buffer.from(message));
          }
        },
      },
    });

    const provider = new StreamSTTProvider({
      wsUrl: `ws://127.0.0.1:${server.port}`,
    });
    const audio = Buffer.alloc(32_000, 0x11);
    const result = await provider.transcribe(audio);

    expect(result.error).toBeUndefined();
    expect(result.text).toBe('stream-ok');
    expect(closeStreamSeen).toBe(true);
    expect(Buffer.concat(received).length).toBe(audio.length);
  });
});
