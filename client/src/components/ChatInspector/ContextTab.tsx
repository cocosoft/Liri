/**
 * 上下文 Tab — 上下文窗口可视化 + 系统提示词（只读）+ 会话统计
 *
 * 上分区：上下文窗口进度条 + 系统提示词（只读）
 * 下分区：消息摘要（点击跳转）+ 会话统计
 */

import React from "react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { Message } from "../../types";
import { useChatStore } from "../../stores/chat";
import { useSessionStore } from "../../stores/sessionStore";
import { useModelSwitchStore } from "../../stores/modelSwitchStore";
import { useChatInspectorStore } from "../../stores/chatInspectorStore";
import { currentLocale } from "../../utils/format";
// B3（2026-10-30）：轮次摘要算法抽到 utils（左右两侧共用同一实现，CS01）
import {
  buildRoundSummaries,
  type RoundSummary,
} from "../../utils/roundSummaries";
// B2（2026-10-30）：后端按轮摘要（`userMsgId → 绝对轮号`），用于统一左右轮号口径
import { useSessionRoundSummaries } from "../../hooks/useSessionRoundSummaries";
// 2026-12-07（Inspector IA）：上下文用量聚合与「概览/状态条」共用同一实现
import { useContextSummary } from "./useContextSummary";

/** 稳定空数组：避免每次渲染生成新引用导致 useMemo 依赖抖动 */
const EMPTY_CONTEXT_MESSAGES: Message[] = [];

// ─── 子组件 ───────────────────────────────────────

function ContextWindowBarImpl({
  used,
  contextLength,
  percentage,
  totalInput,
  totalOutput,
  cacheRead,
  severity,
  isStreaming,
  realTimeTokens,
}: {
  used: number;
  contextLength: number;
  percentage: number;
  totalInput: number;
  totalOutput: number;
  cacheRead: number;
  severity?: "normal" | "warn" | "compact";
  isStreaming?: boolean;
  realTimeTokens?: number;
}) {
  const { t } = useTranslation();
  const barColor =
    severity === "compact"
      ? "bg-red-500"
      : severity === "warn"
        ? "bg-yellow-500"
        : percentage > 80
          ? "bg-red-500"
          : percentage > 50
            ? "bg-yellow-500"
            : "bg-blue-500";

  const pulseClass = severity === "compact" ? "animate-pulse" : "";

  return (
    <div className="space-y-2">
      <h4 className="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
        {t("chatInspector.contextWindow")}
        {isStreaming && realTimeTokens !== undefined && (
          <span className="ml-1 text-blue-500 dark:text-blue-400 text-[10px] font-normal">
            {t("common.realtime")}
          </span>
        )}
        {severity === "warn" && (
          <span className="ml-1 text-yellow-500 text-[10px]">
            {t("chatInspector.contextHigh")}
          </span>
        )}
        {severity === "compact" && (
          <span className="ml-1 text-red-500 text-[10px] animate-pulse">
            {t("chatInspector.contextCritical")}
          </span>
        )}
      </h4>
      <div className="w-full bg-gray-200 dark:bg-gray-700 rounded-full h-2.5">
        <div
          className={`${barColor} h-2.5 rounded-full transition-all duration-500 ${pulseClass}`}
          style={{ width: `${Math.min(Math.max(percentage, 0), 100)}%` }}
        />
      </div>
      <p className="text-xs text-gray-600 dark:text-gray-400">
        {used > contextLength ? (
          <span className="text-red-500 font-medium">
            {t("chatInspector.overLimit", {
              used: used.toLocaleString(),
              limit: contextLength.toLocaleString(),
            })}
          </span>
        ) : (
          <>
            {used.toLocaleString()} / {contextLength.toLocaleString()} tokens
          </>
        )}
        <span
          className={`ml-2 font-medium ${used > contextLength ? "text-red-500" : percentage > 80 || severity === "compact" ? "text-red-500" : percentage > 50 ? "text-yellow-500" : ""}`}
        >
          ({percentage.toFixed(1)}%)
        </span>
        {isStreaming && realTimeTokens !== undefined && realTimeTokens > 0 && (
          <span className="ml-2 text-blue-500 dark:text-blue-400 text-[10px]">
            {t("chatInspector.realtimeTokens", {
              tokens: realTimeTokens.toLocaleString(),
            })}
          </span>
        )}
      </p>
      <div className="grid grid-cols-3 gap-2 text-xs">
        <div>
          <span className="text-gray-400">{t("chatInspector.input")}</span>
          <p className="font-medium text-gray-700 dark:text-gray-300">
            {totalInput.toLocaleString()}
          </p>
        </div>
        <div>
          <span className="text-gray-400">{t("chatInspector.output")}</span>
          <p className="font-medium text-gray-700 dark:text-gray-300">
            {totalOutput.toLocaleString()}
          </p>
        </div>
        <div>
          <span className="text-gray-400">{t("chatInspector.cacheRead")}</span>
          <p className="font-medium text-gray-700 dark:text-gray-300">
            {cacheRead.toLocaleString()}
            {cacheRead > 0 && (
              <span className="text-green-500 ml-0.5">
                ({Math.round((cacheRead / Math.max(totalInput, 1)) * 100)}%)
              </span>
            )}
          </p>
        </div>
      </div>
    </div>
  );
}
const ContextWindowBar = React.memo(ContextWindowBarImpl);

function MessageSummaryListImpl({
  rounds,
  streaming,
  onRoundClick,
}: {
  rounds: RoundSummary[];
  streaming: boolean;
  onRoundClick: (userMsgId: string) => void;
}) {
  const { t } = useTranslation();
  if (rounds.length === 0) return null;

  return (
    <div className="space-y-1">
      {rounds.map((round) => (
        <button
          key={round.roundIndex}
          onClick={() => onRoundClick(round.userMsgId)}
          className="w-full text-left px-2 py-1.5 rounded text-xs hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
        >
          <span className="text-gray-400 mr-1.5">#{round.roundIndex}</span>
          <span className="text-gray-600 dark:text-gray-300 truncate">
            {round.userMsg}
          </span>
          {/* B3（2026-10-30）：AI 回复摘要原先算出来**没渲染**（只有用户问题）。补齐第二行；
                尚未回复时保持单行，流式中给"进行中"提示。 */}
          {round.assistantMsg ? (
            <div className="mt-0.5 pl-5 text-[11px] text-gray-400 dark:text-gray-500 truncate">
              {round.assistantMsg}
            </div>
          ) : (
            streaming &&
            rounds.indexOf(round) === rounds.length - 1 && (
              <span className="text-blue-500 ml-1">
                {t("chatInspector.inProgressEllipsis")}
              </span>
            )
          )}
        </button>
      ))}
    </div>
  );
}
const MessageSummaryList = React.memo(MessageSummaryListImpl);

function SessionStatsImpl({
  roundCount,
  messageCount,
  toolCallCount,
  fileCount,
  estimatedCost,
  createdAt,
}: {
  roundCount: number;
  messageCount: number;
  toolCallCount: number;
  fileCount: number;
  estimatedCost: number;
  createdAt: string;
}) {
  const { t } = useTranslation();
  const createdTime = useMemo(() => {
    try {
      return new Date(createdAt).toLocaleTimeString(currentLocale(), {
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch {
      return "--";
    }
  }, [createdAt]);

  return (
    <div className="space-y-2">
      <h4 className="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
        {t("chatInspector.sessionStats")}
      </h4>
      <div className="grid grid-cols-2 gap-2 text-xs">
        <div className="bg-gray-50 dark:bg-gray-800 rounded p-2">
          <span className="text-gray-400">{t("chatInspector.createdAt")}</span>
          <p className="font-medium text-gray-700 dark:text-gray-300">
            {createdTime}
          </p>
        </div>
        <div className="bg-gray-50 dark:bg-gray-800 rounded p-2">
          <span className="text-gray-400">{t("chatInspector.rounds")}</span>
          <p className="font-medium text-gray-700 dark:text-gray-300">
            {roundCount}
          </p>
        </div>
        <div className="bg-gray-50 dark:bg-gray-800 rounded p-2">
          <span className="text-gray-400">{t("chatInspector.messages")}</span>
          <p className="font-medium text-gray-700 dark:text-gray-300">
            {messageCount}
          </p>
        </div>
        <div className="bg-gray-50 dark:bg-gray-800 rounded p-2">
          <span className="text-gray-400">{t("chatInspector.toolCalls")}</span>
          <p className="font-medium text-gray-700 dark:text-gray-300">
            {toolCallCount}
          </p>
        </div>
        <div className="bg-gray-50 dark:bg-gray-800 rounded p-2">
          <span className="text-gray-400">{t("chatInspector.files")}</span>
          <p className="font-medium text-gray-700 dark:text-gray-300">
            {fileCount}
          </p>
        </div>
        <div className="bg-gray-50 dark:bg-gray-800 rounded p-2">
          <span className="text-gray-400">
            {t("chatInspector.estimatedCost")}
          </span>
          <p className="font-medium text-gray-700 dark:text-gray-300">
            ${estimatedCost.toFixed(4)}
          </p>
        </div>
      </div>
    </div>
  );
}
const SessionStats = React.memo(SessionStatsImpl);

// ─── 主组件 ───────────────────────────────────────

function ContextTab() {
  const { t } = useTranslation();
  const messages = useChatStore((s) => s.messages) ?? EMPTY_CONTEXT_MESSAGES;
  const isStreaming = useChatStore((s) => s.isStreaming);
  const currentSession = useSessionStore((s) => s.currentSession);
  const currentModelName = useModelSwitchStore((s) => s.currentModelName);
  const setActiveTab = useChatInspectorStore((s) => s.setActiveTab);
  const setHighlightedRoundId = useChatInspectorStore(
    (s) => s.setHighlightedRoundId,
  );
  // 2026-12-07（Inspector IA）：用量/窗口/费用与状态条共用同一实现
  const summary = useContextSummary();
  const { contextLength } = summary;

  /**
   * B2（2026-10-30）：轮号统一为**绝对轮号** —— 左侧导航按整会话历史编号，
   * 本面板此前用"已加载内序号"（#1 起）⇒ 同一轮在两侧编号不一致（分页后尤其明显）。
   * 用后端按轮摘要的 `userMsgId → roundIndex` 映射把已加载轮次换成绝对轮号；
   * 拿不到映射（端点失败 / 会话尚未加载）时保持原相对序号，不阻断渲染。
   */
  const remoteRounds = useSessionRoundSummaries(
    currentSession?.id,
    currentSession?.roundCount ?? 0,
  );
  const rounds = useMemo(() => {
    const built = buildRoundSummaries(messages, t);
    if (remoteRounds.length === 0) return built;
    const absById = new Map(
      remoteRounds.map((r) => [r.userMsgId, r.roundIndex]),
    );
    return built.map((r) => {
      const abs = absById.get(r.userMsgId);
      return abs != null ? { ...r, roundIndex: abs } : r;
    });
  }, [messages, t, remoteRounds]);

  // 提取系统提示词（从第一条 system 消息）
  const systemPromptText = useMemo(() => {
    const sysMsg = messages.find((m) => m.role === "system");
    return sysMsg?.content || "";
  }, [messages]);

  const toolCallCount = useMemo(
    () =>
      messages.filter((m) => m.role === "tool" || m.tool_calls?.length).length,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅条数变化时重算，避免流式 chunk 反复全量遍历
    [messages.length],
  );

  // 文件计数与文件面板同源（`sessionFiles`），避免"上下文 0 / 文件面板 5"的口径矛盾
  const sessionFiles = useChatStore((s) => s.sessionFiles);
  const fileCount = sessionFiles.length;

  // 跳转到对应轮次：设置 highlightedRoundId 触发 ChatArea 滚动
  const handleRoundClick = (userMsgId: string) => {
    setHighlightedRoundId(userMsgId);
  };

  // 复制系统提示词
  const handleCopySystemPrompt = () => {
    if (systemPromptText) {
      navigator.clipboard.writeText(systemPromptText).catch(() => {});
    }
  };

  // 前往设置 Tab
  const handleGoToSettings = () => {
    setActiveTab("settings");
  };

  // 空状态
  if (messages.length === 0) {
    const hasModel = currentModelName && currentModelName !== "";
    return (
      <div className="p-3 space-y-4">
        <div className="text-center py-8 text-sm text-gray-500 dark:text-gray-400">
          <p className="mb-2">
            {hasModel
              ? t("chatInspector.startFirstChat")
              : t("chatInspector.selectModelHint")}
          </p>
          <div className="w-full bg-gray-200 dark:bg-gray-700 rounded-full h-2.5">
            <div
              className="bg-blue-500 h-2.5 rounded-full"
              style={{ width: "0%" }}
            />
          </div>
          <p className="mt-1 text-xs">
            0 / {contextLength.toLocaleString()} tokens
          </p>
          {!hasModel && (
            <p className="mt-3 text-xs text-gray-400">
              {t("chatInspector.pressKey")}{" "}
              <kbd className="px-1 py-0.5 text-[10px] bg-gray-100 dark:bg-gray-800 rounded border border-gray-300 dark:border-gray-600">
                Ctrl+M
              </kbd>{" "}
              {t("chatInspector.openModelPanelHint")}
            </p>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="p-3 space-y-4">
      <ContextWindowBar
        used={summary.usedTokens}
        contextLength={summary.contextLength}
        percentage={summary.percentage}
        totalInput={summary.totalInput}
        totalOutput={summary.totalOutput}
        cacheRead={summary.cacheRead}
        severity={summary.severity}
        isStreaming={summary.isStreaming}
        realTimeTokens={summary.realTimeTokens}
      />
      <hr className="border-gray-200 dark:border-gray-700" />

      {/* 2026-12-07（IA）：统计上移，首屏即可看到会话规模与费用 */}
      <SessionStats
        roundCount={currentSession?.roundCount || rounds.length}
        messageCount={currentSession?.messageCount || messages.length}
        toolCallCount={toolCallCount}
        fileCount={fileCount}
        estimatedCost={summary.estimatedCost}
        createdAt={currentSession?.createdAt || new Date().toISOString()}
      />

      {rounds.length > 0 && (
        <>
          <hr className="border-gray-200 dark:border-gray-700" />
          <details className="group">
            <summary className="flex items-center justify-between cursor-pointer text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
              <span>{t("chatInspector.messageSummary")}</span>
              <span className="text-[10px] font-normal normal-case text-gray-400">
                {rounds.length} · {t("chatInspector.clickToJump")}
              </span>
            </summary>
            <div className="mt-2 max-h-64 overflow-y-auto pr-1">
              <MessageSummaryList
                rounds={rounds}
                streaming={isStreaming}
                onRoundClick={handleRoundClick}
              />
            </div>
          </details>
        </>
      )}

      <hr className="border-gray-200 dark:border-gray-700" />
      <details className="group">
        <summary className="flex items-center gap-1 cursor-pointer text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
          <span>{t("chatInspector.systemPrompt")}</span>
          <span className="text-[10px] font-normal normal-case text-gray-400">
            {t("chatInspector.readOnly")}
          </span>
        </summary>
        <div className="mt-2 space-y-1.5">
          <div className="bg-gray-50 dark:bg-gray-800 rounded-lg p-2.5">
            <p className="text-xs text-gray-600 dark:text-gray-400 line-clamp-3 whitespace-pre-wrap">
              {systemPromptText || t("chatInspector.noSystemPrompt")}
            </p>
          </div>
          <div className="flex gap-2">
            {systemPromptText && (
              <button
                onClick={handleCopySystemPrompt}
                className="text-xs text-gray-500 hover:text-blue-500 dark:text-gray-400 dark:hover:text-blue-400 transition-colors"
                title={t("chatInspector.copySystemPrompt")}
              >
                {t("common.copy")}
              </button>
            )}
            <button
              onClick={handleGoToSettings}
              className="text-xs text-blue-500 hover:text-blue-600 dark:text-blue-400 underline transition-colors"
            >
              {t("chatInspector.goEditSettings")}
            </button>
          </div>
        </div>
      </details>
    </div>
  );
}

export default React.memo(ContextTab);
