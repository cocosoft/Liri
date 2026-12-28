/**
 * 语音唤醒词设置前后端同步回归（Issue #1756）
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { useVoiceStore } from "../stores/voiceStore";
import { voiceService } from "../services/voiceService";

const baseConfig = {
  provider: "default",
  wakeWordEnabled: false,
  wakeWord: "你好",
  autoPlayTTS: false,
  voiceId: "zh-CN-XiaoxiaoNeural",
  inputLanguage: "zh-CN",
  outputLanguage: "zh-CN",
  sttProviderId: "local",
};

afterEach(() => {
  vi.restoreAllMocks();
  useVoiceStore.setState({
    settings: null,
    wakeWordTriggers: [],
    wakeWordListening: false,
    wakeWordTriggered: null,
  });
});

describe("voiceStore 唤醒词设置同步", () => {
  it("loadSettings 将 settings.wakeWords 映射为 wakeWordTriggers", async () => {
    const settings = {
      config: baseConfig,
      wakeWords: [
        { id: "w1", phrase: "hello", sensitivity: 0.5, enabled: true },
      ],
      hotkeys: {},
    };
    vi.spyOn(voiceService, "getSettings").mockResolvedValue(settings as never);
    useVoiceStore.setState({ settings: null, wakeWordTriggers: [] });

    await useVoiceStore.getState().loadSettings();

    expect(useVoiceStore.getState().wakeWordTriggers).toEqual(["hello"]);
  });

  it("setWakeWordTriggers 持久化 wakeWords 并复用已有项属性", async () => {
    const updateSpy = vi
      .spyOn(voiceService, "updateSettings")
      .mockImplementation(async (settings) => ({ ...settings }) as never);
    const settings = {
      config: baseConfig,
      wakeWords: [
        { id: "keep", phrase: "hi liri", sensitivity: 0.7, enabled: false },
      ],
      hotkeys: {},
    };
    useVoiceStore.setState({
      settings: settings as never,
      wakeWordTriggers: ["hi liri"],
    });

    await useVoiceStore.getState().setWakeWordTriggers(["hi liri", "new word"]);

    expect(updateSpy).toHaveBeenCalledTimes(1);
    const arg = updateSpy.mock.calls[0]?.[0] as {
      wakeWords?: Array<{
        id?: string;
        phrase?: string;
        sensitivity?: number;
        enabled?: boolean;
      }>;
    };
    expect(arg.wakeWords?.map((word) => word.phrase)).toEqual([
      "hi liri",
      "new word",
    ]);
    expect(arg.wakeWords?.[0]).toMatchObject({
      id: "keep",
      sensitivity: 0.7,
      enabled: false,
    });
    expect(arg.wakeWords?.[1]).toMatchObject({
      phrase: "new word",
      sensitivity: 0.5,
      enabled: true,
    });
    expect(typeof arg.wakeWords?.[1]?.id).toBe("string");
    expect(arg.wakeWords?.[1]?.id?.length).toBeGreaterThan(0);
  });
});
