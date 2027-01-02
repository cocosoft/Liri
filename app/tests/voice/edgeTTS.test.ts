/**
 * Edge TTS transport 握手与连接关闭回归（P0-04 / P1-05）
 */
import { describe, it, expect, afterEach, spyOn } from 'bun:test';
import * as edgeTransport from '@openliri/service/services/voice/services/edgeTTSTransport';
import { buildHandshakeRequest } from '@openliri/service/services/voice/services/edgeTTSTransport';
import {
  EdgeTTSProvider,
  EDGE_IDLE_POOL_MAX_CONNECTIONS,
  EDGE_IDLE_POOL_TTL_MS,
} from '@openliri/service/services/voice/services/edgeTTSProvider';
import type { WsConnection } from '@openliri/service/services/voice/services/edgeTTSTransport';

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

let restoreSpy: (() => void) | null = null;

afterEach(() => {
  restoreSpy?.();
  restoreSpy = null;
});

describe('edgeTTSTransport · buildHandshakeRequest', () => {
  it('生成带字段名的合法 User-Agent / Origin 请求头', () => {
    const request = buildHandshakeRequest({
      host: 'speech.example.com',
      path: '/tts?x=1',
      port: 443,
      userAgent: 'Mozilla/5.0 Test',
      origin: 'https://example.com',
      cookie: 'muid=ABC;',
    });
    const lines = request.split('\r\n');

    expect(lines[0]).toBe('GET /tts?x=1 HTTP/1.1');
    expect(lines).toContain('User-Agent: Mozilla/5.0 Test');
    expect(lines).toContain('Origin: https://example.com');
    expect(lines).toContain('Cookie: muid=ABC;');
    expect(lines.some((line) => line === 'Mozilla/5.0 Test')).toBe(false);
    expect(lines.some((line) => line === 'https://example.com')).toBe(false);
  });

  it('使用调用方传入的 Sec-WebSocket-Key，保证 accept 校验一致', () => {
    const request = buildHandshakeRequest(
      { host: 'speech.example.com', path: '/tts', port: 443 },
      'fixed-test-key'
    );
    expect(request).toContain('Sec-WebSocket-Key: fixed-test-key');
  });
});

describe('EdgeTTSProvider · synthesize onClose', () => {
  it('连接中途关闭时立即结束为失败，不等待自适应超时', async () => {
    const fakeConn = {
      socket: {
        writable: true,
        destroyed: false,
        write: () => true,
        destroy: () => {},
      },
      onText: () => {},
      onBinary: () => {},
      onClose: () => {},
      onError: () => {},
    } as unknown as WsConnection;

    const connectSpy = spyOn(edgeTransport, 'wsConnect').mockResolvedValue(
      fakeConn
    );
    restoreSpy = () => connectSpy.mockRestore();

    const provider = new EdgeTTSProvider();
    const pending = provider.speak({
      text: 'test',
      voice: 'zh-CN-XiaoxiaoNeural',
    });
    await delay(20);
    expect(connectSpy).toHaveBeenCalledTimes(1);

    // onConnectionReady 已挂载 onClose 处理器
    fakeConn.onClose();
    const settled = await Promise.race([
      pending.then(
        (result) =>
          result.success ? 'success' : `failed:${result.error ?? ''}`,
        (err: unknown) =>
          `rejected:${err instanceof Error ? err.message : String(err)}`
      ),
      delay(200).then(() => 'timeout'),
    ]);
    provider.stop();

    expect(settled.startsWith('failed:')).toBe(true);
    expect(settled).toContain('关闭');
  });

  it('speak 将 speed 映射为 SSML rate', async () => {
    const fakeConn = {
      socket: {
        writable: true,
        destroyed: false,
        write: () => true,
        destroy: () => {},
      },
      onText: () => {},
      onBinary: () => {},
      onClose: () => {},
      onError: () => {},
    } as unknown as WsConnection;
    const connectSpy = spyOn(edgeTransport, 'wsConnect').mockResolvedValue(
      fakeConn
    );
    const sent: string[] = [];
    const sendSpy = spyOn(edgeTransport, 'sendWsFrame').mockImplementation(
      (_conn, _op, payload) => {
        sent.push((payload as unknown as Buffer).toString('utf8'));
      }
    );
    restoreSpy = () => {
      connectSpy.mockRestore();
      sendSpy.mockRestore();
    };

    const provider = new EdgeTTSProvider();
    const pending = provider.speak({
      text: 'speed test',
      voice: 'zh-CN-XiaoxiaoNeural',
      speed: 1.5,
    });
    await delay(20);
    fakeConn.onClose();
    await pending;

    const ssml = sent.find((payload) => payload.includes('<speak'));
    expect(ssml).toBeDefined();
    expect(ssml).toContain("rate='+50%'");
    provider.stop();
  });

  it('createStream 映射 speed 并在 abort signal 时关闭连接', async () => {
    let destroyed = 0;
    const fakeConn = {
      socket: {
        writable: true,
        destroyed: false,
        write: () => true,
        destroy: () => {
          destroyed++;
        },
        end: () => {},
      },
      onText: () => {},
      onBinary: () => {},
      onClose: () => {},
      onError: () => {},
    } as unknown as WsConnection;
    const connectSpy = spyOn(edgeTransport, 'wsConnect').mockResolvedValue(
      fakeConn
    );
    const sent: string[] = [];
    const sendSpy = spyOn(edgeTransport, 'sendWsFrame').mockImplementation(
      (_conn, _op, payload) => {
        sent.push((payload as unknown as Buffer).toString('utf8'));
      }
    );
    restoreSpy = () => {
      connectSpy.mockRestore();
      sendSpy.mockRestore();
    };
    const provider = new EdgeTTSProvider();
    const controller = new AbortController();
    const stream = provider.createStream({
      text: 'stream speed',
      voice: 'zh-CN-XiaoxiaoNeural',
      speed: 1.5,
      signal: controller.signal,
    });
    await delay(20);
    const ssml = sent.find((payload) => payload.includes('<speak'));
    expect(ssml).toBeDefined();
    expect(ssml).toContain("rate='+50%'");

    controller.abort();
    expect(destroyed).toBeGreaterThanOrEqual(1);
    stream.cancel();
  });

  it('speak 未显式传 speed 时使用配置的 rate', async () => {
    const fakeConn = {
      socket: {
        writable: true,
        destroyed: false,
        write: () => true,
        destroy: () => {},
      },
      onText: () => {},
      onBinary: () => {},
      onClose: () => {},
      onError: () => {},
    } as unknown as WsConnection;
    const connectSpy = spyOn(edgeTransport, 'wsConnect').mockResolvedValue(
      fakeConn
    );
    const sent: string[] = [];
    const sendSpy = spyOn(edgeTransport, 'sendWsFrame').mockImplementation(
      (_conn, _op, payload) => {
        sent.push((payload as unknown as Buffer).toString('utf8'));
      }
    );
    restoreSpy = () => {
      connectSpy.mockRestore();
      sendSpy.mockRestore();
    };

    const provider = new EdgeTTSProvider({ rate: '+20%' });
    const pending = provider.speak({
      text: 'configured rate',
      voice: 'zh-CN-XiaoxiaoNeural',
    });
    await delay(20);
    fakeConn.onClose();
    await pending;

    const ssml = sent.find((payload) => payload.includes('<speak'));
    expect(ssml).toBeDefined();
    expect(ssml).toContain("rate='+20%'");
    provider.stop();
  });

  it('createStream 未显式传 speed 时使用配置的 rate', async () => {
    const fakeConn = {
      socket: {
        writable: true,
        destroyed: false,
        write: () => true,
        destroy: () => {},
        end: () => {},
      },
      onText: () => {},
      onBinary: () => {},
      onClose: () => {},
      onError: () => {},
    } as unknown as WsConnection;
    const connectSpy = spyOn(edgeTransport, 'wsConnect').mockResolvedValue(
      fakeConn
    );
    const sent: string[] = [];
    const sendSpy = spyOn(edgeTransport, 'sendWsFrame').mockImplementation(
      (_conn, _op, payload) => {
        sent.push((payload as unknown as Buffer).toString('utf8'));
      }
    );
    restoreSpy = () => {
      connectSpy.mockRestore();
      sendSpy.mockRestore();
    };

    const provider = new EdgeTTSProvider({ rate: '+20%' });
    const controller = new AbortController();
    const stream = provider.createStream({
      text: 'configured stream rate',
      voice: 'zh-CN-XiaoxiaoNeural',
      signal: controller.signal,
    });
    await delay(20);
    const ssml = sent.find((payload) => payload.includes('<speak'));
    expect(ssml).toBeDefined();
    expect(ssml).toContain("rate='+20%'");

    controller.abort();
    stream.cancel();
  });

  it('已 abort 的 signal 立即返回取消且不建立连接', async () => {
    const connectSpy = spyOn(edgeTransport, 'wsConnect').mockResolvedValue(
      {} as WsConnection
    );
    restoreSpy = () => connectSpy.mockRestore();
    const provider = new EdgeTTSProvider();
    const controller = new AbortController();
    controller.abort();

    const result = await provider.speak({
      text: 'cancel me',
      voice: 'zh-CN-XiaoxiaoNeural',
      signal: controller.signal,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('取消');
    expect(connectSpy).not.toHaveBeenCalled();
    provider.stop();
  });

  it('createStream 已 abort 的 signal 不建立连接并通知 onError', async () => {
    const connectSpy = spyOn(edgeTransport, 'wsConnect').mockResolvedValue(
      {} as WsConnection
    );
    restoreSpy = () => connectSpy.mockRestore();
    const provider = new EdgeTTSProvider();
    const controller = new AbortController();
    controller.abort();
    const errors: Error[] = [];

    const stream = provider.createStream({
      text: 'aborted stream',
      voice: 'zh-CN-XiaoxiaoNeural',
      signal: controller.signal,
    });
    stream.onError((error) => errors.push(error));

    await delay(20);

    expect(connectSpy).not.toHaveBeenCalled();
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain('取消');
    stream.cancel();
    provider.stop();
  });

  it('createStream 在 turn.end 前连接关闭时通知 onError 且不误报完成', async () => {
    const fakeConn = {
      socket: {
        writable: true,
        destroyed: false,
        write: () => true,
        destroy: () => {},
        end: () => {},
      },
      onText: () => {},
      onBinary: () => {},
      onClose: () => {},
      onError: () => {},
    } as unknown as WsConnection;
    const connectSpy = spyOn(edgeTransport, 'wsConnect').mockResolvedValue(
      fakeConn
    );
    const sendSpy = spyOn(edgeTransport, 'sendWsFrame').mockImplementation(
      () => {}
    );
    restoreSpy = () => {
      connectSpy.mockRestore();
      sendSpy.mockRestore();
    };
    const provider = new EdgeTTSProvider();
    const errors: Error[] = [];
    let completedChunks = 0;

    const stream = provider.createStream({
      text: 'close early',
      voice: 'zh-CN-XiaoxiaoNeural',
    });
    stream.onError((error) => errors.push(error));
    stream.onData((_chunk, isLast) => {
      if (isLast) completedChunks++;
    });

    await delay(20);
    fakeConn.onClose();
    await delay(10);

    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toMatch(/关闭/);
    expect(completedChunks).toBe(0);
    stream.cancel();
    provider.stop();
  });

  it('空闲连接池按容量上限淘汰旧连接，并按 TTL 丢弃过期连接', () => {
    const provider = new EdgeTTSProvider();
    const internal = provider as unknown as {
      idlePool: Map<
        string,
        {
          conn: WsConnection;
          ping: ReturnType<typeof setInterval> | null;
          idleSince: number;
        }
      >;
      returnIdleConnection: (
        voice: string,
        conn: WsConnection,
        ping: ReturnType<typeof setInterval> | null
      ) => void;
      takeIdleConnection: (voice: string) => {
        conn: WsConnection;
        ping: ReturnType<typeof setInterval> | null;
      } | null;
    };
    let destroyed = 0;
    const makeConn = (): WsConnection =>
      ({
        socket: {
          writable: true,
          destroyed: false,
          write: () => true,
          destroy: () => {
            destroyed++;
          },
          end: () => {},
        },
        onText: () => {},
        onBinary: () => {},
        onClose: () => {},
        onError: () => {},
      }) as unknown as WsConnection;

    for (let i = 0; i < EDGE_IDLE_POOL_MAX_CONNECTIONS + 1; i++) {
      internal.returnIdleConnection(`voice-${i}`, makeConn(), null);
    }
    expect(internal.idlePool.size).toBe(EDGE_IDLE_POOL_MAX_CONNECTIONS);
    expect(internal.idlePool.has('voice-0')).toBe(false);
    expect(destroyed).toBe(1);

    internal.idlePool.set('stale', {
      conn: makeConn(),
      ping: null,
      idleSince: Date.now() - EDGE_IDLE_POOL_TTL_MS - 1,
    });
    expect(internal.takeIdleConnection('stale')).toBeNull();
    expect(internal.idlePool.has('stale')).toBe(false);
    expect(destroyed).toBeGreaterThanOrEqual(2);

    provider.stop();
  });
});

describe('EdgeTTSProvider · 握手失败冷却', () => {
  it('握手 403 后冷却窗口内后续调用快速失败，不重复建立连接', async () => {
    const connectSpy = spyOn(edgeTransport, 'wsConnect').mockRejectedValue(
      new Error('WebSocket 握手失败: 服务器返回 403')
    );
    restoreSpy = () => connectSpy.mockRestore();
    const provider = new EdgeTTSProvider();

    const first = await provider.speak({
      text: 'first',
      voice: 'zh-CN-XiaoxiaoNeural',
    });
    const second = await provider.speak({
      text: 'second',
      voice: 'zh-CN-XiaoxiaoNeural',
    });

    expect(first.success).toBe(false);
    expect(second.success).toBe(false);
    expect(second.error).toContain('暂不可用');
    expect(connectSpy).toHaveBeenCalledTimes(1);
    provider.stop();
  });
});
