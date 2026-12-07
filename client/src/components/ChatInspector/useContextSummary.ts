/**
 * 上下文汇总（2026-12-07 Inspector IA）
 *
 * 上下文窗口用量是「概览」与面板常驻状态条共用的核心指标。原先聚合逻辑只存在于
 * `ContextTab`，状态条若再算一遍会形成双实现（CS01）。此 hook 收敛：
 * - 消息 usage 聚合（输入/输出/缓存/费用）
 * - 模型上下文窗口解析（DB 模型列表，缺省 200k）
 * - 流式期间以实时水位优先
 * - tokenWarning 角标同步
 */
import { useEffect, useMemo } from "react";
import type { Message } from "../../types";
import { useChatStore } from "../../stores/chat";
import { useModelSwitchStore } from "../../stores/modelSwitchStore";
import { useModelStore } from "../../stores/modelStore";
import { useContextWatermarkStore } from "../../stores/contextWatermarkStore";
import type { WatermarkState } from "../../stores/contextWatermarkStore";
import { useChatInspectorStore } from "../../stores/chatInspectorStore";

/** 默认上下文窗口大小（模型未加载时使用，与后端 ContextWindowResolver 一致） */
const DEFAULT_CONTEXT = 200_000;

/** 稳定空数组：避免 `?? []` 每次渲染生成新引用（会让 useMemo 依赖抖动） */
const EMPTY_SUMMARY_MESSAGES: Message[] = [];

function aggregateTokens(messages: Message[]) {
  let totalInput = 0;
  let totalOutput = 0;
  let estimatedCost = 0;
  let cacheRead = 0;

  for (const msg of messages) {
    if (msg.usage) {
      totalInput += msg.usage.inputTokens || 0;
      totalOutput += msg.usage.outputTokens || 0;
      estimatedCost += msg.usage.estimatedCostUsd || 0;
      cacheRead += msg.usage.cacheReadTokens || 0;
    }
  }

  return {
    totalTokens: totalInput + totalOutput,
    totalInput,
    totalOutput,
    estimatedCost,
    cacheRead,
  };
}

export interface ContextSummary {
  usedTokens: number;
  contextLength: number;
  percentage: number;
  severity?: WatermarkState["severity"];
  isStreaming: boolean;
  realTimeTokens?: number;
  totalInput: number;
  totalOutput: number;
  cacheRead: number;
  estimatedCost: number;
}

export function useContextSummary(): ContextSummary {
  const messages = useChatStore((s) => s.messages) ?? EMPTY_SUMMARY_MESSAGES;
  const isStreaming = useChatStore((s) => s.isStreaming);
  const currentModelName = useModelSwitchStore((s) => s.currentModelName);
  const watermark = useContextWatermarkStore((s) => s.watermark);
  const models = useModelStore((s) => s.models);
  const setTokenWarning = useChatInspectorStore((s) => s.setTokenWarning);

  // 实时水位数据 → tokenWarning 角标同步（仅告警档位触发）
  const shouldShowTokenWarning =
    watermark?.severity === "warn" || watermark?.severity === "compact";
  useEffect(() => {
    setTokenWarning(shouldShowTokenWarning);
  }, [shouldShowTokenWarning, setTokenWarning]);

  const modelContextLength = useMemo(() => {
    if (!currentModelName) return DEFAULT_CONTEXT;
    // 精确匹配 → 模糊匹配（模型名可能有路径前缀如 /models/xxx）
    const found =
      models.find(
        (m) => m.modelId === currentModelName || m.name === currentModelName,
      ) ??
      models.find(
        (m) =>
          m.modelId?.includes(currentModelName) ||
          m.name?.includes(currentModelName),
      );
    return found?.context_length || DEFAULT_CONTEXT;
  }, [currentModelName, models]);

  // 仅随消息数与最后一条 usage 变化重算，避免流式每个 chunk 都全量遍历历史消息
  const lastUsage = messages[messages.length - 1]?.usage;
  const tokenStats = useMemo(
    () => aggregateTokens(messages),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 见上：按长度 + 末条 usage 收敛重算
    [messages.length, lastUsage],
  );

  // 流式输出中：融合实时水位数据与历史累积；非流式：消息 usage 聚合
  const hasRealtime = isStreaming && watermark && watermark.currentTokens > 0;
  const usedTokens = hasRealtime
    ? Math.max(watermark.currentTokens, tokenStats.totalTokens)
    : tokenStats.totalTokens;
  const contextLength = hasRealtime
    ? watermark.contextLimit
    : modelContextLength;
  const percentage =
    contextLength > 0 ? Math.min((usedTokens / contextLength) * 100, 100) : 0;

  return {
    usedTokens,
    contextLength,
    percentage,
    severity: hasRealtime ? watermark.severity : undefined,
    isStreaming,
    realTimeTokens: hasRealtime ? watermark.currentTokens : undefined,
    totalInput: tokenStats.totalInput,
    totalOutput: tokenStats.totalOutput,
    cacheRead: tokenStats.cacheRead,
    estimatedCost: tokenStats.estimatedCost,
  };
}
