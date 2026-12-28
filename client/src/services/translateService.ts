/**
 * 翻译服务前端统一入口（Issue #1781）
 *
 * 实时字幕与 STT 测试页统一经此后端 `/v1/translate` 调用翻译服务，
 * 由后端 TranslationService 统一负责语言检测、术语表、历史记录与日预算闸门。
 */
import { http as apiHttp } from "./httpClient";
import { ENDPOINTS } from "./endpoints";
import i18n from "../i18n";

export interface TranslateTextOptions {
  sourceLang?: string;
  targetLang: string;
  model?: string;
}

export interface TranslateResult {
  id?: string;
  sourceText?: string;
  translatedText: string;
  sourceLang?: string;
  targetLang?: string;
  model?: string;
  durationMs?: number;
  createdAt?: number;
}

/**
 * 翻译文本（非流式）
 * 后端返回 `{ data: TranslateResult }`，兼容直接返回结果对象的形状。
 */
export async function translateText(
  text: string,
  options: TranslateTextOptions,
): Promise<TranslateResult> {
  const res = await apiHttp.post<{ data?: TranslateResult } | TranslateResult>(
    ENDPOINTS.translate.base,
    {
      text,
      sourceLang: options.sourceLang || "auto",
      targetLang: options.targetLang,
      ...(options.model ? { model: options.model } : {}),
    },
  );

  if (!res.ok) {
    throw new Error(res.error?.message || i18n.t("voice.translateFailed"));
  }

  const raw = res.data;
  const payload =
    raw && typeof raw === "object" && "data" in raw
      ? (raw as { data?: TranslateResult }).data
      : (raw as TranslateResult | undefined);
  const translatedText =
    typeof payload?.translatedText === "string"
      ? payload.translatedText.trim()
      : "";
  if (!translatedText) {
    throw new Error(i18n.t("voice.translateEmpty"));
  }
  return {
    ...(payload as TranslateResult),
    translatedText,
  };
}

/** 字幕文本翻译：自动检测源语言，按目标语言返回译文 */
export async function translateSubtitleText(
  text: string,
  targetLang: string,
  sourceLang = "auto",
): Promise<TranslateResult> {
  return translateText(text, { sourceLang, targetLang });
}

export const translateService = {
  translateText,
  translateSubtitleText,
};
