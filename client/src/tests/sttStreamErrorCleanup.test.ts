/**
 * sttStream 连接前 onerror 清理回归（Issue #1560）
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSTTStream } from "../services/sttStream";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("sttStream 连接前错误清理", () => {
  it("onerror 未连接时 reject 并关闭/清理 WebSocket", async () => {
    let closeCalls = 0;
    const instances: FakeWebSocket[] = [];
    class FakeWebSocket {
      static OPEN = 1;
      readyState = 0;
      onopen: ((ev: unknown) => void) | null = null;
      onmessage: ((ev: unknown) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;
      constructor(_url: string, _protocols?: string[]) {
        instances.push(this);
      }
      send(): void {}
      close(): void {
        closeCalls++;
        this.readyState = 3;
      }
    }
    vi.stubGlobal("WebSocket", FakeWebSocket);

    const promise = createSTTStream();
    const ws = instances[0]!;
    ws.onerror?.(new Event("error"));

    await expect(promise).rejects.toThrow();
    expect(closeCalls).toBeGreaterThanOrEqual(1);
    expect(ws.onmessage).toBeNull();
    expect(ws.onclose).toBeNull();
  });
});
