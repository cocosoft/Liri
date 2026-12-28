import { useState, useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { WaveformIcon } from "../../assets/icons/navigation";
import { TTSProviderSection } from "./TTSProviderSection";
import { VoiceSelector } from "./VoiceSelector";
import { TTSPersonaManager } from "./TTSPersonaManager";
import TTSPlayground from "./TTSPlayground";
import { http as apiHttp } from "../../services/httpClient";

/**
 * TTS 语音管理主页面
 *
 * 包含 4 个 Section：Provider 配置、语音与语速、人设管理、合成测试 Playground。
 * 初始化时执行轻量健康检测，无 Provider 时显示空状态引导。
 */

/** Provider 详情类型 */
interface ProviderDetail {
  name: string;
  supportedFormats: string[];
}

function TTSPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();

  // ── TTS Provider 状态 ──
  const [initialized, setInitialized] = useState(false);
  const [hasProviders, setHasProviders] = useState(false);
  const [providers, setProviders] = useState<string[]>([]);
  const [providerDetails, setProviderDetails] = useState<ProviderDetail[]>([]);

  // ── 语音与语速 ──
  const [activeProvider, setActiveProvider] = useState("edge");
  const [activeVoice, setActiveVoice] = useState("zh-CN-XiaoxiaoNeural");
  const [activeFormat, setActiveFormat] = useState("mp3");
  const [speed, setSpeed] = useState(1.0);

  // ── 初始化：检测 TTS Provider 可用性 ──
  useEffect(() => {
    (async () => {
      try {
        // 从 /v1/tts/providers 获取 TTS Provider 列表（含 supportedFormats）
        const res = await apiHttp.get<ProviderDetail[]>("/v1/tts/providers");
        if (res.ok && Array.isArray(res.data) && res.data.length > 0) {
          setProviderDetails(res.data);
          const names = res.data.map((p) => p.name);
          setProviders(names);
          setHasProviders(true);
          // 后端未注册默认 edge 时，选中实际存在的第一个 Provider，避免请求未知 Provider
          const effectiveProvider = names.includes("edge") ? "edge" : names[0]!;
          if (effectiveProvider !== "edge") {
            setActiveProvider(effectiveProvider);
            // 默认 edge 音色不适用于其他 Provider，清空后由 VoiceSelector 重新选择
            setActiveVoice("");
          }
          const selectedDetail = res.data.find(
            (p) => p.name === effectiveProvider,
          );
          if (selectedDetail && selectedDetail.supportedFormats.length > 0) {
            setActiveFormat(selectedDetail.supportedFormats[0]!);
          }
        }
      } catch {
        // 后端未就绪，标记无 Provider
      } finally {
        setInitialized(true);
      }
    })();
  }, []);

  /** 获取当前 Provider 支持的格式 */
  const currentFormats = (() => {
    const detail = providerDetails.find((p) => p.name === activeProvider);
    return detail?.supportedFormats;
  })();

  /** Provider 变更时重置语音和格式 */
  const handleProviderChange = (newProvider: string) => {
    setActiveProvider(newProvider);
    setActiveVoice("");
    // 切换 Provider 后自动选第一个支持的格式
    const detail = providerDetails.find((p) => p.name === newProvider);
    if (detail && detail.supportedFormats.length > 0) {
      setActiveFormat(detail.supportedFormats[0]);
    }
  };

  // ── 未初始化：Loading ──
  if (!initialized) {
    return (
      <div className="flex-1 overflow-y-auto bg-gray-50 dark:bg-gray-900 flex items-center justify-center">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600" />
      </div>
    );
  }

  // ── 空状态：无可用 Provider ──
  if (!hasProviders) {
    return (
      <div className="flex-1 overflow-y-auto bg-gray-50 dark:bg-gray-900">
        <div className="max-w-4xl mx-auto p-6 text-center">
          <WaveformIcon size={64} className="mx-auto mb-4 text-gray-400" />
          <h2 className="text-xl font-bold text-gray-900 dark:text-gray-100 mb-2">
            {t("tts.notStarted")}
          </h2>
          <p className="text-gray-500 dark:text-gray-400 mb-4">
            {t("tts.notStartedDesc")}
          </p>
          <button
            onClick={() => navigate("/settings")}
            className="text-blue-600 hover:underline"
          >
            {t("tts.goSettings")}
          </button>
        </div>
      </div>
    );
  }

  // ── 正常渲染 ──
  return (
    <div className="flex-1 overflow-y-auto bg-gray-50 dark:bg-gray-900">
      <div className="max-w-4xl mx-auto p-6">
        <h2 className="text-2xl font-bold text-gray-900 dark:text-gray-100 mb-6">
          {t("tts.pageTitle")}
        </h2>
        <p className="text-sm text-gray-500 dark:text-gray-400 mb-6">
          {t("tts.pageDesc")}
        </p>

        {/* Section 1: Provider 配置 */}
        <TTSProviderSection />

        {/* Section 2: 语音与语速 */}
        <section className="bg-white dark:bg-gray-800 rounded-lg shadow-sm p-4 mb-6">
          <h3 className="text-lg font-semibold text-gray-900 dark:text-gray-100 mb-3">
            {t("tts.voiceAndSpeed")}
          </h3>
          <div className="space-y-4">
            {/* Provider 选择 */}
            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                {t("tts.providerLabel")}
              </label>
              <select
                value={activeProvider}
                onChange={(e) => handleProviderChange(e.target.value)}
                className="w-full rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 px-3 py-2 text-sm"
              >
                {providers.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </div>

            {/* 语音选择 + 格式选择 */}
            <VoiceSelector
              provider={activeProvider}
              value={activeVoice}
              onChange={setActiveVoice}
              supportedFormats={currentFormats}
              activeFormat={activeFormat}
              onFormatChange={setActiveFormat}
            />

            {/* 语速 */}
            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                {t("tts.speedValue", { value: speed.toFixed(1) })}
              </label>
              <input
                type="range"
                min="0.5"
                max="2.0"
                step="0.1"
                value={speed}
                onChange={(e) => setSpeed(parseFloat(e.target.value))}
                className="w-full"
              />
            </div>
          </div>
        </section>

        {/* Section 3: 人设管理 */}
        <TTSPersonaManager />

        {/* Section 4: 合成测试 Playground */}
        <TTSPlayground
          activeVoice={activeVoice}
          activeFormat={activeFormat}
          speed={speed}
          provider={activeProvider}
        />
      </div>
    </div>
  );
}

export default TTSPage;
