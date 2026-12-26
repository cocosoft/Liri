import { useEffect } from "react";
import { useVoiceStore } from "@/stores/voiceStore";

/**
 * 应用启动时加载语音设置（如果尚未加载）。
 * 放到语音入口组件挂载即可，避免设置页未打开时 autoPlayTTS 等配置长期为空。
 */
export function useVoiceSettingsBootstrap(): void {
  const settings = useVoiceStore((s) => s.settings);
  const loadSettings = useVoiceStore((s) => s.loadSettings);

  useEffect(() => {
    if (!settings) {
      void loadSettings();
    }
  }, [settings, loadSettings]);
}
