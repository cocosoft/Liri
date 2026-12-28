/**
 * 流式 STT 客户端超时与异常关闭回归（P1-10）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSTTStream,
  STT_STREAM_CONNECT_TIMEOUT_MS,
} from "../services/sttStream";
import { getSupportedMimeType } from "../utils/audioMime";
import { STORAGE_KEYS } from "../constants/storage";

class MockWebSocket {
  static OPEN = 1;
  static instances: MockWebSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: unknown[] = [];
  protocols?: string[];
  constructor(_url: string, protocols?: string[]) {
    this.protocols = protocols;
    MockWebSocket.instances.push(this);
  }
  send(data: unknown): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 3;
  }
}

beforeEach(() => {
  MockWebSocket.instances = [];
  vi.stubGlobal("WebSocket", MockWebSocket);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.removeItem(STORAGE_KEYS.authToken);
});

describe("sttStream client robustness", () => {
  it("连接超时会 reject 而不是永久挂起", async () => {
    vi.useFakeTimers();
    const promise = createSTTStream();
    const expectation = expect(promise).rejects.toThrow(/超时/);
    await vi.advanceTimersByTimeAsync(STT_STREAM_CONNECT_TIMEOUT_MS + 1);
    await expectation;
    expect(MockWebSocket.instances[0]?.readyState).toBe(3);
  });

  it("连接后服务端异常关闭会触发 onError；收到 final 后关闭不报错", async () => {
    const promise = createSTTStream();
    const ws = MockWebSocket.instances[0]!;
    ws.readyState = 1;
    ws.onopen?.();
    const client = await promise;

    const errors: string[] = [];
    client.onError((err) => errors.push(err.message));
    ws.readyState = 3;
    ws.onclose?.();
    expect(errors).toHaveLength(1);

    const promise2 = createSTTStream();
    const ws2 = MockWebSocket.instances[1]!;
    ws2.readyState = 1;
    ws2.onopen?.();
    const client2 = await promise2;
    const errors2: string[] = [];
    const finals: string[] = [];
    client2.onFinal((text) => finals.push(text));
    client2.onError((err) => errors2.push(err.message));
    ws2.onmessage?.({
      data: JSON.stringify({ type: "final", text: "done", segments: [] }),
    } as MessageEvent);
    ws2.readyState = 3;
    ws2.onclose?.();
    expect(finals).toEqual(["done"]);
    expect(errors2).toHaveLength(0);
  });

  it("存在登录 token 时通过 liri-session 子协议携带；无 token 不携带", async () => {
    const promiseNoToken = createSTTStream();
    const wsNoToken = MockWebSocket.instances[0]!;
    expect(wsNoToken.protocols).toBeUndefined();
    wsNoToken.readyState = 1;
    wsNoToken.onopen?.();
    await promiseNoToken;

    localStorage.setItem(STORAGE_KEYS.authToken, "token-abc");
    const promiseWithToken = createSTTStream();
    const wsWithToken = MockWebSocket.instances[1]!;
    expect(wsWithToken.protocols).toContain("liri-session-token-abc");
    wsWithToken.readyState = 1;
    wsWithToken.onopen?.();
    await promiseWithToken;
  });

  it("无任何支持格式时 getSupportedMimeType 返回 undefined", () => {
    vi.stubGlobal("MediaRecorder", {
      isTypeSupported: vi.fn(() => false),
    });
    expect(getSupportedMimeType()).toBeUndefined();
  });
});
