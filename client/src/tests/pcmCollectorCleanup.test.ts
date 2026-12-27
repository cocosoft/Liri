/**
 * pcmCollector 初始化失败 AudioContext 清理回归（Issue #1557）
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { startPcmCollector } from "../utils/pcmCollector";

const fakeStream = {
  getTracks: () => [{ stop: vi.fn() }],
} as unknown as MediaStream;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("pcmCollector 初始化失败清理", () => {
  it("createMediaStreamSource 抛错时关闭 AudioContext", async () => {
    let closed = 0;
    class FailingSourceContext {
      createMediaStreamSource(): MediaStreamAudioSourceNode {
        throw new Error("source failed");
      }
      close(): Promise<void> {
        closed++;
        return Promise.resolve();
      }
    }
    vi.stubGlobal("AudioContext", FailingSourceContext);

    await expect(
      startPcmCollector(fakeStream, { onPcm: vi.fn() }),
    ).rejects.toThrow("source failed");
    expect(closed).toBeGreaterThanOrEqual(1);
  });

  it("createScriptProcessor 抛错时关闭 AudioContext", async () => {
    let closed = 0;
    class FailingProcessorContext {
      createMediaStreamSource() {
        return { connect: vi.fn(), disconnect: vi.fn() };
      }
      createScriptProcessor(): ScriptProcessorNode {
        throw new Error("processor failed");
      }
      close(): Promise<void> {
        closed++;
        return Promise.resolve();
      }
    }
    vi.stubGlobal("AudioContext", FailingProcessorContext);

    await expect(
      startPcmCollector(fakeStream, { onPcm: vi.fn() }),
    ).rejects.toThrow("processor failed");
    expect(closed).toBeGreaterThanOrEqual(1);
  });
});
