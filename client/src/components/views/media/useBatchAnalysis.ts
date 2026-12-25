/**
 * useBatchAnalysis — 媒体工作台批量视觉分析（2026-12-25）
 *
 * 复用现有图库批量选择：图片走 image_analysis(vision)，视频走 video_analysis(summary)；
 * 并发 2、上限 12 项，逐项更新结果与失败原因，不阻塞其他批量操作。
 */
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import type { GalleryItem } from "../../../stores/mediaStore";
import { http } from "../../../services/httpClient";
import {
  analyzeImage,
  analyzeVideo,
  type ImageAnalysisAction,
} from "../../../services/visionService";

export const MAX_BATCH_ANALYSIS = 12;
const BATCH_CONCURRENCY = 2;
const STORAGE_KEY = "liri.vision.batchAnalysis.v1";

export type BatchImageAction = Extract<
  ImageAnalysisAction,
  "vision" | "ocr" | "full" | "objects" | "metadata" | "colors" | "content"
>;
export type BatchVideoMode = "auto" | "summary" | "frames";

export interface BatchAnalysisOptions {
  imageAction?: BatchImageAction;
  videoMode?: BatchVideoMode;
  videoMaxFrames?: number;
  prompt?: string;
}

export type BatchAnalysisStatus = "pending" | "running" | "ok" | "error";

export interface BatchAnalysisEntry {
  id: string;
  label: string;
  type: "image" | "video";
  toolName: "image_analysis" | "video_analysis";
  status: BatchAnalysisStatus;
  data?: Record<string, unknown>;
  error?: string;
}

interface BatchProgress {
  done: number;
  total: number;
}

function loadStoredEntries(): BatchAnalysisEntry[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (entry): entry is BatchAnalysisEntry =>
          Boolean(entry) &&
          typeof entry === "object" &&
          typeof (entry as BatchAnalysisEntry).id === "string" &&
          typeof (entry as BatchAnalysisEntry).label === "string" &&
          ((entry as BatchAnalysisEntry).status === "ok" ||
            (entry as BatchAnalysisEntry).status === "error"),
      )
      .slice(0, MAX_BATCH_ANALYSIS);
  } catch {
    return [];
  }
}

function persistEntries(entries: BatchAnalysisEntry[]): void {
  try {
    if (typeof localStorage === "undefined") return;
    const serializable = entries.filter(
      (entry) => entry.status === "ok" || entry.status === "error",
    );
    if (serializable.length === 0) {
      localStorage.removeItem(STORAGE_KEY);
      return;
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(serializable));
  } catch {
    // 存储不可用/超限：忽略持久化，不影响本次分析
  }
}

function itemLabel(item: GalleryItem): string {
  if (item.alt) return item.alt;
  const segment =
    item.url.split("?")[0].split("/").filter(Boolean).pop() ?? item.id;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

async function resolveAbsolutePath(
  type: "image" | "video",
  url: string,
): Promise<string | undefined> {
  const prefix =
    type === "image" ? /^\/v1\/images\/static\// : /^\/v1\/videos\/static\//;
  const rel = url.replace(prefix, "");
  const endpoint =
    type === "image" ? "/v1/images/metadata" : "/v1/videos/metadata";
  const resp = await http.get<{ path?: string }>(
    `${endpoint}?path=${encodeURIComponent(rel)}`,
  );
  return resp.ok ? resp.data?.path : undefined;
}

export function useBatchAnalysis(
  addToast: (type: "success" | "error", message: string) => void,
) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [running, setRunning] = useState(false);
  const [entries, setEntries] =
    useState<BatchAnalysisEntry[]>(loadStoredEntries);
  const [progress, setProgress] = useState<BatchProgress>({
    done: 0,
    total: 0,
  });

  const run = useCallback(
    async (items: GalleryItem[], options?: BatchAnalysisOptions) => {
      if (running || items.length === 0) return;
      const imageAction = options?.imageAction ?? "vision";
      const videoMode = options?.videoMode ?? "summary";
      const videoMaxFrames = Math.max(
        1,
        Math.min(20, Math.floor(options?.videoMaxFrames ?? 8) || 8),
      );
      const prompt = options?.prompt?.trim();
      const selected = items.slice(0, MAX_BATCH_ANALYSIS);
      if (items.length > MAX_BATCH_ANALYSIS) {
        addToast("error", t("media.batchTooMany", { max: MAX_BATCH_ANALYSIS }));
      }
      const results: BatchAnalysisEntry[] = selected.map((item) => ({
        id: item.id,
        label: itemLabel(item),
        type: item.type,
        toolName: item.type === "video" ? "video_analysis" : "image_analysis",
        status: "pending",
      }));
      setEntries(results.map((entry) => ({ ...entry })));
      setProgress({ done: 0, total: selected.length });
      setOpen(true);
      setRunning(true);

      let cursor = 0;
      let succeeded = 0;
      const worker = async () => {
        while (cursor < selected.length) {
          const idx = cursor;
          cursor += 1;
          const item = selected[idx];
          results[idx] = { ...results[idx], status: "running" };
          setEntries(results.map((entry) => ({ ...entry })));
          try {
            let data: Record<string, unknown>;
            if (item.type === "video") {
              const fullPath = await resolveAbsolutePath("video", item.url);
              if (!fullPath) throw new Error(t("media.cannotGetVideoPath"));
              const result = await analyzeVideo(fullPath, {
                mode: videoMode,
                maxFrames: videoMaxFrames,
                ...(prompt ? { prompt } : {}),
              });
              data = result as unknown as Record<string, unknown>;
            } else {
              const fullPath = await resolveAbsolutePath("image", item.url);
              if (!fullPath) throw new Error(t("media.cannotGetImagePath"));
              const result = await analyzeImage(imageAction, fullPath, {
                ...(prompt
                  ? { prompt }
                  : imageAction === "vision"
                    ? { prompt: t("media.visionAnalyzePrompt") }
                    : {}),
              });
              data = result as unknown as Record<string, unknown>;
            }
            results[idx] = { ...results[idx], status: "ok", data };
            succeeded += 1;
          } catch (err) {
            results[idx] = {
              ...results[idx],
              status: "error",
              error: err instanceof Error ? err.message : String(err),
            };
          }
          setEntries(results.map((entry) => ({ ...entry })));
          setProgress((prev) => ({ ...prev, done: prev.done + 1 }));
        }
      };

      try {
        await Promise.all(
          Array.from(
            { length: Math.min(BATCH_CONCURRENCY, selected.length) },
            () => worker(),
          ),
        );
        addToast("success", t("media.batchAnalysisDone", { count: succeeded }));
      } finally {
        persistEntries(results);
        setRunning(false);
      }
    },
    [running, addToast, t],
  );

  const close = useCallback(() => setOpen(false), []);

  const reopen = useCallback(() => {
    if (entries.length === 0) return;
    setProgress({ done: entries.length, total: entries.length });
    setOpen(true);
  }, [entries.length]);

  const clear = useCallback(() => {
    setEntries([]);
    setOpen(false);
    persistEntries([]);
  }, []);

  return { open, running, entries, progress, run, close, reopen, clear };
}
