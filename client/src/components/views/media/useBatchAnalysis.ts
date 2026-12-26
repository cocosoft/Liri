/**
 * useBatchAnalysis — 媒体工作台批量视觉分析（2026-12-25）
 *
 * 复用现有图库批量选择：图片走 image_analysis(vision)，视频走 video_analysis(summary)；
 * 并发 2、上限 12 项，逐项更新结果与失败原因，不阻塞其他批量操作。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { GalleryItem } from "../../../stores/mediaStore";
import {
  analyzeImage,
  analyzeVideo,
  type ImageAnalysisAction,
} from "../../../services/visionService";
import { resolveMediaAbsolutePath } from "./mediaPaths";

export const MAX_BATCH_ANALYSIS = 12;
const BATCH_CONCURRENCY = 2;
const STORAGE_KEY = "liri.vision.batchAnalysis.v1";
/** 单条结果持久化上限（字符数）：避免 segment/depth 等含 base64 的大结果撑爆 localStorage */
const MAX_PERSISTED_ENTRY_CHARS = 200_000;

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

export type BatchAnalysisStatus =
  "pending" | "running" | "ok" | "error" | "canceled";

export interface BatchAnalysisEntry {
  id: string;
  label: string;
  type: "image" | "video";
  toolName: "image_analysis" | "video_analysis";
  status: BatchAnalysisStatus;
  /** 原始媒体 URL（失败项重试使用） */
  url?: string;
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
    // @ignore-catch — 本地缓存解析失败时返回空列表
    return [];
  }
}

function entrySize(entry: BatchAnalysisEntry): number {
  try {
    return JSON.stringify(entry.data ?? {}).length;
  } catch {
    // @ignore-catch — 序列化失败时按无限大处理（跳过该条）
    return Number.POSITIVE_INFINITY;
  }
}

function persistEntries(entries: BatchAnalysisEntry[]): void {
  try {
    if (typeof localStorage === "undefined") return;
    const serializable = entries.filter(
      (entry) =>
        (entry.status === "ok" || entry.status === "error") &&
        entrySize(entry) <= MAX_PERSISTED_ENTRY_CHARS,
    );
    // 总容量超限时从尾部（较旧记录）逐步收缩，保证已有文本结果尽量保留
    for (let count = serializable.length; count > 0; count -= 1) {
      try {
        localStorage.setItem(
          STORAGE_KEY,
          JSON.stringify(serializable.slice(0, count)),
        );
        return;
      } catch {
        // @ignore-catch — 继续尝试更少条目
      }
    }
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // @ignore-catch — 存储不可用/超限：忽略持久化，不影响本次分析
  }
}

function itemLabel(item: GalleryItem): string {
  if (item.alt) return item.alt;
  const segment =
    item.url.split("?")[0].split("/").filter(Boolean).pop() ?? item.id;
  try {
    return decodeURIComponent(segment);
  } catch {
    // @ignore-catch — URL 片段解码失败时原样返回
    return segment;
  }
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
  const cancelRef = useRef(false);
  const lastOptionsRef = useRef<BatchAnalysisOptions | undefined>(undefined);

  useEffect(() => {
    if (!running) persistEntries(entries);
  }, [entries, running]);

  const analyzeItem = useCallback(
    async (item: GalleryItem, options?: BatchAnalysisOptions) => {
      const imageAction = options?.imageAction ?? "vision";
      const videoMode = options?.videoMode ?? "summary";
      const videoMaxFrames = Math.max(
        1,
        Math.min(20, Math.floor(options?.videoMaxFrames ?? 8) || 8),
      );
      const prompt = options?.prompt?.trim();
      if (item.type === "video") {
        const fullPath = await resolveMediaAbsolutePath("video", item.url);
        if (!fullPath) throw new Error(t("media.cannotGetVideoPath"));
        const result = await analyzeVideo(fullPath, {
          mode: videoMode,
          maxFrames: videoMaxFrames,
          ...(prompt ? { prompt } : {}),
        });
        return result as unknown as Record<string, unknown>;
      }
      const fullPath = await resolveMediaAbsolutePath("image", item.url);
      if (!fullPath) throw new Error(t("media.cannotGetImagePath"));
      const result = await analyzeImage(imageAction, fullPath, {
        ...(prompt
          ? { prompt }
          : imageAction === "vision"
            ? { prompt: t("media.visionAnalyzePrompt") }
            : {}),
      });
      return result as unknown as Record<string, unknown>;
    },
    [t],
  );

  const run = useCallback(
    async (items: GalleryItem[], options?: BatchAnalysisOptions) => {
      if (running || items.length === 0) return;
      cancelRef.current = false;
      lastOptionsRef.current = options;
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
        url: item.url,
      }));
      setEntries(results.map((entry) => ({ ...entry })));
      setProgress({ done: 0, total: selected.length });
      setOpen(true);
      setRunning(true);

      let cursor = 0;
      let succeeded = 0;
      const worker = async () => {
        while (cursor < selected.length) {
          if (cancelRef.current) break;
          const idx = cursor;
          cursor += 1;
          const item = selected[idx];
          results[idx] = { ...results[idx], status: "running" };
          setEntries(results.map((entry) => ({ ...entry })));
          try {
            const data = await analyzeItem(item, options);
            results[idx] = { ...results[idx], status: "ok", data };
            succeeded += 1;
          } catch (err) {
            // @ignore-catch — 失败结果以 status=error 写入条目状态供 UI 展示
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
        if (cancelRef.current) {
          let canceled = 0;
          for (let i = 0; i < results.length; i += 1) {
            if (
              results[i].status === "pending" ||
              results[i].status === "running"
            ) {
              results[i] = { ...results[i], status: "canceled" };
              canceled += 1;
            }
          }
          if (canceled > 0) {
            setEntries(results.map((entry) => ({ ...entry })));
            setProgress((prev) => ({
              ...prev,
              done: prev.done + canceled,
            }));
          }
          addToast("success", t("media.batchCanceled", { count: succeeded }));
        } else {
          addToast(
            "success",
            t("media.batchAnalysisDone", { count: succeeded }),
          );
        }
      } finally {
        setRunning(false);
      }
    },
    [running, addToast, t, analyzeItem],
  );

  const close = useCallback(() => setOpen(false), []);

  const cancel = useCallback(() => {
    cancelRef.current = true;
  }, []);

  const reopen = useCallback(() => {
    if (entries.length === 0) return;
    setProgress({ done: entries.length, total: entries.length });
    setOpen(true);
  }, [entries.length]);

  const clear = useCallback(() => {
    setEntries([]);
    setOpen(false);
  }, []);

  const removeResult = useCallback((id: string) => {
    setEntries((prev) => prev.filter((e) => e.id !== id));
  }, []);

  const retryFailed = useCallback(async () => {
    if (running) return;
    const failed = entries.filter(
      (entry) => entry.status === "error" && entry.url,
    );
    if (failed.length === 0) return;
    setRunning(true);
    const failedIds = new Set(failed.map((entry) => entry.id));
    setEntries((prev) =>
      prev.map((entry) =>
        failedIds.has(entry.id)
          ? { ...entry, status: "running", error: undefined }
          : entry,
      ),
    );
    let cursor = 0;
    let succeeded = 0;
    const worker = async () => {
      while (cursor < failed.length) {
        const entry = failed[cursor];
        cursor += 1;
        try {
          const data = await analyzeItem(
            {
              id: entry.id,
              type: entry.type,
              url: entry.url!,
              alt: entry.label,
            },
            lastOptionsRef.current,
          );
          setEntries((prev) =>
            prev.map((e) =>
              e.id === entry.id
                ? { ...e, status: "ok", data, error: undefined }
                : e,
            ),
          );
          succeeded += 1;
        } catch (err) {
          // @ignore-catch — 失败结果以 status=error 写入条目状态供 UI 展示
          setEntries((prev) =>
            prev.map((e) =>
              e.id === entry.id
                ? {
                    ...e,
                    status: "error",
                    error: err instanceof Error ? err.message : String(err),
                  }
                : e,
            ),
          );
        }
      }
    };
    try {
      await Promise.all(
        Array.from({ length: Math.min(2, failed.length) }, () => worker()),
      );
      addToast("success", t("media.batchAnalysisDone", { count: succeeded }));
    } finally {
      setRunning(false);
    }
  }, [running, entries, analyzeItem, addToast, t]);

  const retryEntry = useCallback(
    async (id: string) => {
      if (running) return;
      const entry = entries.find((e) => e.id === id);
      if (!entry || entry.status !== "error" || !entry.url) return;
      setRunning(true);
      setEntries((prev) =>
        prev.map((e) =>
          e.id === id ? { ...e, status: "running", error: undefined } : e,
        ),
      );
      try {
        const data = await analyzeItem(
          {
            id: entry.id,
            type: entry.type,
            url: entry.url,
            alt: entry.label,
          },
          lastOptionsRef.current,
        );
        setEntries((prev) =>
          prev.map((e) =>
            e.id === id ? { ...e, status: "ok", data, error: undefined } : e,
          ),
        );
      } catch (err) {
        // @ignore-catch — 失败结果以 status=error 写入条目状态供 UI 展示
        setEntries((prev) =>
          prev.map((e) =>
            e.id === id
              ? {
                  ...e,
                  status: "error",
                  error: err instanceof Error ? err.message : String(err),
                }
              : e,
          ),
        );
      } finally {
        setRunning(false);
      }
    },
    [running, entries, analyzeItem],
  );

  const recordResult = useCallback(
    (
      item: GalleryItem,
      toolName: "image_analysis" | "video_analysis",
      data: Record<string, unknown>,
    ) => {
      const entry: BatchAnalysisEntry = {
        id: item.id,
        label: itemLabel(item),
        type: item.type,
        toolName,
        status: "ok",
        url: item.url,
        data,
      };
      setEntries((prev) =>
        [entry, ...prev.filter((e) => e.id !== item.id)].slice(
          0,
          MAX_BATCH_ANALYSIS,
        ),
      );
    },
    [],
  );

  return {
    open,
    running,
    entries,
    progress,
    run,
    close,
    cancel,
    reopen,
    clear,
    recordResult,
    removeResult,
    retryEntry,
    retryFailed,
  };
}
