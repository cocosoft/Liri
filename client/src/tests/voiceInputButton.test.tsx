/**
 * VoiceInputButton 录音生命周期回归（P0-09 / P1-10）
 *
 * 锁定：快速点按不残留麦克风、流式 final 后松手不重复文件转写/重复提交。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, waitFor } from "@testing-library/react";
import VoiceInputButton from "../components/VoiceInputButton";
import { useVoiceStore } from "../stores/voiceStore";
import { voiceService } from "../services/voiceService";

function makeStream() {
  const stop = vi.fn();
  const stream = {
    getTracks: () => [{ stop }],
  } as unknown as MediaStream;
  return { stream, stop };
}

const originalMediaDevices = Object.getOwnPropertyDescriptor(
  navigator,
  "mediaDevices",
);

class FakeAudioContext {
  destination = {};
  audioWorklet = { addModule: vi.fn().mockResolvedValue(undefined) };
  createMediaStreamSource() {
    return { connect: vi.fn(), disconnect: vi.fn() };
  }
  createAnalyser() {
    return {
      fftSize: 256,
      frequencyBinCount: 128,
      connect: vi.fn(),
      getByteFrequencyData: vi.fn(),
    };
  }
  createScriptProcessor() {
    return { connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null };
  }
  close = vi.fn().mockResolvedValue(undefined);
}

class FakeAudioWorkletNode {
  port = {
    onmessage: null as ((e: MessageEvent) => void) | null,
    close: vi.fn(),
  };
  connect = vi.fn();
  disconnect = vi.fn();
}

let recorderInstances: Array<{
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
}> = [];

class FakeMediaRecorder {
  static isTypeSupported = vi.fn(() => true);
  state: "inactive" | "recording" = "inactive";
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  start = vi.fn(() => {
    this.state = "recording";
  });
  stop = vi.fn(() => {
    this.state = "inactive";
    this.ondataavailable?.({
      data: new Blob(["audio"], { type: "audio/webm" }),
    });
    this.onstop?.();
  });
  constructor(_stream: MediaStream, _options?: MediaRecorderOptions) {
    recorderInstances.push(this);
  }
}

function setMediaDevices(value: unknown) {
  Object.defineProperty(navigator, "mediaDevices", {
    value,
    configurable: true,
  });
}

function resetStore(useStreamingSTT: boolean) {
  useVoiceStore.setState({
    settings: {
      config: {
        useStreamingSTT,
        sttLanguage: "zh",
        sttProviderId: "local",
      },
      wakeWords: [],
      hotkeys: {},
    } as never,
    isRecording: false,
    isProcessing: false,
    audioLevel: 0,
    error: null,
    subtitleStatus: "idle",
  });
}

beforeEach(() => {
  recorderInstances = [];
  resetStore(false);
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);
  vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn(() => 1),
  );
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  Object.defineProperty(URL, "createObjectURL", {
    value: vi.fn(() => "blob:test-worklet"),
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (originalMediaDevices) {
    Object.defineProperty(navigator, "mediaDevices", originalMediaDevices);
  } else {
    setMediaDevices(undefined);
  }
  resetStore(false);
});

describe("VoiceInputButton · 快速点按", () => {
  it("健康检测期间松手后不再取流/创建 Recorder，麦克风不残留", async () => {
    const getUserMedia = vi
      .fn()
      .mockImplementation(async () => makeStream().stream);
    setMediaDevices({ getUserMedia });
    // 旧实现会在录音后调用 store.startRecording() 连接 /voice；测试里不得真连网
    vi.stubGlobal(
      "WebSocket",
      class {
        static OPEN = 1;
        readyState = 3;
        onopen: (() => void) | null = null;
        onmessage: ((e: MessageEvent) => void) | null = null;
        onclose: (() => void) | null = null;
        onerror: (() => void) | null = null;
        constructor() {
          queueMicrotask(() => {
            this.onerror?.();
            this.onclose?.();
          });
        }
        send() {}
        close() {}
      },
    );

    const { container, unmount } = render(
      <VoiceInputButton isDark={false} onTranscribed={vi.fn()} />,
    );
    const button = container.querySelector("button")!;

    fireEvent.mouseDown(button);
    await new Promise((resolve) => setTimeout(resolve, 60));
    fireEvent.mouseUp(button);
    await new Promise((resolve) => setTimeout(resolve, 600));

    // 第一次 getUserMedia 是 checkMicHealth（内部会停轨），不应有第二次录音取流
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(recorderInstances).toHaveLength(0);
    unmount();
  });
});

describe("VoiceInputButton · 健康检测资源释放", () => {
  it("AudioContext 构造失败时仍停止麦克风音轨", async () => {
    const { stream, stop } = makeStream();
    const getUserMedia = vi.fn().mockResolvedValue(stream);
    setMediaDevices({ getUserMedia });
    class ThrowingAudioContext {
      constructor() {
        throw new Error("audio context unavailable");
      }
    }
    vi.stubGlobal("AudioContext", ThrowingAudioContext);

    const { container, unmount } = render(
      <VoiceInputButton isDark={false} onTranscribed={vi.fn()} />,
    );
    const button = container.querySelector("button")!;

    fireEvent.mouseDown(button);
    await waitFor(() => expect(getUserMedia).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(stop).toHaveBeenCalled();
    unmount();
  });
});

describe("VoiceInputButton · 连续 final 字幕累积", () => {
  it("连续两段 final 结果保留前文，不覆盖已有 finalText", async () => {
    resetStore(false);
    const getUserMedia = vi
      .fn()
      .mockImplementation(async () => makeStream().stream);
    setMediaDevices({ getUserMedia });

    const instances: FakeSpeechRecognition[] = [];
    class FakeSpeechRecognition {
      continuous = false;
      interimResults = false;
      lang = "";
      onresult: ((event: unknown) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      constructor() {
        instances.push(this);
      }
      start(): void {}
      stop(): void {}
      abort(): void {}
    }
    vi.stubGlobal("SpeechRecognition", FakeSpeechRecognition);

    const { container, unmount } = render(
      <VoiceInputButton isDark={false} onTranscribed={vi.fn()} />,
    );
    const button = container.querySelector("button")!;

    fireEvent.mouseDown(button);
    await waitFor(
      () => {
        expect(recorderInstances).toHaveLength(1);
        expect(useVoiceStore.getState().isRecording).toBe(true);
      },
      { timeout: 1500 },
    );
    await waitFor(() => expect(instances).toHaveLength(1));
    const recognition = instances[0]!;

    const firstResult = Object.assign([{ transcript: "hello " }], {
      isFinal: true,
    });
    recognition.onresult?.({
      resultIndex: 0,
      results: [firstResult],
    });
    expect(useVoiceStore.getState().finalText).toBe("hello ");

    const secondResult = Object.assign([{ transcript: "world" }], {
      isFinal: true,
    });
    recognition.onresult?.({
      resultIndex: 1,
      results: [firstResult, secondResult],
    });
    expect(useVoiceStore.getState().finalText).toBe("hello world");
    unmount();
  });
});

describe("VoiceInputButton · 分析启动失败清理", () => {
  it("startAudioAnalysis 失败时停止已启动的 MediaRecorder", async () => {
    const getUserMedia = vi
      .fn()
      .mockImplementation(async () => makeStream().stream);
    setMediaDevices({ getUserMedia });

    let audioContextCount = 0;
    class SecondAudioContextFails extends FakeAudioContext {
      constructor() {
        super();
        audioContextCount++;
        if (audioContextCount >= 2) {
          throw new Error("analysis audio context failed");
        }
      }
    }
    vi.stubGlobal("AudioContext", SecondAudioContextFails);

    const { container, unmount } = render(<VoiceInputButton isDark={false} />);
    const button = container.querySelector("button")!;

    fireEvent.mouseDown(button);
    await waitFor(() => expect(recorderInstances).toHaveLength(1), {
      timeout: 1500,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    const recorder = recorderInstances[0] as unknown as {
      state: string;
      stop: ReturnType<typeof vi.fn>;
    };
    expect(recorder.state).toBe("inactive");
    expect(recorder.stop).toHaveBeenCalled();
    expect(useVoiceStore.getState().isRecording).toBe(false);
    unmount();
  });
});

describe("VoiceInputButton · 可访问性", () => {
  it("提供 aria 属性，并支持空格键按下/松开触发录音", async () => {
    const getUserMedia = vi
      .fn()
      .mockImplementation(async () => makeStream().stream);
    setMediaDevices({ getUserMedia });
    vi.stubGlobal(
      "WebSocket",
      class {
        static OPEN = 1;
        readyState = 3;
        onopen: (() => void) | null = null;
        onmessage: ((e: MessageEvent) => void) | null = null;
        onclose: (() => void) | null = null;
        onerror: (() => void) | null = null;
        constructor() {
          queueMicrotask(() => {
            this.onerror?.();
            this.onclose?.();
          });
        }
        send() {}
        close() {}
      },
    );

    const { container, unmount } = render(
      <VoiceInputButton isDark={false} onTranscribed={vi.fn()} />,
    );
    const button = container.querySelector("button")!;

    expect(button.type).toBe("button");
    expect(button.getAttribute("aria-label")).toBeTruthy();
    expect(button.getAttribute("aria-pressed")).toBe("false");

    fireEvent.keyDown(button, { key: " " });
    await waitFor(() => expect(getUserMedia).toHaveBeenCalled());
    fireEvent.keyUp(button, { key: " " });
    await new Promise((resolve) => setTimeout(resolve, 60));
    unmount();
  });
});

describe("VoiceInputButton · 语音识别致命错误处理", () => {
  it("not-allowed 错误后 onend 不再自动重启识别", async () => {
    resetStore(false);
    const getUserMedia = vi
      .fn()
      .mockImplementation(async () => makeStream().stream);
    setMediaDevices({ getUserMedia });

    let startCalls = 0;
    const instances: FakeSpeechRecognition[] = [];
    class FakeSpeechRecognition {
      continuous = false;
      interimResults = false;
      lang = "";
      onresult: ((event: unknown) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      constructor() {
        instances.push(this);
      }
      start(): void {
        startCalls++;
      }
      stop(): void {}
      abort(): void {}
    }
    vi.stubGlobal("SpeechRecognition", FakeSpeechRecognition);

    const { container, unmount } = render(
      <VoiceInputButton isDark={false} onTranscribed={vi.fn()} />,
    );
    const button = container.querySelector("button")!;

    fireEvent.mouseDown(button);
    await waitFor(
      () => {
        expect(recorderInstances).toHaveLength(1);
        expect(useVoiceStore.getState().isRecording).toBe(true);
      },
      { timeout: 1500 },
    );
    await waitFor(() => expect(startCalls).toBe(1));
    const recognition = instances[0]!;
    recognition.onerror?.({ error: "not-allowed" });
    recognition.onend?.();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(startCalls).toBe(1);
    expect(useVoiceStore.getState().subtitleStatus).toBe("idle");
    unmount();
  });
});

describe("VoiceInputButton · 语音识别卸载清理", () => {
  it("组件卸载后 SpeechRecognition 的 onend 不再自动重启", async () => {
    resetStore(false);
    const getUserMedia = vi
      .fn()
      .mockImplementation(async () => makeStream().stream);
    setMediaDevices({ getUserMedia });

    let startCalls = 0;
    let stopCalls = 0;
    class FakeSpeechRecognition {
      continuous = false;
      interimResults = false;
      lang = "";
      onresult: ((event: unknown) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      start(): void {
        startCalls++;
      }
      stop(): void {
        stopCalls++;
        this.onend?.();
      }
      abort(): void {}
    }
    vi.stubGlobal("SpeechRecognition", FakeSpeechRecognition);

    const { container, unmount } = render(
      <VoiceInputButton isDark={false} onTranscribed={vi.fn()} />,
    );
    const button = container.querySelector("button")!;

    fireEvent.mouseDown(button);
    await waitFor(
      () => {
        expect(recorderInstances).toHaveLength(1);
        expect(useVoiceStore.getState().isRecording).toBe(true);
      },
      { timeout: 1500 },
    );
    await waitFor(() => expect(startCalls).toBe(1));

    unmount();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(stopCalls).toBeGreaterThanOrEqual(1);
    expect(startCalls).toBe(1);
  });
});

describe("VoiceInputButton · 流式启动失败清理", () => {
  it("pcm collector 启动失败时关闭已建立的 sttStream", async () => {
    resetStore(true);
    const getUserMedia = vi
      .fn()
      .mockImplementation(async () => makeStream().stream);
    setMediaDevices({ getUserMedia });

    let closeCalls = 0;
    class FakeStreamWebSocket {
      static OPEN = 1;
      readyState = 0;
      onopen: (() => void) | null = null;
      onmessage: ((e: MessageEvent) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(_url: string, _protocols?: string[]) {
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.();
        });
      }
      send(): void {}
      close(): void {
        this.readyState = 3;
        closeCalls++;
        this.onclose?.();
      }
    }
    vi.stubGlobal("WebSocket", FakeStreamWebSocket);

    let audioContextCount = 0;
    class CollectorFailAudioContext extends FakeAudioContext {
      constructor(...args: unknown[]) {
        super();
        void args;
        audioContextCount++;
      }
      createMediaStreamSource() {
        if (audioContextCount >= 3) {
          throw new Error("collector init failed");
        }
        return super.createMediaStreamSource();
      }
    }
    vi.stubGlobal("AudioContext", CollectorFailAudioContext);

    const { container, unmount } = render(
      <VoiceInputButton isDark={false} onTranscribed={vi.fn()} />,
    );
    const button = container.querySelector("button")!;

    fireEvent.mouseDown(button);
    await waitFor(
      () => {
        expect(recorderInstances).toHaveLength(1);
        expect(useVoiceStore.getState().isRecording).toBe(true);
      },
      { timeout: 1500 },
    );
    await waitFor(
      () => {
        expect(closeCalls).toBeGreaterThanOrEqual(1);
      },
      { timeout: 1500 },
    );
    unmount();
  });
});

describe("VoiceInputButton · 流式终态", () => {
  it("onFinal 先于松手到达时，不重复文件转写/重复提交", async () => {
    resetStore(true);
    const getUserMedia = vi
      .fn()
      .mockImplementation(async () => makeStream().stream);
    setMediaDevices({ getUserMedia });
    const transcribeSpy = vi
      .spyOn(voiceService, "transcribe")
      .mockResolvedValue({
        text: "文件重复转写",
        confidence: 1,
        isFinal: true,
      });

    class StreamingWebSocket {
      static OPEN = 1;
      readyState = 0;
      onopen: (() => void) | null = null;
      onmessage: ((e: MessageEvent) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(_url: string, _protocols?: string[]) {
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.();
        });
      }
      send(data: unknown) {
        if (typeof data !== "string") return;
        try {
          const parsed = JSON.parse(data) as { type?: string };
          if (parsed.type === "config") {
            setTimeout(() => {
              this.onmessage?.({
                data: JSON.stringify({
                  type: "final",
                  text: "流式识别结果",
                  segments: [],
                }),
              } as MessageEvent);
            }, 30);
          }
        } catch {
          // ignore non-json
        }
      }
      close() {
        this.readyState = 3;
        this.onclose?.();
      }
    }
    vi.stubGlobal("WebSocket", StreamingWebSocket);

    const onTranscribed = vi.fn();
    const onShouldSubmit = vi.fn();
    const { container, unmount } = render(
      <VoiceInputButton
        isDark={false}
        onTranscribed={onTranscribed}
        autoSubmit
        onShouldSubmit={onShouldSubmit}
      />,
    );
    const button = container.querySelector("button")!;

    fireEvent.mouseDown(button);
    await waitFor(
      () => {
        expect(onTranscribed).toHaveBeenCalledWith("流式识别结果");
      },
      { timeout: 1500 },
    );

    fireEvent.mouseUp(button);
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(onTranscribed).toHaveBeenCalledTimes(1);
    expect(onShouldSubmit).toHaveBeenCalledTimes(1);
    expect(transcribeSpy).not.toHaveBeenCalled();
    expect(useVoiceStore.getState().subtitleStatus).toBe("done");
    unmount();
  });

  it("后端自动 final 且用户未松手时回收 MediaRecorder 与音轨", async () => {
    resetStore(true);
    const { stream, stop: trackStop } = makeStream();
    const getUserMedia = vi.fn().mockImplementation(async () => stream);
    setMediaDevices({ getUserMedia });

    class StreamingFinalWebSocket {
      static OPEN = 1;
      readyState = 0;
      onopen: (() => void) | null = null;
      onmessage: ((e: MessageEvent) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(_url: string, _protocols?: string[]) {
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.();
        });
      }
      send(data: unknown) {
        if (typeof data !== "string") return;
        try {
          const parsed = JSON.parse(data) as { type?: string };
          if (parsed.type === "config") {
            setTimeout(() => {
              this.onmessage?.({
                data: JSON.stringify({
                  type: "final",
                  text: "自动终态",
                  segments: [],
                }),
              } as MessageEvent);
            }, 20);
          }
        } catch {
          // ignore
        }
      }
      close() {
        this.readyState = 3;
        this.onclose?.();
      }
    }
    vi.stubGlobal("WebSocket", StreamingFinalWebSocket);

    const onTranscribed = vi.fn();
    const { container, unmount } = render(
      <VoiceInputButton isDark={false} onTranscribed={onTranscribed} />,
    );
    const button = container.querySelector("button")!;

    fireEvent.mouseDown(button);
    await waitFor(
      () => expect(onTranscribed).toHaveBeenCalledWith("自动终态"),
      {
        timeout: 1500,
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    const recorder = recorderInstances[0] as unknown as {
      state: string;
      stop: ReturnType<typeof vi.fn>;
    };
    expect(recorder.state).toBe("inactive");
    expect(recorder.stop).toHaveBeenCalled();
    expect(trackStop).toHaveBeenCalled();
    expect(useVoiceStore.getState().isRecording).toBe(false);
    unmount();
  });

  it("松手后流式 STT 失败 ⇒ 回退已录音频文件转写并只提交一次", async () => {
    resetStore(true);
    const getUserMedia = vi
      .fn()
      .mockImplementation(async () => makeStream().stream);
    setMediaDevices({ getUserMedia });
    const transcribeSpy = vi
      .spyOn(voiceService, "transcribe")
      .mockResolvedValue({
        text: "兜底识别结果",
        confidence: 1,
        isFinal: true,
      });

    class ErrorAfterFinalizeWebSocket {
      static OPEN = 1;
      readyState = 0;
      onopen: (() => void) | null = null;
      onmessage: ((e: MessageEvent) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(_url: string, _protocols?: string[]) {
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.();
        });
      }
      send(data: unknown) {
        if (typeof data !== "string") return;
        try {
          const parsed = JSON.parse(data) as { type?: string };
          if (parsed.type === "finalize") {
            setTimeout(() => {
              this.onmessage?.({
                data: JSON.stringify({ type: "error", message: "boom" }),
              } as MessageEvent);
            }, 10);
          }
        } catch {
          // ignore non-json
        }
      }
      close() {
        this.readyState = 3;
        this.onclose?.();
      }
    }
    vi.stubGlobal("WebSocket", ErrorAfterFinalizeWebSocket);

    const onTranscribed = vi.fn();
    const onShouldSubmit = vi.fn();
    const { container, unmount } = render(
      <VoiceInputButton
        isDark={false}
        onTranscribed={onTranscribed}
        autoSubmit
        onShouldSubmit={onShouldSubmit}
      />,
    );
    const button = container.querySelector("button")!;

    fireEvent.mouseDown(button);
    await waitFor(
      () => {
        expect(recorderInstances).toHaveLength(1);
        expect(useVoiceStore.getState().isRecording).toBe(true);
      },
      { timeout: 1500 },
    );
    // 等待流式连接 onopen 与 pcm collector 启动完成（streamingActiveRef=true）
    await new Promise((resolve) => setTimeout(resolve, 100));
    fireEvent.mouseUp(button);

    await waitFor(
      () => {
        expect(onTranscribed).toHaveBeenCalledWith("兜底识别结果");
      },
      { timeout: 1500 },
    );

    expect(transcribeSpy).toHaveBeenCalledTimes(1);
    expect(onTranscribed).toHaveBeenCalledTimes(1);
    expect(onShouldSubmit).toHaveBeenCalledTimes(1);
    unmount();
  });

  it("开始新录音时清空上一轮 finalText/interimText", async () => {
    resetStore(true);
    const getUserMedia = vi
      .fn()
      .mockImplementation(async () => makeStream().stream);
    setMediaDevices({ getUserMedia });

    let wsCount = 0;
    class RecordingWebSocket {
      static OPEN = 1;
      readyState = 0;
      onopen: (() => void) | null = null;
      onmessage: ((e: MessageEvent) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private connectionIndex: number;
      constructor(_url: string, _protocols?: string[]) {
        this.connectionIndex = ++wsCount;
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.();
        });
      }
      send(data: unknown) {
        if (typeof data !== "string") return;
        try {
          const parsed = JSON.parse(data) as { type?: string };
          if (parsed.type === "config" && this.connectionIndex === 1) {
            setTimeout(() => {
              this.onmessage?.({
                data: JSON.stringify({
                  type: "final",
                  text: "上一轮结果",
                  segments: [],
                }),
              } as MessageEvent);
            }, 20);
          }
        } catch {
          // ignore non-json
        }
      }
      close() {
        this.readyState = 3;
        this.onclose?.();
      }
    }
    vi.stubGlobal("WebSocket", RecordingWebSocket);

    const onTranscribed = vi.fn();
    const { container, unmount } = render(
      <VoiceInputButton isDark={false} onTranscribed={onTranscribed} />,
    );
    const button = container.querySelector("button")!;

    fireEvent.mouseDown(button);
    await waitFor(
      () => {
        expect(onTranscribed).toHaveBeenCalledWith("上一轮结果");
      },
      { timeout: 1500 },
    );
    expect(useVoiceStore.getState().finalText).toBe("上一轮结果");
    fireEvent.mouseUp(button);
    await new Promise((resolve) => setTimeout(resolve, 50));

    fireEvent.mouseDown(button);
    await waitFor(
      () => {
        expect(useVoiceStore.getState().isRecording).toBe(true);
      },
      { timeout: 1500 },
    );

    expect(useVoiceStore.getState().finalText).toBe("");
    expect(useVoiceStore.getState().interimText).toBe("");
    unmount();
  });
});
