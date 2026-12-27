/**
 * StreamSTTProvider 探测连接释放回归（Issue #1539）
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { StreamSTTProvider } from '@openliri/service/services/voice/services/streamSTTProvider';

const originalWs = (globalThis as unknown as { WebSocket: typeof WebSocket })
  .WebSocket;

afterEach(() => {
  (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
    originalWs;
});

describe('StreamSTTProvider 探测连接释放', () => {
  it('探测超时后关闭临时 WebSocket 并返回不可用', async () => {
    let closeCalls = 0;
    class NeverOpenWebSocket {
      static OPEN = 1;
      readyState = 0;
      onopen: ((ev: Event) => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      constructor(_url: string, _options?: unknown) {}
      send(): void {}
      close(): void {
        closeCalls++;
        this.readyState = 3;
      }
    }
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
      NeverOpenWebSocket as unknown as typeof WebSocket;

    const provider = new StreamSTTProvider({ apiKey: 'test-key' });
    const probe = (
      provider as unknown as {
        probeConnection(timeoutMs?: number): Promise<boolean>;
      }
    ).probeConnection.bind(provider);

    const available = await probe(20);

    expect(available).toBe(false);
    expect(closeCalls).toBeGreaterThanOrEqual(1);
  });
});
