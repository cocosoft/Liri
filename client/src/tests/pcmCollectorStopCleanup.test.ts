/**
 * pcmCollector stop 清理隔离回归（Issue #1625）
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { startPcmCollector } from "../utils/pcmCollector";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("pcmCollector stop 清理隔离", () => {
  it("ScriptProcessor disconnect 抛错仍关闭 AudioContext 并停止 tracks", async () => {
    let closeCalls = 0;
    let sourceDisconnectCalls = 0;
    const trackStop = vi.fn();
    const stream = {
      getTracks: () => [{ stop: trackStop }],
    } as unknown as MediaStream;

    class FakeAudioContext {
      destination = {};
      createMediaStreamSource() {
        return {
          connect: vi.fn(),
          disconnect: () => {
            sourceDisconnectCalls++;
          },
        };
      }
      createScriptProcessor() {
        return {
          connect: vi.fn(),
          disconnect: () => {
            throw new Error("processor disconnect failed");
          },
        };
      }
      close(): Promise<void> {
        closeCalls++;
        return Promise.resolve();
      }
    }
    vi.stubGlobal("AudioContext", FakeAudioContext);

    const handle = await startPcmCollector(stream, {
      onPcm: vi.fn(),
      stopTracks: true,
    });
    expect(() => handle.stop()).not.toThrow();
    expect(closeCalls).toBeGreaterThanOrEqual(1);
    expect(sourceDisconnectCalls).toBeGreaterThanOrEqual(1);
    expect(trackStop).toHaveBeenCalled();
  });

  it("AudioWorkletNode port.close 抛错仍关闭 AudioContext 并停止 tracks", async () => {
    let closeCalls = 0;
    let nodeDisconnectCalls = 0;
    let sourceDisconnectCalls = 0;
    const trackStop = vi.fn();
    const stream = {
      getTracks: () => [{ stop: trackStop }],
    } as unknown as MediaStream;

    class FakeAudioContext {
      destination = {};
      audioWorklet = { addModule: async () => {} };
      createMediaStreamSource() {
        return {
          connect: vi.fn(),
          disconnect: () => {
            sourceDisconnectCalls++;
          },
        };
      }
      close(): Promise<void> {
        closeCalls++;
        return Promise.resolve();
      }
    }
    class FakeAudioWorkletNode {
      port = {
        onmessage: null,
        close: () => {
          throw new Error("port close failed");
        },
      };
      connect = vi.fn();
      disconnect = () => {
        nodeDisconnectCalls++;
      };
    }
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);

    const handle = await startPcmCollector(stream, {
      onPcm: vi.fn(),
      stopTracks: true,
    });
    expect(() => handle.stop()).not.toThrow();
    expect(closeCalls).toBeGreaterThanOrEqual(1);
    expect(nodeDisconnectCalls).toBeGreaterThanOrEqual(1);
    expect(sourceDisconnectCalls).toBeGreaterThanOrEqual(1);
    expect(trackStop).toHaveBeenCalled();
  });
});
