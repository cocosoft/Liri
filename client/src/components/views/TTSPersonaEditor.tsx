import { useState, useEffect } from "react";
import { useTranslation } from "react-i18next";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { http as apiHttp } from "../../services/httpClient";

/**
 * TTS 人设编辑器（模态弹窗）
 *
 * 支持创建和编辑两种模式：不传 persona 时为创建模式，传 persona 时为编辑模式。
 * 提交后调用 onSaved 回调，由父组件触发列表刷新。
 */
interface TTSPersona {
  id: string;
  name: string;
  description?: string;
  provider: string;
  voice: string;
  speed: number;
  language: string;
  format?: string;
}

interface TTSPersonaEditorProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  persona?: TTSPersona | null;
  onSaved: () => void;
}

export function TTSPersonaEditor({
  open,
  onOpenChange,
  persona,
  onSaved,
}: TTSPersonaEditorProps) {
  const { t } = useTranslation();
  const isEditing = !!persona;

  // 表单状态
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [provider, setProvider] = useState("edge");
  const [voice, setVoice] = useState("");
  const [speed, setSpeed] = useState(1.0);
  const [language, setLanguage] = useState("zh-CN");
  const [format, setFormat] = useState("mp3");
  const [providers, setProviders] = useState<string[]>([]);
  const [voices, setVoices] = useState<{ id: string; name: string }[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** 打开时初始化表单数据 */
  useEffect(() => {
    if (!open) return;

    if (persona) {
      setName(persona.name);
      setDescription(persona.description ?? "");
      setProvider(persona.provider);
      setVoice(persona.voice);
      setSpeed(persona.speed);
      setLanguage(persona.language);
      setFormat(persona.format ?? "mp3");
    } else {
      // 创建模式：重置表单
      setName("");
      setDescription("");
      setProvider("edge");
      setVoice("");
      setSpeed(1.0);
      setLanguage("zh-CN");
      setFormat("mp3");
    }

    setError(null);

    let cancelled = false;
    // 加载 TTS Provider 列表（/v1/voice/providers 是 STT 列表，不能复用）
    (async () => {
      try {
        const res =
          await apiHttp.get<Array<{ name: string }>>("/v1/tts/providers");
        if (!cancelled && res.ok && Array.isArray(res.data)) {
          const names = res.data.map((p) => p.name);
          setProviders(names);
          // #2492：当前 provider 不在可用列表时同步切到首个可用 Provider
          const desiredProvider = persona?.provider ?? "edge";
          if (names.length > 0 && !names.includes(desiredProvider)) {
            setProvider(names[0]);
            setVoice("");
          }
        }
      } catch {
        // 静默降级
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, persona]);

  /** Provider 变更时加载对应语音列表 */
  useEffect(() => {
    if (!open || !provider) return;
    let cancelled = false;
    setVoices([]);

    (async () => {
      try {
        const res = await apiHttp.get<{ id: string; name: string }[]>(
          "/v1/voice/voices",
          { params: { provider } },
        );
        if (!cancelled && res.ok && Array.isArray(res.data)) {
          setVoices(res.data);
        }
      } catch {
        // 静默降级
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, provider]);

  /** 提交表单 */
  const handleSubmit = async () => {
    if (!name.trim()) {
      setError(t("tts.personaNameRequired"));
      return;
    }
    if (!provider) {
      setError(t("tts.personaProviderRequired"));
      return;
    }
    if (!voice) {
      setError(t("tts.selectVoice"));
      return;
    }

    setSaving(true);
    setError(null);

    const body = {
      name: name.trim(),
      description: description.trim() || undefined,
      provider,
      voice,
      speed,
      language,
      format,
    };

    try {
      if (isEditing) {
        const res = await apiHttp.put(`/v1/tts/personas/${persona!.id}`, body);
        if (!res.ok) throw new Error(t("tts.updatePersonaFailed"));
      } else {
        const res = await apiHttp.post("/v1/tts/personas", body);
        if (!res.ok) throw new Error(t("tts.createPersonaFailed"));
      }

      onSaved();
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("tts.savePersonaFailed"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {isEditing ? t("tts.editPersona") : t("tts.newPersona")}
          </DialogTitle>
        </DialogHeader>

        <div className="space-y-4 py-2">
          {/* 名称 */}
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
              {t("common.name")} <span className="text-red-500">*</span>
            </label>
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("tts.namePlaceholder")}
            />
          </div>

          {/* 描述 */}
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
              {t("common.description")}
            </label>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={t("tts.descriptionPlaceholder")}
              rows={2}
              className="w-full rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 px-3 py-2 text-sm resize-none"
            />
          </div>

          {/* Provider */}
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
              {t("tts.providerLabel")} <span className="text-red-500">*</span>
            </label>
            <select
              value={provider}
              onChange={(e) => {
                setProvider(e.target.value);
                setVoice("");
              }}
              className="w-full rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 px-3 py-2 text-sm"
            >
              {providers.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </div>

          {/* 语音 */}
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
              {t("tts.voice")} <span className="text-red-500">*</span>
            </label>
            <select
              value={voice}
              onChange={(e) => setVoice(e.target.value)}
              className="w-full rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 px-3 py-2 text-sm"
            >
              {!voice && <option value="">{t("tts.selectVoice")}</option>}
              {voices.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}
                </option>
              ))}
            </select>
          </div>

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

          {/* 语言 */}
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
              {t("tts.languageCode")}
            </label>
            <Input
              value={language}
              onChange={(e) => setLanguage(e.target.value)}
              placeholder={t("tts.languagePlaceholder")}
            />
          </div>

          {/* 音频格式 */}
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
              {t("tts.audioFormat")}
            </label>
            <select
              value={format}
              onChange={(e) => setFormat(e.target.value)}
              className="w-full rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 px-3 py-2 text-sm"
            >
              <option value="mp3">MP3</option>
              <option value="wav">WAV</option>
              <option value="ogg">OGG</option>
              <option value="pcm">PCM</option>
            </select>
          </div>

          {/* 错误提示 */}
          {error && (
            <div className="p-2 bg-red-50 dark:bg-red-900/20 text-red-700 dark:text-red-300 rounded text-sm">
              {error}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t("common.cancel")}
          </Button>
          <Button onClick={handleSubmit} disabled={saving}>
            {saving
              ? t("tts.saving")
              : isEditing
                ? t("tts.updatePersona")
                : t("tts.createPersona")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
