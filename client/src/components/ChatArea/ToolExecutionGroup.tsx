import { useState, useRef, useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { MessageBlock } from "../../types";
import ToolCallGroup from "./ToolCallGroup";
import MarkdownRenderer from "./MarkdownRenderer";
import { useChatStore } from "../../stores/chat";
import {
  getToolDisplayName,
  getToolHumanSummary,
} from "../../utils/toolHumanSummary";
import GroupStatusLine from "./GroupStatusLine";
// 2026-11-17：`resolvedApprovalInboxIds` —— 审批已落定（已处理/已过期）的调用不再计入「等待审批」
import {
  getToolResultFull,
  resolvedApprovalInboxIds,
} from "../../stores/chat/chat-message-shared";
// 2026-11-24（批次 4 / B3）：工具结果态**单一派生**（组头/工具卡/行内/日志面板同源）
import {
  deriveGroupOutcome,
  deriveToolOutcome,
} from "../../stores/chat/toolOutcome";
import { createLogger } from "@/utils/logger";
// 2026-11-24（前端任务面板治理 · 批次 1）：过程组语义统计（编辑/读取/搜索/命令）
import {
  hasProcessStats,
  summarizeProcessTools,
} from "../../utils/processStats";

const logger = createLogger("components:toolExecutionGroup");

interface ToolExecutionGroupProps {
  blocks: MessageBlock[];
  /**
   * 所属消息是否仍在流式生成。
   *
   * 2026-11-24（用户反馈）：过程组只要**还在执行**，就不能显示 ✅/❌ 终态图标；
   * 同时作为工具态派生的 `isStreaming` 兜底（历史/消息级 `tool_call` 块不带该字段）。
   */
  isStreaming?: boolean;
  /**
   * 初始展开（2026-12-02）：由「查看过程」入口点开时传 `true`，
   * 保证**一次点击**就能看到工具行，而不是只恢复一张折叠卡片。
   */
  defaultExpanded?: boolean;
}

/**
 * 思考行 —— 阶段树里的一个节点。
 *
 * 2026-11-24（用户反馈：以正文为准，思考与工具调用合并进树）：
 * 思考块原先是独立卡片（每条一行标题），与工具组头交替出现把阶段切碎。
 * 现在作为树中一行：默认只显示标题 + 首行摘要，点击展开完整思考内容。
 */
function ThinkingRow({
  content,
  isStreaming,
}: {
  content: string;
  isStreaming?: boolean;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const preview = useMemo(() => {
    const firstLine =
      content
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0) ?? "";
    return firstLine.length > 80 ? `${firstLine.slice(0, 80)}…` : firstLine;
  }, [content]);

  return (
    <div className="min-w-0">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        className="flex w-full items-center gap-1 text-left text-[11px] leading-relaxed text-gray-600 dark:text-[#a9b1d6] hover:text-gray-800 dark:hover:text-gray-200"
      >
        <span className="shrink-0">💭</span>
        <span className="shrink-0 font-medium text-amber-700 dark:text-[#c0b88a]">
          {isStreaming ? t("chat.thinking") : t("chat.thoughtProcess")}
        </span>
        {preview && (
          <span className="min-w-0 flex-1 truncate text-gray-400 dark:text-gray-500">
            {preview}
          </span>
        )}
        <span className="ml-auto shrink-0 text-[9px] opacity-60">
          {expanded ? "▲" : "▼"}
        </span>
      </button>
      {expanded && (
        <pre className="mt-0.5 mb-1 max-h-[240px] overflow-y-auto whitespace-pre-wrap break-words rounded bg-gray-100 dark:bg-black/15 p-1.5 text-[10px] leading-relaxed text-gray-700 dark:text-[#c0b88a]">
          {content}
        </pre>
      )}
    </div>
  );
}

function ToolExecutionGroup({
  blocks,
  isStreaming,
  defaultExpanded,
}: ToolExecutionGroupProps) {
  const { t } = useTranslation();
  // P0-5 修复：精准 selector 订阅，避免每个 chunk 触发工具卡片重渲染
  const readFileToPreview = useChatStore((s) => s.readFileToPreview);
  /** 2026-11-17：已处理/已过期审批的 inboxId（按数组引用缓存，全组只算一次） */
  const messages = useChatStore((s) => s.messages);
  const resolvedApprovalIds = resolvedApprovalInboxIds(messages);

  /**
   * 2026-11-24（批次 1）：把**消息级流式**作为块级 `isStreaming` 的兜底。
   *
   * 历史加载 / 消息级 `tool_call` 的块不带 `isStreaming` ⇒ 原派生会把"仍在跑"判成
   * `interrupted`，再叠加同组失败态就误显示 ❌。这里统一补齐，不改变显式 `false`。
   */
  const effectiveBlocks = useMemo(
    () =>
      isStreaming === undefined
        ? blocks
        : blocks.map((b) =>
            b.isStreaming === undefined ? { ...b, isStreaming } : b,
          ),
    [blocks, isStreaming],
  );

  /** P0-5 日志：流式状态切换边界（流式中工具卡片渲染频率监控，每 complete→streaming 边沿记录） */
  const isGroupStreaming = useMemo(
    () => effectiveBlocks.some((b) => b.isStreaming),
    [effectiveBlocks],
  );
  const prevGroupStreamingRef = useRef(isGroupStreaming);
  useEffect(() => {
    if (prevGroupStreamingRef.current !== isGroupStreaming) {
      prevGroupStreamingRef.current = isGroupStreaming;
      logger.debug("[P0-5:ToolGroup] isStreaming 切换", {
        isGroupStreaming,
        blockCount: blocks.length,
        toolCallCount: blocks.filter((b) => b.type === "tool_call").length,
      });
    }
  }, [isGroupStreaming, blocks]);
  const [collapsed, setCollapsed] = useState(
    defaultExpanded === true ? false : !isGroupStreaming,
  );
  const prevStreaming = useRef(false);

  useEffect(() => {
    const wasStreaming = prevStreaming.current;
    prevStreaming.current = isGroupStreaming;

    if (wasStreaming && !isGroupStreaming && defaultExpanded !== true) {
      setCollapsed(true);
    }
  }, [isGroupStreaming, defaultExpanded]);

  const toolName = useMemo(() => {
    for (const block of blocks) {
      if (block.type === "tool_call" && block.toolCall?.name) {
        return getToolDisplayName(block.toolCall.name);
      }
    }
    return t("chat.toolExecution");
  }, [blocks, t]);

  /**
   * 2026-11-24（批次 4 / B3）：组头状态由**单一派生**给出。
   *
   * 原实现三套判据（`resolveGroupStatus` / `isUnresolvedPending` / `hasUnfinishedCalls`；
   * `resolveGroupStatus` 已于 2026-11-24 随死代码清理删除）
   * ⇒ 同一调用在组头与工具卡可得出不同结论。现统一走 `deriveGroupOutcome`：
   * 审批已落定 / 无终态 ⇒ `interrupted`（按「已中断」如实展示，不谎报完成或执行中）。
   */
  const status = useMemo(() => {
    const raw = deriveGroupOutcome(effectiveBlocks, {
      resolvedInboxIds: resolvedApprovalIds,
    });
    // 展示层词汇：running / empty ⇒ executing（与既有 statusConfig 默认分支一致）
    return raw === "running" || raw === "empty" ? "executing" : raw;
  }, [effectiveBlocks, resolvedApprovalIds]);

  /**
   * 2026-11-24（批次 1）：只要**仍在执行**（块流式或聚合态 = running），图标一律是进行中脉冲。
   * 禁止在运行中显示 ✅/❌/⏸（用户反馈：执行中的过程组出现已完成/失败图标）。
   */
  const showRunningIcon = isGroupStreaming || status === "executing";

  const statusConfig = useMemo(() => {
    switch (status) {
      case "completed":
        return {
          icon: "\u{2705}",
          label: t("chat.completed"),
          color: "#9ece6a",
        };
      case "pending_approval":
        return {
          icon: "\u{23F3}",
          label: t("chat.pendingApproval"),
          color: "#e6c384",
        };
      case "failed":
        return { icon: "\u{274C}", label: t("chat.failed"), color: "#f7768e" };
      case "not_success":
        // 2026-12-02：`not_found` / 拦截 / 环境不可用等（isError=false）——⚠️ 与 ✅ 区分
        return {
          icon: "\u{26A0}\u{FE0F}",
          label: t("chat.notSuccess", "未成功"),
          color: "#e6c384",
        };
      case "interrupted":
        // 2026-11-24：审批已落定但调用没有终态结果 ⇒ 不再谎报「已完成 / 执行中」
        return {
          icon: "\u{23F8}",
          label: t("chat.interrupted", "已中断"),
          color: "#e6c384",
        };
      default:
        return {
          icon: "\u{23F3}",
          label: t("chat.executing"),
          color: "#e6c384",
        };
    }
  }, [status, t]);

  /** 从 tool_call 块提取人话摘要 */
  const summaryText = useMemo(() => {
    for (const block of blocks) {
      if (block.type === "tool_call" && block.toolCall) {
        return getToolHumanSummary(block.toolCall);
      }
    }
    return "";
  }, [blocks]);

  /**
   * 从失败的工具调用中提取错误信息。
   *
   * T-⑥04（2026-10-02）：原实现只读 `block.toolCall.result`，但历史加载路径
   * 刻意不把结果内联进 block（`chat-message-set-messages.ts` 只写入 LRU 缓存，
   * 见 `ToolCall._hasFullResult` 注释），导致回放会话里失败工具卡只剩
   * "状态图标 + 工具名"（导出件中的 `❌ 文件搜索`）。改为按既有契约逐级取数：
   * ① 结构化 `ToolCall.error` → ② block 内联 result → ③ 结果缓存。
   */
  const errorMessage = useMemo(() => {
    for (const block of blocks) {
      if (block.type !== "tool_call" || !block.toolCall) continue;
      const toolCall = block.toolCall;
      if (toolCall.status !== "failed") continue;

      if (toolCall.error) {
        return toolCall.error.slice(0, 100);
      }

      const result = toolCall.result;
      if (
        result &&
        typeof result === "object" &&
        "error" in (result as Record<string, unknown>)
      ) {
        const err = (result as Record<string, unknown>).error;
        return String(err).slice(0, 100);
      }
      if (typeof result === "string" && result) {
        return result.slice(0, 100);
      }

      const cached = getToolResultFull(toolCall.id);
      if (cached) {
        return cached.slice(0, 100);
      }
    }
    return null;
  }, [blocks]);

  /** 聚合统计：对同组工具调用进行计数，折叠态展示凝练总结（"已执行 N 个工具调用"） */
  const aggregateStats = useMemo(() => {
    const toolCalls = effectiveBlocks.filter(
      (b) => b.type === "tool_call" && b.toolCall,
    );
    // 关键修复（2026-08-23）：阈值从 3 降到 2 —— 2 个及以上工具调用
    // 就在折叠态展示"已执行 N 个工具调用"总结，展开才看明细，
    // 避免"执行2个工具调用"标题下堆积一堆工具过程输出（用户反馈视觉混乱）。
    if (toolCalls.length < 2) return null;

    // 按工具名称分组
    const groups = new Map<
      string,
      {
        total: number;
        completed: number;
        running: number;
        failed: number;
        pending: number;
        notSuccess: number;
      }
    >();
    for (const b of toolCalls) {
      const name = b.toolCall?.name || "unknown";
      if (!groups.has(name)) {
        groups.set(name, {
          total: 0,
          completed: 0,
          running: 0,
          failed: 0,
          pending: 0,
          notSuccess: 0,
        });
      }
      const stat = groups.get(name)!;
      stat.total++;
      // 2026-11-24（批次 4 / B3）：与组头/工具卡同一派生（待审批不算完成，
      // 无终态计入 interrupted —— 既不谎报完成，也不谎报执行中）
      const outcome = deriveToolOutcome(b.toolCall, {
        isStreaming: b.isStreaming,
        resolvedInboxIds: resolvedApprovalIds,
      });
      if (outcome === "pending_approval") stat.pending++;
      else if (outcome === "completed") stat.completed++;
      else if (outcome === "running") stat.running++;
      else if (outcome === "failed") stat.failed++;
      else if (outcome === "not_success") stat.notSuccess++;
    }

    // 汇总总调用数与失败数（不局限于单一工具类型）
    let total = 0;
    let completed = 0;
    let running = 0;
    let failed = 0;
    let pending = 0;
    let notSuccess = 0;
    for (const stat of groups.values()) {
      total += stat.total;
      completed += stat.completed;
      running += stat.running;
      failed += stat.failed;
      pending += stat.pending;
      notSuccess += stat.notSuccess;
    }

    return {
      total,
      completed,
      running,
      failed,
      pending,
      // 2026-12-02：有归因但非硬失败（not_found 等）——不谎报完成，也不谎报失败
      notSuccess,
      // 2026-11-24：既非完成/失败，也非运行/待审批 ⇒ 这些调用其实没有终态
      // （审批已落定后后端未再写结果），不能计入完成率，也不能谎报"执行中"
      interrupted: total - completed - failed - running - pending - notSuccess,
      allDone: completed + failed + notSuccess === total && pending === 0,
    };
  }, [effectiveBlocks, resolvedApprovalIds]);

  /** P1-6 修复：status 块按 toolCallId 去重（消除 CS02 正则解析） */
  const filteredBlocks = useMemo(() => {
    return effectiveBlocks.filter((block, idx) => {
      if (block.type !== "status") return true;
      if (idx === 0) return true;

      const prev = effectiveBlocks[idx - 1];
      if (prev?.type === "status") {
        // P1-6：优先按 toolCallId 去重（数据模型已有字段）
        const prevToolId = prev.toolCallId;
        const currToolId = block.toolCallId;
        if (prevToolId && currToolId && prevToolId === currToolId) {
          return false;
        }
        // Fallback：无 toolCallId 时仍用正则（标记 TODO: CS05-ROOTFIX）
        if (!prevToolId && !currToolId) {
          const prevTool = prev.content.match(
            /(?:Running tool|Tool) (.+?)(?:\.\.\.| completed)/,
          );
          const currTool = block.content.match(
            /(?:Running tool|Tool) (.+?)(?:\.\.\.| completed)/,
          );
          if (prevTool && currTool && prevTool[1] === currTool[1]) {
            return false;
          }
        }
      }

      return true;
    });
  }, [effectiveBlocks]);

  /** 阶段内的思考块与工具调用数 */
  const thinkingBlocks = useMemo(
    () => filteredBlocks.filter((b) => b.type === "thinking" && b.content),
    [filteredBlocks],
  );
  const hasThinking = thinkingBlocks.length > 0;
  const toolCallCount = useMemo(
    () =>
      filteredBlocks.filter((b) => b.type === "tool_call" && b.toolCall).length,
    [filteredBlocks],
  );

  /**
   * 2026-11-24（前端任务面板治理 · 批次 1）：组头语义统计。
   *
   * 用户要的是"做了什么"（编辑/读取/搜索/命令），而不是"N 步 / N 个工具调用 / N 次思考"。
   */
  const processStats = useMemo(
    () =>
      summarizeProcessTools(
        filteredBlocks
          .filter((b) => b.type === "tool_call" && b.toolCall)
          .map((b) => b.toolCall),
      ),
    [filteredBlocks],
  );
  const showProcessStats = hasProcessStats(processStats);

  /** 语义统计展示片段（零值段省略；顺序 = 编辑 → 读取 → 搜索 → 命令） */
  const statSegments = useMemo(() => {
    const items: string[] = [];
    if (processStats.editedFiles > 0) {
      items.push(
        t("chat.processStatsEditedFiles", {
          count: processStats.editedFiles,
          defaultValue: "编辑 {{count}} 个文件",
        }),
      );
    }
    if (processStats.readFiles > 0) {
      items.push(
        t("chat.processStatsReadFiles", {
          count: processStats.readFiles,
          defaultValue: "读取 {{count}} 个文件",
        }),
      );
    }
    if (processStats.searches > 0) {
      items.push(
        t("chat.processStatsSearches", {
          count: processStats.searches,
          defaultValue: "搜索 {{count}} 次",
        }),
      );
    }
    if (processStats.commands > 0) {
      items.push(
        t("chat.processStatsCommands", {
          count: processStats.commands,
          defaultValue: "执行 {{count}} 条命令",
        }),
      );
    }
    return items;
  }, [processStats, t]);

  return (
    <div className="border border-gray-400/20 rounded-[10px] overflow-hidden mb-1">
      <button
        onClick={() => setCollapsed(!collapsed)}
        className="flex items-center gap-1.5 px-2.5 py-1 bg-gray-400/[0.05] w-full cursor-pointer text-gray-600 dark:text-[#a9b1d6] text-[12px] text-left"
      >
        {/* 状态图标：仍在执行 ⇒ 一律进行中脉冲（不在运行中显示 ✅/❌/⏸） */}
        <span className="text-sm shrink-0 flex items-center">
          {showRunningIcon ? (
            <span className="inline-block w-2.5 h-2.5 rounded-full bg-amber-300 animate-pulse" />
          ) : (
            statusConfig.icon
          )}
        </span>

        {/* 组头文案：过程态/聚合态优先展示**语义统计**（编辑/读取/搜索/命令）；单工具态保留工具名 + 摘要 */}
        <span className="font-semibold text-gray-800 dark:text-gray-200 shrink overflow-hidden text-ellipsis whitespace-nowrap min-w-0">
          {hasThinking || aggregateStats ? (
            <>
              {t("chat.processStageLabel", { defaultValue: "过程" })}
              <span className="font-normal text-xs text-gray-400 ml-1">
                {showProcessStats ? (
                  <> · {statSegments.join(" · ")}</>
                ) : (
                  <>
                    {hasThinking && (
                      <>
                        {" · "}
                        {t("chat.progress.thinking", {
                          count: thinkingBlocks.length,
                          defaultValue: "{{count}} 次思考",
                        })}
                      </>
                    )}
                    {toolCallCount > 0 && (
                      <>
                        {" · "}
                        {t("chat.toolCallsCount", {
                          count: toolCallCount,
                          defaultValue: "{{count}} 个工具调用",
                        })}
                      </>
                    )}
                  </>
                )}
                {aggregateStats?.failed ? (
                  <span className="text-red-500 dark:text-red-400 ml-1">
                    ({aggregateStats.failed} {t("chat.failed")})
                  </span>
                ) : null}
                {aggregateStats?.notSuccess ? (
                  <span className="text-amber-600 dark:text-amber-400 ml-1">
                    ({aggregateStats.notSuccess}{" "}
                    {t("chat.notSuccess", "未成功")})
                  </span>
                ) : null}
                {aggregateStats && !aggregateStats.allDone && (
                  <span className="text-amber-600 dark:text-amber-400/80 ml-1">
                    {status === "pending_approval" || aggregateStats.pending > 0
                      ? t("chat.pendingApproval")
                      : aggregateStats.running > 0
                        ? t("chat.executing", "执行中")
                        : aggregateStats.interrupted > 0
                          ? t("chat.interrupted", "已中断")
                          : t("chat.executing", "执行中")}
                  </span>
                )}
              </span>
            </>
          ) : (
            <>
              {toolName}
              {summaryText && (
                <span className="font-normal text-xs text-gray-500/60">
                  {" "}
                  — {summaryText}
                </span>
              )}
            </>
          )}
        </span>

        {/* J-2.2: 审批等待态琥珀色徽标（分组折叠态也可见，区别于失败红） */}
        {status === "pending_approval" && (
          <span className="shrink-0 rounded bg-amber-400/20 px-1.5 py-0.5 text-[10px] text-amber-300">
            ⏳ {t("chat.pendingApproval")}
          </span>
        )}

        {/* 错误信息 */}
        {status === "failed" && errorMessage && (
          <span className="text-[11px] text-red-500 dark:text-red-400 truncate max-w-[200px] shrink">
            {errorMessage}
          </span>
        )}

        {/* 展开/折叠箭头 */}
        <span className="text-[10px] shrink-0">
          {collapsed ? "\u25B6" : "\u25BC"}
        </span>
      </button>

      {!collapsed && (
        <div className="border-t border-gray-400/[0.1] px-2 py-1.5">
          {/* 2026-11-24：多级树 —— 组（本行）→ 每条工具调用（可逐行展开）→ 参数/结果。
              取消原来的"展开详情"中间层（两个折叠按钮叠在一起，用户要点两次）。 */}
          <div className="mb-1 flex items-center justify-between px-1 text-[10px] text-gray-500 dark:text-gray-400">
            <span>
              {t("chat.toolTreeHint", { count: filteredBlocks.length })}
            </span>
            <span className="hidden sm:inline">
              {t("chat.toolTreeHintAction")}
            </span>
          </div>
          <div className="flex flex-col gap-0.5">
            {/* 树形缩进导轨：左侧竖线 + 每个节点圆点（运行中/失败按状态着色） */}
            {filteredBlocks.map((block, idx) => {
              // P1-5 修复：孤立 tool_call 结果块（无配对 tool_call 但有 content）
              // 显示为独立结果卡片
              // 注：MessageBlock 无 tool_result 类型，用 content 非空但 toolCall 缺失判断孤立结果
              if (
                block.type === "tool_call" &&
                !block.toolCall &&
                block.content
              ) {
                logger.warn("[P1-5] 孤立 tool_call 结果块（无配对调用）", {
                  blockId: block.id,
                  contentLength: block.content?.length ?? 0,
                });
                return (
                  <div
                    key={block.id}
                    className="border border-amber-400/30 rounded-[8px] p-2 bg-amber-400/[0.05]"
                  >
                    <div className="text-[11px] text-amber-600 dark:text-amber-300 mb-1">
                      ⚠️{" "}
                      {t("chat.orphanToolResult", "孤立工具结果（未配对调用）")}
                    </div>
                    <MarkdownRenderer
                      content={block.content}
                      isStreaming={block.isStreaming}
                      onPreviewFile={readFileToPreview}
                    />
                  </div>
                );
              }

              const isLast = idx === filteredBlocks.length - 1;
              const blockStatus =
                block.type === "tool_call" && block.toolCall?.status
                  ? block.toolCall.status
                  : null;
              const railColor =
                blockStatus === "running"
                  ? "bg-blue-400"
                  : blockStatus === "failed"
                    ? "bg-red-400"
                    : block.type === "thinking" && block.isStreaming
                      ? "bg-amber-400"
                      : "bg-gray-300 dark:bg-gray-600";

              return (
                <div key={block.id} className="flex gap-1.5">
                  {/* 树形导轨：竖线贯穿到子树底部；末端节点收短 */}
                  <div className="flex flex-col items-center w-3 shrink-0 pt-1">
                    <div
                      className={`w-1.5 h-1.5 rounded-full shrink-0 ${railColor} ${blockStatus === "running" ? "animate-pulse" : ""}`}
                    />
                    <div
                      className={`w-px flex-1 min-h-[10px] ${railColor} ${isLast ? "opacity-30" : "opacity-70"}`}
                    />
                  </div>
                  {/* 内容 */}
                  <div className="flex-1 min-w-0 pb-0.5">
                    {block.type === "tool_call" && block.toolCall ? (
                      <ToolCallGroup
                        toolCall={block.toolCall}
                        isStreaming={block.isStreaming}
                        variant="inline"
                      />
                    ) : block.type === "thinking" ? (
                      <ThinkingRow
                        content={block.content}
                        isStreaming={block.isStreaming}
                      />
                    ) : block.type === "status" ? (
                      <GroupStatusLine
                        content={block.content}
                        isStreaming={block.isStreaming}
                        status={block.status}
                      />
                    ) : (
                      <MarkdownRenderer
                        content={block.content}
                        isStreaming={block.isStreaming}
                        onPreviewFile={readFileToPreview}
                      />
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

export default ToolExecutionGroup;
