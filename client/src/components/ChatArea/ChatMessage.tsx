import React, {
  memo,
  useState,
  Suspense,
  useMemo,
  useRef,
  useEffect,
  useLayoutEffect,
} from "react";
import { handleClientError } from "../../utils/handleError";
import { toastSuccess } from "../../stores/toastStore";
import { createLogger } from "@/utils/logger";
import { useTimedToast } from "../../hooks/useTimedToast";

const logger = createLogger("components:chatMessage");
import { useTranslation } from "react-i18next";
import type { Message, MessageBlock } from "../../types";
import ProcessGroupGate from "./ProcessGroupGate";
import WatermarkTag from "./WatermarkTag";
import { useVirtualScroll } from "./VirtualScrollContext";
import ToolResultMessage from "./ToolResultMessage";
import ToolResultGroup from "./ToolResultGroup";
import { readGroupedToolResults } from "../../utils/groupedToolResults";
import BlockRenderer from "./BlockRenderer";
import EarlierBlocksControl from "./EarlierBlocksControl";
import { isMediaDisplayToolName } from "../../utils/toolHumanSummary";
// 2026-12-07：协议边界消息的展示分类外移（守 lint:size 的 2000 行上限）
import {
  isCompactionSummaryMessage,
  isSnipBoundaryMessage,
  stripSnipBoundaryTags,
} from "../../utils/messageBoundaryTags";
import CompactionSummaryBubble from "./CompactionSummaryBubble";
import { getBodyContent, hashString } from "./chatMessageText";
// 2026-12-08：过程旁白折叠判据外移（守 lint:size 的 2000 行上限）
import * as msgFold from "@/utils/chatMessageFold";
// P0-4（2026-11-05）：后台任务消息标记（与导出侧共用同一读取实现）
import { readTaskMessageTag } from "../../utils/taskMessageTag";
// P0-5（2026-11-05）：终止原因 → 可见提示（未知原因兜底，不再静默）
import { getTerminationNotice } from "../../utils/terminationNotice";
import { unwrapJsonDataPayload } from "../../utils/jsonPayloadText";
import { splitDiagnosticText } from "../../utils/diagnosticText";
import { knowledgeService } from "../../services/knowledgeService";
import { useConfigStore } from "../../stores/configStore";
import {
  useChatStore,
  hasMeaningfulContentBlocks,
  ensureTextBlockFromContent,
} from "../../stores/chat";
import { useShallow } from "zustand/shallow";
import {
  dedupeToolCallBlocks,
  isApprovalExpiredTurn,
  isAwaitingApprovalTurn,
} from "../../stores/chat/chat-message-shared";
import { useSessionStore } from "../../stores/sessionStore";
import { useRootStore } from "../../stores/root-store";
import { sessionService } from "../../services/sessionService";
import { toastError } from "../../stores/toastStore";
import { saveArtifact } from "../../services/projectArtifactService";
import { exportMessageAsFormat } from "../../utils/exportMessage";
import { insertComposerText } from "../../lib/composerBridge";
import { formatSessionSelectionQuote } from "../../utils/sessionQuote";
import { buildSideChatParentQuote } from "../../utils/sideChatParentQuote";
import { executeSideChatSelectionCommand } from "../../utils/sideChatCommand";
import { currentLocale } from "../../utils/format";

const SaveKnowledgeModal = React.lazy(() => import("./SaveKnowledgeModal"));
// 2026-08-24 中断提示链路：中断提示文案常量（3.4）
// P2-1（2026-09-27）：改为 i18n 键的**中文兜底默认值**，渲染处经 t() 取当前语言
const INTERRUPTED_HINT_INTERRUPTED =
  "⚠️ **该回复已中断（任务被中止），未继续完成。** 下方为中断前已生成的内容。";
const INTERRUPTED_HINT_GENERATION =
  "⚠️ **该回复生成中断，未完成最终输出。** 下方「💭 思考过程」标签中保留了模型当时的推理草稿，可点击展开查看。";
// P0-5（2026-11-05）：主循环终止原因 → 提示文案抽到 `utils/terminationNotice`
// （原为文件内 Record：缺键即静默无提示，后端新增原因时用户只听到"结束提示音"）。
// 现由该模块统一兜底未知原因，并被测试锁住覆盖面。

interface ChatMessageProps {
  message: Message;
  isStreaming?: boolean;
  hasReplies?: boolean;
  sessionUsage?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    estimatedCostUsd?: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
  };
  onReply?: (message: Message) => void;
  /**
   * RC-4（2026-12-07）：会话是否已空闲（无在跑回合）。
   * 由 ChatArea 依据 `useWaitState` 会话级信号统一给出；缺省时回退消息级判定。
   */
  turnEnded?: boolean;
}

/**
 * 从消息的 blocks 中提取完整文本内容（用于复制等操作）
 * 包含 text 块、thinking 块、tool_call 结果等所有可见文本
 */
function getFullContent(
  message: Message,
  labels: {
    thoughtProcess: string;
    toolCall: string;
    parameters: string;
    result: string;
  },
): string {
  const parts: string[] = [];

  if (message.content) {
    parts.push(message.content);
  }

  if (message.blocks && message.blocks.length > 0) {
    // 相邻 thinking 块先合并再 push（防御性：即使 blocks 有多个相邻 thinking——
    // 比如旧流式版本、回放迁移数据等——也只渲染一条 💭 [思考中]，避免重复标签和逐词换行）
    let thinkingBuffer: string[] = [];
    const flushThinking = (): void => {
      if (thinkingBuffer.length === 0) return;
      const merged = thinkingBuffer.join("");
      thinkingBuffer = [];
      if (!merged.trim()) return;
      parts.push(
        `> 💭 ${labels.thoughtProcess}\n> ${merged.replace(/\n/g, "\n> ")}`,
      );
    };
    // 相邻 text 块也合并（流式 text 是逐 token delta，绝不允许逐 token 分段换行）
    let textBuffer: string[] = [];
    const flushText = (): void => {
      if (textBuffer.length === 0) return;
      const merged = textBuffer.join("");
      textBuffer = [];
      if (!merged) return;
      // 去重：message.content 已包含完整正文时跳过（避免重复渲染）
      if (message.content && message.content.includes(merged)) return;
      parts.push(merged);
    };
    for (const block of message.blocks) {
      if (block.type === "text" && block.content) {
        flushThinking();
        textBuffer.push(block.content);
      } else if (block.type === "thinking" && block.content) {
        flushText();
        // thinking 块合并 + stripStructuralTags（去除 <response>/<think> 等结构标签碎片）
        thinkingBuffer.push(block.content);
      } else if (block.type === "tool_call" && block.toolCall) {
        flushText();
        flushThinking();
        const tc = block.toolCall;
        const argsStr = tc.arguments
          ? JSON.stringify(tc.arguments, null, 2)
          : "";
        const resultStr = tc.result
          ? typeof tc.result === "string"
            ? tc.result
            : JSON.stringify(tc.result, null, 2)
          : "";
        if (argsStr || resultStr) {
          const lines = [`**${labels.toolCall}${tc.name}**`];
          if (argsStr)
            lines.push(`${labels.parameters}\n\`\`\`json\n${argsStr}\n\`\`\``);
          // B-A2 修复：复制纯文本时工具结果不再截断（原 .slice(0,500) 导致复制内容不完整）
          if (resultStr) lines.push(`${labels.result}\n${resultStr}`);
          parts.push(lines.join("\n\n"));
        }
      }
    }
    flushText();
    flushThinking();
  }

  return parts.join("\n\n").trim();
}

/**
 * ChatMessage 的 memo 比较器：仅在消息实际内容变化时重渲染
 * 避免流式传输中无关消息（已完成的历史消息）被频繁刷新
 */
const ChatMessageMemo = memo(
  function ChatMessage({
    message,
    isStreaming,
    hasReplies,
    sessionUsage,
    onReply,
    turnEnded,
  }: ChatMessageProps) {
    const { t } = useTranslation();
    const setEditTarget = useChatStore((s) => s.setEditTarget);
    const setReplyMessage = useChatStore((s) => s.setReplyMessage);
    const regenerateMessage = useChatStore((s) => s.regenerateMessage);
    const retryFromError = useChatStore((s) => s.retryFromError);
    const continueGeneration = useChatStore((s) => s.continueGeneration);
    const deleteMessage = useChatStore((s) => s.deleteMessage);
    const rollbackToMessage = useChatStore((s) => s.rollbackToMessage);
    const restoreRollback = useChatStore((s) => s.restoreRollback);
    const storeIsStreaming = useChatStore((s) => s.isStreaming);
    // P0-5 修复：精准订阅 replyTarget，避免 messages 数组引用每 chunk 变化导致该消息重渲染
    const replyTarget = useChatStore((s) =>
      message.replyToId
        ? (s.messages.find((m) => m.id === message.replyToId) ?? null)
        : null,
    );
    /** P1-1：虚拟滚动 context（用于 reply 跳转） */
    const virtualScroll = useVirtualScroll();

    /** P0-5 日志：replyTarget 引用变化边界（仅 reply 消息会触发，用于排查 selector 是否精准） */
    const prevReplyTargetRef = useRef(replyTarget);
    useEffect(() => {
      if (prevReplyTargetRef.current !== replyTarget) {
        prevReplyTargetRef.current = replyTarget;
        logger.debug("[P0-5:ChatMessage] replyTarget 变化", {
          messageId: message.id,
          replyToId: message.replyToId,
          targetFound: !!replyTarget,
          targetRole: replyTarget?.role,
        });
      }
    }, [replyTarget, message.id, message.replyToId]);
    const currentSession = useSessionStore((s) => s.currentSession);
    const remainingRollbacks =
      5 - ((currentSession?.metadata?.rollbackCount as number) ?? 0);
    const createSession = useSessionStore((s) => s.createSession);
    const switchSession = useSessionStore((s) => s.switchSession);
    const projectId = useRootStore((s) => s.moduleContext.projectId);
    const [showSaveModal, setShowSaveModal] = useState(false);
    const [branching, setBranching] = useState(false);
    const [quotingToParent, setQuotingToParent] = useState(false);
    const [selectionSideChatBusy, setSelectionSideChatBusy] = useState(false);
    const sideChatParentId =
      currentSession?.sideChat === true
        ? currentSession.parentSessionId
        : undefined;
    const [menuOpen, setMenuOpen] = useState(false);
    // P2-5：⋯ 菜单键盘可达（Esc 关闭并归还焦点 / ↑↓ 在菜单项间移动）
    const menuRef = useRef<HTMLDivElement>(null);
    const menuButtonRef = useRef<HTMLButtonElement>(null);
    const handleMenuKeyDown = (e: React.KeyboardEvent) => {
      if (e.key === "Escape" && menuOpen) {
        e.stopPropagation();
        setMenuOpen(false);
        menuButtonRef.current?.focus();
        return;
      }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      if (!menuOpen) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setMenuOpen(true);
          setTimeout(() => {
            menuRef.current
              ?.querySelector<HTMLButtonElement>("button")
              ?.focus();
          }, 0);
        }
        return;
      }
      const items = Array.from(
        menuRef.current?.querySelectorAll<HTMLButtonElement>("button") ?? [],
      );
      if (items.length === 0) return;
      e.preventDefault();
      const current = items.findIndex((b) => b === document.activeElement);
      const delta = e.key === "ArrowDown" ? 1 : -1;
      const next =
        current < 0 ? 0 : (current + delta + items.length) % items.length;
      items[next].focus();
    };
    // 原 onBlur 挂在触发按钮上 ⇒ 焦点一移入菜单项菜单就被关闭；改挂整个菜单区域
    const handleMenuBlur = (e: React.FocusEvent<HTMLDivElement>) => {
      if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
      setTimeout(() => setMenuOpen(false), 150);
    };
    const [confirmAction, setConfirmAction] = useState<
      "delete" | "rollback" | null
    >(null);
    // P2-10 修复：setTimeout 统一 cleanup，使用 useTimedToast hook
    const [copyToast, showCopyToast] = useTimedToast<"copied" | "failed">(
      null,
      2000,
    );
    const [captureToast, showCaptureToast] = useTimedToast<boolean>(null, 2000);
    // U-06-6（2026-10-19）：沉淀失败不再静默 —— 失败态独立 toast
    const [captureError, showCaptureError] = useTimedToast<boolean>(null, 2500);
    const [showUndo, showUndoToast, hideUndoToast] = useTimedToast<boolean>(
      null,
      3000,
    );
    const [undoWarning, showUndoWarning] = useTimedToast<string>(null, 8000);
    /** 移动端长按/右键菜单 */
    const [contextMenu, setContextMenu] = useState<{
      x: number;
      y: number;
    } | null>(null);
    // 菜单定位（按实际尺寸钳制到视口，避免固定假设尺寸导致靠右/靠下溢出或错位）
    const contextMenuRef = useRef<HTMLDivElement>(null);
    const [menuPos, setMenuPos] = useState({ left: 0, top: 0 });
    useLayoutEffect(() => {
      if (!contextMenu || !contextMenuRef.current) return;
      const rect = contextMenuRef.current.getBoundingClientRect();
      const margin = 8;
      const maxLeft = window.innerWidth - rect.width - margin;
      const maxTop = window.innerHeight - rect.height - margin;
      setMenuPos({
        left: Math.max(margin, Math.min(contextMenu.x, maxLeft)),
        top: Math.max(margin, Math.min(contextMenu.y, maxTop)),
      });
    }, [contextMenu]);
    const configTheme = useConfigStore((s) => s.config.theme);
    const isDark = configTheme === "dark";
    const isUser = message.role === "user";
    const isTool = message.role === "tool";
    /**
     * 2026-12-06：Tier2 裁剪提示虽以 `user` 角色注入模型，但**不是用户发言**。
     * 不得按用户气泡右对齐，也不得给"编辑/删除/回复"等用户消息操作。
     */
    const isSnipBoundary = isSnipBoundaryMessage(message);
    /**
     * 2026-12-11（真机 `session_mxhtsz9ea02caf5fca`）：**压缩摘要也是模型输入**，不是用户发言。
     *
     * 它由压缩链路以 `role: 'user'` 注入并落盘 → 旧渲染按 `isUser` 给了右对齐气泡、用户头像
     * 与「编辑 / 回复 / 删除」操作 ⇒ 用户看到"多出来一条自己发的消息（历史摘要）"。
     * 与 `isSnipBoundary` 同口径并入「模型输入提示」：左对齐、中性块、无用户操作。
     */
    const isCompactionSummary = isCompactionSummaryMessage(message);
    const isModelInputNotice = isSnipBoundary || isCompactionSummary;
    /** 2026-11-24：连续孤儿工具结果（setMessages 合并态）—— 走折叠树渲染 */
    const groupedToolResults = useMemo(
      () => (message.role === "tool" ? readGroupedToolResults(message) : []),
      [message],
    );
    // P0-4（2026-11-05）：后台任务消息（PDCA 等）与用户会话共用 sessionId —— 加徽标区分来源
    const taskTag = readTaskMessageTag(message.metadata);
    // P2（2026-12-06）：计划步骤过程默认折叠（依据结构化 planId/stepId，不做文案匹配）
    const planStep = (() => {
      const meta = message.metadata as
        { planId?: unknown; stepId?: unknown } | undefined;
      return taskTag.isTaskMessage &&
        typeof meta?.planId === "string" &&
        typeof meta?.stepId === "string"
        ? { planId: meta.planId, stepId: meta.stepId }
        : null;
    })();

    /** 查找被回复的原始消息（P0-5：replyTarget 已由上方 selector 精准订阅，无需 useMemo） */
    const formatTime = (timestamp: number) => {
      const date = new Date(timestamp);
      return date.toLocaleTimeString(currentLocale(), {
        hour: "2-digit",
        minute: "2-digit",
      });
    };

    const formatCost = (costUsd?: number) => {
      if (!costUsd) return null;
      if (costUsd < 0.01) {
        return `${(costUsd * 100).toFixed(2)} ¢`;
      }
      return `$${costUsd.toFixed(4)}`;
    };

    /** 整轮耗时格式化：<1s 显示毫秒；秒级 xx.xs；分钟级 x分x秒（与 TaskCard 用时风格一致） */
    const formatDuration = (ms: number) => {
      if (ms < 1000) return `${ms} ms`;
      if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
      const m = Math.floor(ms / 60000);
      const s = Math.floor((ms % 60000) / 1000);
      return t("chat.durationMinutesSeconds", { m, s });
    };

    /**
     * 复制消息内容
     * @param asMarkdown true=复制 Markdown 源码；false/Shift+Click=复制纯文本
     */
    const handleCopy = async (asMarkdown: boolean = true) => {
      try {
        const textToCopy = asMarkdown
          ? typeof message.content === "string"
            ? message.content
            : ""
          : getFullContent(message, {
              thoughtProcess: t("chat.thoughtProcess"),
              toolCall: t("chat.toolCall"),
              parameters: t("chat.parameters"),
              result: t("chat.result"),
            });
        // B-A1 修复：内容为空时提示失败而非"已复制"（AI 仅输出 thinking/工具调用时 content 为空）
        if (!textToCopy.trim()) {
          showCopyToast("failed");
          return;
        }
        await navigator.clipboard.writeText(textToCopy);
        showCopyToast("copied");
      } catch (e) {
        handleClientError(e, {
          module: "components:chat:ChatMessage",
          action: "handleCopy",
        });
        showCopyToast("failed");
      }
    };

    /**
     * 导出 AI 回复（md / html / word）
     * - md：完整内容（getFullContent，含 thinking/tool_call 文本）
     * - html/word：仅正文（getBodyContent，排除思考/工具调用），由工具层渲染成
     *   带 markdown 样式的 HTML / Word 文档（标题/粗体/代码块/表格等）
     */
    const handleExport = (format: "md" | "html" | "word") => {
      const content =
        format === "md"
          ? getFullContent(message, {
              thoughtProcess: t("chat.thoughtProcess"),
              toolCall: t("chat.toolCall"),
              parameters: t("chat.parameters"),
              result: t("chat.result"),
            })
          : getBodyContent(message);
      if (!content.trim()) {
        showCopyToast("failed");
        return;
      }
      // 与右上角会话导出同口径：`exportMessageAsFormat` 不返回文件名 ⇒ 自己拼，成功后给 toast
      const baseName = `ai-reply-${Date.now()}`;
      exportMessageAsFormat(content, format, baseName);
      const ext = format === "md" ? "md" : format === "html" ? "html" : "doc";
      toastSuccess(t("chat.exportSuccess", { filename: `${baseName}.${ext}` }));
    };

    const handleRegenerate = () => {
      // #2 修复：传点击的 assistant 消息 id，重新生成该条而非永远最后一条
      regenerateMessage(message.id, message.session_id);
    };

    const handleRetry = () => {
      // 找到此 AI 消息前面的用户消息
      retryFromError(message.id, message.session_id);
    };

    // B-C1 修复：真「继续生成」——以该 AI 消息为引用，自动发送"请继续"触发新一轮生成
    const handleContinue = () => {
      if (storeIsStreaming) return;
      continueGeneration(
        message.id,
        message.session_id,
        t("chat.continuePrompt"),
      );
    };

    /** 沉淀为成果：手动将 AI 回复保存到项目成果区 */
    const handleCaptureAsDeliverable = async () => {
      if (!projectId) return;
      // R8 修复：content 可能为复杂对象（非 string），先归一化再 slice，
      // 原实现非 string content 时 TypeError 被外层 catch 静默吞掉，功能失效无提示
      const content =
        typeof message.content === "string" ? message.content : "";
      if (!content) return;
      try {
        await saveArtifact({
          projectId,
          kind: "output",
          title:
            content.slice(0, 80) || t("chat.untitledDeliverable", "未命名成果"),
          content,
          sessionId: message.session_id,
        });
        showCaptureToast(true);
      } catch (err) {
        // U-06-6（2026-10-19）：原为静默 catch ⇒ 用户不知道没保存成功
        handleClientError(
          err,
          {
            module: "components:chat:ChatMessage",
            action: "captureAsDeliverable",
          },
          "warn",
        );
        showCaptureError(true);
      }
    };

    /** 创建分支：从当前消息处创建新会话并切换过去 */
    const handleBranch = async () => {
      if (branching) return;
      setBranching(true);
      try {
        const branchTitle = currentSession
          ? `${t("chat.branchPrefix")}${currentSession.title}`
          : t("chat.newBranchSession");
        if (currentSession) {
          // U-06-1（2026-10-19）：原实现只新建**空会话**，历史全丢。
          // 改为事件级 fork（复制该消息**之前**的历史），与「编辑并另存为分支」同源。
          const forked = await sessionService.forkSession(currentSession.id, {
            childTitle: branchTitle,
            truncateBeforeMessageId: message.id,
          });
          // fork 后端已建会话，但侧栏未收录 ⇒ 先 upsert 再切（否则 G5 守卫会丢弃切换）
          useRootStore.getState().upsertChatSession(forked.session);
          await switchSession(forked.session.id);
        } else {
          // 极端兜底（无当前会话上下文）：沿用空会话
          const session = await createSession(branchTitle);
          await switchSession(session.id);
        }
      } catch (err) {
        handleClientError(err, {
          module: "components:chat:ChatMessage",
          action: "handleBranch",
        });
        toastError(new Error(t("chat.branchCreateFailed")));
        logger.error("创建分支失败", err);
      } finally {
        setBranching(false);
      }
    };

    /** 2026-12-27 Issue #75：sidechat 助手回复引用到主对话输入框 */
    const handleQuoteToParent = async () => {
      if (!sideChatParentId || quotingToParent) return;
      const quote = buildSideChatParentQuote(getBodyContent(message));
      if (!quote) {
        toastError(new Error(t("chat.quoteToParentEmpty", "当前回复没有可引用正文")));
        return;
      }
      setQuotingToParent(true);
      try {
        await switchSession(sideChatParentId);
        insertComposerText(quote, sideChatParentId);
        toastSuccess(t("chat.quoteToParentSuccess", "已引用到主对话输入框"));
      } catch (err) {
        handleClientError(err, {
          module: "components:chat:ChatMessage",
          action: "quoteToParent",
        });
        toastError(new Error(t("chat.quoteToParentFailed", "引用到主对话失败")));
      } finally {
        setQuotingToParent(false);
      }
    };

    /** 确认删除 */
    const handleConfirmDelete = async () => {
      setConfirmAction(null);
      try {
        await deleteMessage(message.id);
      } catch {
        // 错误已在 store 中 toast
      }
    };

    /** 确认回退 */
    const handleConfirmRollback = async () => {
      setConfirmAction(null);
      try {
        const result = await rollbackToMessage(message.id);
        if (result.remainingRollbacks >= 0) {
          showUndoToast(true);
          // 检查是否有文件回滚失败
          const failedUndos = result.undoResults?.filter((r) => !r.success);
          if (failedUndos && failedUndos.length > 0) {
            showUndoWarning(
              t("chat.rollbackUndoFailed", { count: failedUndos.length }),
            );
          }
        }
      } catch {
        // 错误已在 store 中 toast
      }
    };

    /** 撤销回退 */
    const handleUndoRollback = () => {
      restoreRollback();
      hideUndoToast();
    };

    const handleSaveToKnowledge = async (title: string, base: string) => {
      const content =
        typeof message.content === "string" ? message.content : "";
      // B-D2 修复：内容为空时直接抛错提示（避免后端 400 + 弹窗误导）
      if (!content.trim()) {
        throw new Error(t("chat.saveEmptyContent"));
      }
      // B-D3 修复：补传 sessionId，后端 frontmatter 写入 savedFrom 溯源
      await knowledgeService.saveFromChat({
        base,
        title,
        content,
        sessionId: message.session_id,
      });
    };

    const openSaveModal = () => {
      setShowSaveModal(true);
    };

    /** 移动端长按 / 右键菜单 */
    const handleContextMenu = (e: React.MouseEvent) => {
      e.preventDefault();
      setContextMenu({ x: e.clientX, y: e.clientY });
    };

    /** 关闭菜单 */
    const closeContextMenu = () => setContextMenu(null);

    /**
     * 引用回复：写入 `store.replyMessage`，由 ChatInput 渲染引用横幅并随消息下发。
     * 优先走 `onReply` 回调（与既有 props 契约一致），未接线时直接写 store。
     */
    const handleReply = () => {
      if (onReply) onReply(message);
      else setReplyMessage(message);
      closeContextMenu();
    };

    // 2026-12-25（对标 DSH message-quotes）：捕获消息气泡内文本选区，供插入 blockquote 引用
    const [selectedQuote, setSelectedQuote] = useState("");
    const contentRef = useRef<HTMLDivElement | null>(null);
    const handleContentMouseUp = () => {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed) {
        setSelectedQuote("");
        return;
      }
      const text = selection.toString();
      const anchor = selection.anchorNode;
      if (
        text.trim().length > 0 &&
        anchor &&
        contentRef.current &&
        contentRef.current.contains(anchor)
      ) {
        setSelectedQuote(text);
      } else {
        setSelectedQuote("");
      }
    };
    const handleQuoteSelection = () => {
      const quote = formatSessionSelectionQuote(selectedQuote);
      if (!quote) return;
      insertComposerText(quote);
      window.getSelection()?.removeAllRanges();
      setSelectedQuote("");
    };

    /** 2026-12-27 Issue #488：选区直接创建 sidechat，预填引用块到子会话草稿 */
    const handleQuoteSelectionToSideChat = async () => {
      if (!selectedQuote || selectionSideChatBusy) return;
      setSelectionSideChatBusy(true);
      try {
        const result = await executeSideChatSelectionCommand(
          currentSession,
          selectedQuote
        );
        if (result.ok) {
          window.getSelection()?.removeAllRanges();
          setSelectedQuote("");
        }
      } finally {
        setSelectionSideChatBusy(false);
      }
    };

    return (
      <div
        className={`flex w-full items-start gap-3 px-3 py-2 ${isUser && !isModelInputNotice ? "justify-end" : "justify-start"}`}
        onContextMenu={isModelInputNotice ? undefined : handleContextMenu}
      >
        {/* AI 头像（左侧，38px）—— 模型输入提示不是助手产出，不显示头像 */}
        {!isUser && !isTool && !isCompactionSummary && (
          <div className="flex-shrink-0" aria-hidden="true">
            <img
              src="/liri_logo.png"
              alt="Liri"
              className="w-9 h-9 rounded-full object-contain"
              onError={(e) => {
                // 头像加载失败：用首字母 fallback（L）
                const el = e.target as HTMLImageElement;
                el.style.display = "none";
                const fallback = document.createElement("div");
                fallback.className =
                  "w-9 h-9 rounded-full bg-blue-500 flex items-center justify-center text-white text-sm font-bold";
                fallback.textContent = "L";
                el.parentElement!.appendChild(fallback);
              }}
            />
          </div>
        )}

        {/* 消息气泡 */}
        <div className="flex-1 min-w-0 max-w-[70%]">
          {/* 头部：AI 才显示 agent 标签和被回复标记 */}
          {!isUser &&
            (message.agentName || hasReplies || taskTag.isTaskMessage) && (
              <div className="flex items-center gap-2 mb-1">
                {/* P0-4：后台任务产出徽标（不隐藏消息，只标明来源，避免"答非所问"误读） */}
                {taskTag.isTaskMessage && (
                  <span
                    className="text-[10px] px-1.5 py-0.5 rounded-full bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-400 font-medium"
                    title={t("chat.taskMessageHint", {
                      taskId: taskTag.taskId ?? "—",
                    })}
                  >
                    {t("chat.taskMessageBadge")}
                  </span>
                )}
                {/* Agent 名称标签 */}
                {message.agentName && (
                  <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-purple-100 dark:bg-purple-900/40 text-purple-600 dark:text-purple-400 font-medium">
                    {message.agentName}
                  </span>
                )}
                {/* 被回复标记 */}
                {hasReplies && (
                  <span className="text-[10px] text-blue-500 dark:text-blue-400 bg-blue-50 dark:bg-blue-900/30 px-1.5 py-0.5 rounded-full">
                    {t("chat.hasReplies")}
                  </span>
                )}
              </div>
            )}

          {/* 气泡主体 */}
          <div
            ref={contentRef}
            onMouseUp={handleContentMouseUp}
            className={`px-4 py-2.5 ${
              isModelInputNotice
                ? "bg-white dark:bg-gray-800 border border-dashed border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 rounded-xl"
                : isUser
                  ? "bg-gray-200 dark:bg-gray-700 text-gray-900 dark:text-gray-100 shadow-sm rounded-2xl rounded-br-md"
                  : isTool
                    ? "bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-2xl"
                    : "bg-gray-100 dark:bg-gray-800 text-gray-900 dark:text-gray-100 rounded-2xl rounded-bl-md"
            }`}
          >
            {/* 被回复的引用 */}
            {replyTarget && (
              <div
                className={`mb-2 p-2 rounded-lg text-xs border-l-2 cursor-pointer ${
                  isUser
                    ? "bg-white/50 dark:bg-gray-600/50 border-gray-300 dark:border-gray-500 text-gray-600 dark:text-gray-300"
                    : "bg-gray-50 dark:bg-gray-700/50 border-gray-300 dark:border-gray-500 text-gray-500 dark:text-gray-400"
                }`}
                onClick={() => {
                  // P1-1 修复：虚拟列表下离屏消息不在 DOM，优先用 virtualizer.scrollToIndex
                  if (virtualScroll && replyTarget) {
                    virtualScroll.scrollToMessageId(replyTarget.id);
                  } else {
                    // Fallback：DOM 查询（非虚拟列表场景）
                    const el = Array.from(
                      document.querySelectorAll<HTMLElement>("[data-msg-id]"),
                    ).find(
                      (n) => n.getAttribute("data-msg-id") === replyTarget.id,
                    );
                    el?.scrollIntoView({ behavior: "smooth", block: "center" });
                  }
                }}
                title={t("chat.jumpToReply")}
              >
                <div className="font-medium mb-0.5">
                  {replyTarget.role === "user"
                    ? `👤 ${t("chat.user")}`
                    : `🤖 ${t("chat.assistant")}`}
                </div>
                <div
                  className="truncate"
                  title={
                    typeof replyTarget.content === "string"
                      ? replyTarget.content.slice(0, 500)
                      : undefined
                  }
                >
                  {typeof replyTarget.content === "string"
                    ? replyTarget.content.slice(0, 80) +
                      (replyTarget.content.length > 80 ? "..." : "")
                    : t("chat.complexContent")}
                </div>
              </div>
            )}

            {/* 消息内容 */}
            {isCompactionSummaryMessage(message) ? (
              <CompactionSummaryBubble message={message} />
            ) : isSnipBoundary ? (
              <SnipBoundaryBubble message={message} />
            ) : isUser ? (
              <div className="text-sm break-words leading-relaxed">
                <BlockRenderer
                  block={{
                    id: `${message.id}_content`,
                    type: "text",
                    content:
                      typeof message.content === "string"
                        ? message.content
                        : "",
                    isStreaming: false,
                  }}
                  sessionId={message.session_id}
                />
              </div>
            ) : isTool ? (
              // 2026-11-24：连续孤儿工具结果已在 setMessages 合并为一条消息，
              // 这里按结构化 metadata 分流到折叠树；单条仍走原「工具返回」渲染。
              groupedToolResults.length > 0 ? (
                <ToolResultGroup results={groupedToolResults} />
              ) : (
                <ToolResultMessage message={message} />
              )
            ) : planStep ? (
              // P2（2026-12-06）：计划步骤过程默认折叠，避免数十条步骤文本淹没聊天流；
              // 终态回执 / 依赖阻断等用户结论消息不带 planId/stepId ⇒ 仍完整展示。
              <details className="text-sm">
                <summary
                  className="cursor-pointer select-none text-xs text-gray-500 dark:text-gray-400"
                  title={t("chat.planStepMessageHint", {
                    stepId: planStep.stepId,
                  })}
                >
                  {t("chat.planStepMessageCollapsed")}
                </summary>
                <div className="mt-2">
                  <AssistantMessage
                    message={message}
                    isStreaming={isStreaming}
                    turnEnded={turnEnded}
                  />
                </div>
              </details>
            ) : (
              <AssistantMessage
                message={message}
                isStreaming={isStreaming}
                turnEnded={turnEnded}
              />
            )}

            {/* Token/成本信息（默认隐藏，点 📊 图标展开） */}
            {sessionUsage && sessionUsage.totalTokens > 0 && (
              <TokenInfoSection
                sessionUsage={sessionUsage}
                isUser={isUser}
                formatCost={formatCost}
              />
            )}
          </div>

          {/* 底部：时间戳 + 操作按钮（同一行） */}
          {!message.error && !isModelInputNotice && (
            <div
              className={`flex flex-wrap items-center gap-x-2 gap-y-1 mt-1 text-[10px] text-gray-400 dark:text-gray-500 [&>button]:whitespace-nowrap [&>button]:shrink-0 ${isUser ? "justify-end flex-row-reverse" : "justify-start"}`}
            >
              {selectedQuote && (
                <>
                  <button
                    type="button"
                    onClick={handleQuoteSelection}
                    className="hover:text-blue-600 dark:hover:text-blue-300 transition-colors"
                    aria-label="引用选中文本"
                    data-testid="quote-selection-button"
                  >
                    💬 引用选中
                  </button>
                  {currentSession && currentSession.sideChat !== true && (
                    <button
                      type="button"
                      onClick={() => void handleQuoteSelectionToSideChat()}
                      disabled={selectionSideChatBusy}
                      className="hover:text-blue-600 dark:hover:text-blue-300 transition-colors disabled:opacity-50"
                      aria-label={t("chat.selectionSideChat", "侧边对话")}
                      data-testid="selection-sidechat-button"
                    >
                      🧵{" "}
                      {selectionSideChatBusy
                        ? t("chat.selectionSideChatCreating", "创建中…")
                        : t("chat.selectionSideChat", "侧边对话")}
                    </button>
                  )}
                </>
              )}

              {/* 时间戳 */}
              {message.timestamp && (
                <span>{formatTime(message.timestamp)}</span>
              )}

              {/* 助手回复：本轮整轮耗时 */}
              {!isUser && message.durationMs !== undefined && (
                <span>⏱ {formatDuration(message.durationMs)}</span>
              )}

              {/* 用户消息：操作按钮常驻 */}
              {isUser && (
                <>
                  <button
                    onClick={(e) => handleCopy(!e.shiftKey)}
                    className="hover:text-gray-600 dark:hover:text-gray-300 transition-colors"
                    aria-label={t("chat.copyMessage")}
                  >
                    📋 {t("chat.copyMessage")}
                  </button>
                  <button
                    onClick={handleReply}
                    className="hover:text-gray-600 dark:hover:text-gray-300 transition-colors"
                    aria-label={t("chat.reply")}
                  >
                    💬 {t("chat.reply")}
                  </button>
                  <button
                    onClick={() => setEditTarget(message)}
                    className="hover:text-gray-600 dark:hover:text-gray-300 transition-colors"
                    aria-label={t("chat.editMessage")}
                  >
                    ✏️ {t("chat.editMessage")}
                  </button>
                  <button
                    onClick={() => setConfirmAction("delete")}
                    disabled={storeIsStreaming}
                    className={`${storeIsStreaming ? "cursor-not-allowed text-gray-300 dark:text-gray-600" : "hover:text-red-500 dark:hover:text-red-400"} transition-colors`}
                    aria-label={t("chat.deleteMessage")}
                  >
                    🗑️ {t("chat.deleteMessage")}
                  </button>
                  <button
                    onClick={() => setConfirmAction("rollback")}
                    disabled={storeIsStreaming || remainingRollbacks <= 0}
                    className={`${storeIsStreaming || remainingRollbacks <= 0 ? "cursor-not-allowed text-gray-300 dark:text-gray-600" : "hover:text-gray-600 dark:hover:text-gray-300"} transition-colors`}
                    aria-label={t("chat.rollback")}
                    title={
                      remainingRollbacks <= 0
                        ? t("chat.rollbackLimitReached")
                        : undefined
                    }
                  >
                    ↩️ {t("chat.rollback")}
                  </button>
                  <button
                    onClick={handleBranch}
                    disabled={branching || storeIsStreaming}
                    className={`${storeIsStreaming ? "cursor-not-allowed text-gray-300 dark:text-gray-600" : "hover:text-gray-600 dark:hover:text-gray-300"} transition-colors disabled:opacity-50`}
                    aria-label={t("chat.branch")}
                  >
                    {branching
                      ? "🌿 " + t("chat.branching")
                      : "🌿 " + t("chat.branch")}
                  </button>
                </>
              )}

              {/* AI 消息：复制常驻（Shift+Click 复制纯文本） */}
              {!isUser && !isTool && (
                <button
                  onClick={(e) => handleCopy(!e.shiftKey)}
                  className="hover:text-gray-600 dark:hover:text-gray-300 transition-colors"
                  aria-label={t("chat.copyMessage")}
                  title={
                    // B-A2 修复：Shift+Click 提示文案改"复制纯文本"（原误用 copyMessage）
                    t("chat.copyMessage") +
                    " (Shift+Click: " +
                    t("chat.copyPlainText") +
                    ")"
                  }
                >
                  📋 {t("chat.copyMessage")}
                </button>
              )}

              {/* AI 消息：重新生成常驻（流式中 disabled） */}
              {!isUser && !isTool && (
                <button
                  onClick={handleRegenerate}
                  // B-B1 修复：禁用条件补全局 isStreaming——ChatMessageList 只对最后一条
                  // assistant 传 isStreaming=true，跨会话并行流式时历史消息按钮需同样禁用
                  disabled={isStreaming || storeIsStreaming}
                  className={`${isStreaming || storeIsStreaming ? "cursor-not-allowed text-gray-300 dark:text-gray-600" : "hover:text-gray-600 dark:hover:text-gray-300"} transition-colors`}
                  aria-label={t("chat.regenerate")}
                >
                  {isStreaming || storeIsStreaming ? "⏳" : "🔄"}{" "}
                  {t("chat.regenerate")}
                </button>
              )}

              {/* AI 消息：继续生成常驻（B-C1 真续写；B-C2 流式中禁用） */}
              {!isUser && !isTool && (
                <button
                  onClick={handleContinue}
                  disabled={storeIsStreaming}
                  className={`${storeIsStreaming ? "cursor-not-allowed text-gray-300 dark:text-gray-600" : "hover:text-gray-600 dark:hover:text-gray-300"} transition-colors`}
                  aria-label={t("chat.continueGenerate")}
                >
                  ✏️ {t("chat.continueGenerate")}
                </button>
              )}

              {/* AI 消息：引用回复（写入 store.replyMessage，由输入区渲染引用横幅） */}
              {!isUser && !isTool && (
                <button
                  onClick={handleReply}
                  className="hover:text-gray-600 dark:hover:text-gray-300 transition-colors"
                  aria-label={t("chat.reply")}
                >
                  💬 {t("chat.reply")}
                </button>
              )}

              {/* AI 消息：sidechat 回复引用到主对话（Issue #75，对齐 DSH sidechat.insert） */}
              {!isUser && !isTool && sideChatParentId && (
                <button
                  type="button"
                  onClick={() => void handleQuoteToParent()}
                  disabled={quotingToParent}
                  data-testid="quote-to-parent-button"
                  className="hover:text-blue-600 dark:hover:text-blue-300 transition-colors disabled:opacity-50"
                  aria-label={t("chat.quoteToParent", "引用到主对话")}
                >
                  ↗{" "}
                  {quotingToParent
                    ? t("chat.quotingToParent", "引用中…")
                    : t("chat.quoteToParent", "引用到主对话")}
                </button>
              )}

              {/* AI 消息：沉淀为成果（仅项目上下文） */}
              {!isUser && !isTool && projectId && (
                <button
                  onClick={handleCaptureAsDeliverable}
                  className="hover:text-emerald-600 dark:hover:text-emerald-400 transition-colors"
                  aria-label={t("chat.saveAsDeliverable", "沉淀为成果")}
                  title={t(
                    "chat.saveAsDeliverableHint",
                    "将当前回复保存到项目成果区",
                  )}
                >
                  📌 {t("chat.saveAsDeliverableShort", "沉淀")}
                </button>
              )}

              {/* ⋯ 更多菜单 */}
              <div
                className="relative"
                onKeyDown={handleMenuKeyDown}
                onBlur={handleMenuBlur}
              >
                <button
                  ref={menuButtonRef}
                  onClick={() => setMenuOpen(!menuOpen)}
                  className="hover:text-gray-600 dark:hover:text-gray-300 transition-colors"
                  aria-haspopup="true"
                  aria-expanded={menuOpen}
                  aria-label={t("chat.actionsMore")}
                >
                  ⋯
                </button>
                {menuOpen && (
                  <div
                    ref={menuRef}
                    className="absolute bottom-full left-0 mb-1 w-40 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg shadow-lg py-1 z-30"
                  >
                    {isUser ? (
                      <></>
                    ) : (
                      <>
                        <button
                          onClick={openSaveModal}
                          className="w-full px-3 py-1.5 text-left text-xs text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700"
                        >
                          💾 {t("chat.saveToKnowledge")}
                        </button>
                        {/* AI 回复导出：md / html / word（导出为纯前端下载，零后端依赖） */}
                        <button
                          onClick={() => {
                            setMenuOpen(false);
                            handleExport("md");
                          }}
                          className="w-full px-3 py-1.5 text-left text-xs text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700"
                        >
                          📤 {t("chat.exportAsMarkdown")}
                        </button>
                        <button
                          onClick={() => {
                            setMenuOpen(false);
                            handleExport("html");
                          }}
                          className="w-full px-3 py-1.5 text-left text-xs text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700"
                        >
                          📤 {t("chat.exportAsHtml")}
                        </button>
                        <button
                          onClick={() => {
                            setMenuOpen(false);
                            handleExport("word");
                          }}
                          className="w-full px-3 py-1.5 text-left text-xs text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700"
                        >
                          📤 {t("chat.exportAsWord")}
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>

              {/* 复制 toast */}
              {copyToast && (
                <span
                  className={`${copyToast === "copied" ? "text-emerald-500" : "text-red-400"} animate-pulse`}
                >
                  {copyToast === "copied"
                    ? t("chat.toastCopied")
                    : t("chat.toastCopyFailed")}
                </span>
              )}

              {/* 沉淀 toast */}
              {captureToast && (
                <span className="text-emerald-500 animate-pulse text-xs">
                  {t("chat.toastDeliverableSaved")}
                </span>
              )}
              {captureError && (
                <span className="text-red-500 text-xs">
                  {t("chat.toastDeliverableFailed")}
                </span>
              )}
            </div>
          )}

          {/* 错误状态操作按钮 */}
          {message.error && !isStreaming && (
            <div className="flex items-center gap-2 mt-2">
              <button
                onClick={handleRetry}
                className="px-4 py-1.5 text-xs bg-blue-600 hover:bg-blue-700 text-white rounded-md transition-colors"
              >
                🔄 {t("common.retry")}
              </button>
              <button
                onClick={handleContinue}
                className="px-4 py-1.5 text-xs bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-600 rounded-md transition-colors"
              >
                {t("chat.continueGenerate")}
              </button>
            </div>
          )}

          {/* 保存到知识库弹窗 */}
          {showSaveModal && (
            <Suspense fallback={null}>
              <SaveKnowledgeModal
                isDark={isDark}
                initialTitle={
                  typeof message.content === "string"
                    ? message.content
                        .split("\n")[0]
                        .replace(/^#+\s*/, "")
                        .slice(0, 50)
                    : t("chat.chatContent")
                }
                onClose={() => setShowSaveModal(false)}
                onSave={handleSaveToKnowledge}
              />
            </Suspense>
          )}

          {/* 删除/回退确认弹窗 */}
          {confirmAction && (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30">
              <div className="bg-white dark:bg-gray-800 rounded-lg shadow-xl p-6 max-w-sm mx-4">
                <p className="text-sm text-gray-700 dark:text-gray-300 mb-4">
                  {confirmAction === "delete"
                    ? t("chat.confirmDeleteMessage")
                    : t("chat.confirmRollback")}
                </p>
                {confirmAction === "rollback" && (
                  <p className="text-xs text-gray-500 dark:text-gray-400 mb-4">
                    {t("chat.remainingRollbacks", { n: remainingRollbacks })}
                  </p>
                )}
                <div className="flex justify-end gap-3">
                  <button
                    onClick={() => setConfirmAction(null)}
                    className="px-4 py-1.5 text-xs border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-400 rounded-md hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
                  >
                    {t("common.cancel")}
                  </button>
                  <button
                    onClick={
                      confirmAction === "delete"
                        ? handleConfirmDelete
                        : handleConfirmRollback
                    }
                    className="px-4 py-1.5 text-xs bg-red-600 hover:bg-red-700 text-white rounded-md transition-colors"
                  >
                    {t("common.confirm")}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* 回退撤销 toast */}
          {showUndo && (
            <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 bg-gray-800 text-white rounded-lg shadow-xl px-4 py-3 flex items-center gap-3 animate-message-enter">
              <span className="text-sm">{t("chat.rollbackDone")}</span>
              <button
                onClick={handleUndoRollback}
                className="text-sm font-medium text-blue-400 hover:text-blue-300 transition-colors"
              >
                {t("common.undo")}
              </button>
            </div>
          )}

          {/* 回退不可逆操作警告 */}
          {undoWarning && (
            <div className="fixed bottom-20 left-1/2 -translate-x-1/2 z-50 bg-amber-600 text-white rounded-lg shadow-xl px-4 py-3 flex items-center gap-2 animate-message-enter">
              <span className="text-sm">{undoWarning}</span>
            </div>
          )}
        </div>

        {/* 用户头像（右侧，32px；内部裁剪提示不是用户发言，不显示头像） */}
        {isUser && !isModelInputNotice && (
          <div
            className="flex-shrink-0 w-8 h-8 rounded-full flex items-center justify-center text-sm font-bold text-white"
            style={{
              // R-L 修复：前端 user 消息 id 是 crypto.randomUUID() 长度恒 36，
              // 原 length 哈希导致所有用户头像同色；改用字符求和哈希。
              background: `hsl(${hashString(message.id) % 360}, 70%, 60%)`,
            }}
            aria-hidden="true"
          >
            {"U"}
          </div>
        )}

        {/* 移动端长按/右键操作菜单 */}
        {contextMenu && (
          <>
            <div
              className="fixed inset-0 z-40"
              onClick={closeContextMenu}
              onTouchEnd={closeContextMenu}
            />
            <div
              ref={contextMenuRef}
              className="fixed z-50 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg shadow-xl py-1 min-w-[140px]"
              style={{ left: menuPos.left, top: menuPos.top }}
            >
              {/* 复制（所有消息） */}
              <button
                onClick={() => {
                  handleCopy(true);
                  closeContextMenu();
                }}
                className="w-full px-4 py-2.5 text-left text-sm text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 flex items-center gap-2"
              >
                📋 {t("chat.copyMessage")}
              </button>

              {/* 引用回复（用户/助手消息；工具结果不参与回复） */}
              {!isTool && (
                <button
                  onClick={handleReply}
                  className="w-full px-4 py-2.5 text-left text-sm text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 flex items-center gap-2"
                >
                  💬 {t("chat.reply")}
                </button>
              )}

              {/* AI 消息操作 */}
              {!isUser && !isTool && (
                <>
                  <button
                    onClick={() => {
                      handleRegenerate();
                      closeContextMenu();
                    }}
                    disabled={isStreaming || storeIsStreaming}
                    className="w-full px-4 py-2.5 text-left text-sm text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-40 flex items-center gap-2"
                  >
                    🔄 {t("chat.regenerate")}
                  </button>
                  <button
                    onClick={() => {
                      handleContinue();
                      closeContextMenu();
                    }}
                    disabled={storeIsStreaming}
                    className="w-full px-4 py-2.5 text-left text-sm text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-40 flex items-center gap-2"
                  >
                    ✏️ {t("chat.continueGenerate")}
                  </button>
                  <button
                    onClick={() => {
                      openSaveModal();
                      closeContextMenu();
                    }}
                    className="w-full px-4 py-2.5 text-left text-sm text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 flex items-center gap-2"
                  >
                    💾 {t("chat.saveToKnowledge")}
                  </button>
                  {/* AI 回复导出：md / html / word */}
                  <button
                    onClick={() => {
                      handleExport("md");
                      closeContextMenu();
                    }}
                    className="w-full px-4 py-2.5 text-left text-sm text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 flex items-center gap-2"
                  >
                    📤 {t("chat.exportAsMarkdown")}
                  </button>
                  <button
                    onClick={() => {
                      handleExport("html");
                      closeContextMenu();
                    }}
                    className="w-full px-4 py-2.5 text-left text-sm text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 flex items-center gap-2"
                  >
                    📤 {t("chat.exportAsHtml")}
                  </button>
                  <button
                    onClick={() => {
                      handleExport("word");
                      closeContextMenu();
                    }}
                    className="w-full px-4 py-2.5 text-left text-sm text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 flex items-center gap-2"
                  >
                    📤 {t("chat.exportAsWord")}
                  </button>
                </>
              )}

              {/* 用户消息操作 */}
              {isUser && (
                <>
                  <button
                    onClick={() => {
                      setEditTarget(message);
                      closeContextMenu();
                    }}
                    className="w-full px-4 py-2.5 text-left text-sm text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 flex items-center gap-2"
                  >
                    ✏️ {t("chat.editMessage")}
                  </button>
                  <button
                    onClick={() => {
                      setConfirmAction("delete");
                      closeContextMenu();
                    }}
                    disabled={storeIsStreaming}
                    className="w-full px-4 py-2.5 text-left text-sm text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-40 flex items-center gap-2"
                  >
                    🗑️ {t("chat.deleteMessage")}
                  </button>
                  <button
                    onClick={() => {
                      setConfirmAction("rollback");
                      closeContextMenu();
                    }}
                    disabled={storeIsStreaming || remainingRollbacks <= 0}
                    className="w-full px-4 py-2.5 text-left text-sm text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-40 flex items-center gap-2"
                  >
                    ↩️ {t("chat.rollback")}
                  </button>
                  <button
                    onClick={() => {
                      handleBranch();
                      closeContextMenu();
                    }}
                    disabled={branching || storeIsStreaming}
                    className="w-full px-4 py-2.5 text-left text-sm text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-40 flex items-center gap-2"
                  >
                    🌿 {branching ? t("chat.branching") : t("chat.branch")}
                  </button>
                </>
              )}
            </div>
          </>
        )}
      </div>
    );
  },
  (prevProps, nextProps) => {
    // 自定义比较器：仅当消息实际内容变化时重渲染
    if (prevProps.message.id !== nextProps.message.id) return false;
    if (prevProps.isStreaming !== nextProps.isStreaming) return false;
    // #6 修复：补 hasReplies 比较——原比较器漏掉它，某消息从"无回复"变为
    // "有回复"（replyToId 指向它）时若自身 blocks/content 未变则跳过重渲染，
    // "被回复"标记不出现
    if (prevProps.hasReplies !== nextProps.hasReplies) return false;
    // P1-7（2026-09-27 审计）：补齐会影响渲染的字段——这些字段单独变化时
    // （流结束回填 `durationMs`/`finishReason`、错误置位 `error`、引用/Agent 标记）
    // 原比较器会跳过重渲染 ⇒ 底部操作栏（依赖 `!message.error`）与耗时/中断提示不更新。
    if (prevProps.message.error !== nextProps.message.error) return false;
    if (prevProps.message.finishReason !== nextProps.message.finishReason)
      return false;
    if (prevProps.message.durationMs !== nextProps.message.durationMs)
      return false;
    if (prevProps.message.agentName !== nextProps.message.agentName)
      return false;
    if (prevProps.message.timestamp !== nextProps.message.timestamp)
      return false;
    if (prevProps.message.replyToId !== nextProps.message.replyToId)
      return false;
    if (prevProps.message.content !== nextProps.message.content) return false;
    if (prevProps.message.role !== nextProps.message.role) return false;
    // blocks 长度变化说明有新 block 追加，引用变化说明 block 内部状态更新（如 isStreaming）
    const prevBlocks = prevProps.message.blocks;
    const nextBlocks = nextProps.message.blocks;
    if ((prevBlocks?.length ?? 0) !== (nextBlocks?.length ?? 0)) return false;
    // P9+1: 用 O(1) checksum（长度+首尾id）快速跳过未变化的 blocks
    if (prevBlocks && nextBlocks && prevBlocks.length > 0) {
      const prevHead = prevBlocks[0].id;
      const nextHead = nextBlocks[0].id;
      const prevTail = prevBlocks[prevBlocks.length - 1].id;
      const nextTail = nextBlocks[nextBlocks.length - 1].id;
      if (prevHead === nextHead && prevTail === nextTail) {
        // 首尾 id 相同且长度相同 → 数组结构未变。
        // J-2.2: 但 P2-3 原地修改可能替换了块对象（如 toolCall.pendingApproval/result 更新），
        // 需逐项比较块引用以触发重渲染；prevBlocks === nextBlocks（纯文本原地追加）时跳过 O(n)。
        if (prevBlocks !== nextBlocks) {
          for (let i = 0; i < prevBlocks.length; i++) {
            if (prevBlocks[i] !== nextBlocks[i]) return false;
          }
        }
      } else {
        // 首尾变化时才做 O(n) 逐项比较
        for (let i = 0; i < prevBlocks.length; i++) {
          if (prevBlocks[i].id !== nextBlocks[i].id) return false;
          if (prevBlocks[i].content !== nextBlocks[i].content) return false;
          if (prevBlocks[i].isStreaming !== nextBlocks[i].isStreaming)
            return false;
        }
      }
    }
    // R-B 修复：sessionUsage 用数值比较而非引用——ChatMessageList 把同一个
    // sessionUsage 传给每条消息，且 ChatArea 中 useMemo 依赖 messages，流式每来
    // 一个 chunk 引用就变；引用比较会让所有历史消息判"需重渲染"，memo 形同虚设。
    // 仅展示用的 Token/成本信息变化时更新，不影响用户交互。
    const prevUsage = prevProps.sessionUsage;
    const nextUsage = nextProps.sessionUsage;
    if (
      prevUsage?.totalTokens !== nextUsage?.totalTokens ||
      prevUsage?.inputTokens !== nextUsage?.inputTokens ||
      prevUsage?.outputTokens !== nextUsage?.outputTokens ||
      prevUsage?.estimatedCostUsd !== nextUsage?.estimatedCostUsd
    ) {
      return false;
    }
    return true;
  },
);

/**
 * Token/成本信息折叠组件
 * 默认隐藏，点击 📊 图标展开；Cache 信息仅 VITE_SHOW_DEBUG 时显示
 */
function TokenInfoSection({
  sessionUsage,
  isUser,
  formatCost,
}: {
  sessionUsage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    estimatedCostUsd?: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
  };
  isUser: boolean;
  formatCost: (costUsd?: number) => string | null;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const showDebug = import.meta.env.VITE_SHOW_DEBUG === "true";

  return (
    <div className="mt-1">
      <button
        onClick={() => setExpanded(!expanded)}
        className={`text-xs ${isUser ? "text-blue-200" : "text-gray-400"} hover:opacity-80`}
        aria-expanded={expanded}
        aria-label={t("chat.tokenInfo")}
      >
        📊{" "}
        {expanded ? "" : sessionUsage.totalTokens.toLocaleString() + " tokens"}
      </button>
      {expanded && (
        <div
          className={`mt-1 text-xs space-y-0.5 ${isUser ? "text-blue-200" : "text-gray-400 dark:text-gray-500"}`}
        >
          <div>💬 {sessionUsage.totalTokens.toLocaleString()} tokens</div>
          <div>
            📥 {t("chat.usageInput")}:{" "}
            {sessionUsage.inputTokens.toLocaleString()}
          </div>
          <div>
            📤 {t("chat.usageOutput")}:{" "}
            {sessionUsage.outputTokens.toLocaleString()}
          </div>
          {sessionUsage.estimatedCostUsd != null &&
            sessionUsage.estimatedCostUsd > 0 && (
              <div>💰 {formatCost(sessionUsage.estimatedCostUsd)}</div>
            )}
          {showDebug &&
            sessionUsage.cacheReadTokens != null &&
            sessionUsage.cacheReadTokens > 0 && (
              <div>📖 CR: {sessionUsage.cacheReadTokens.toLocaleString()}</div>
            )}
          {showDebug &&
            sessionUsage.cacheCreationTokens != null &&
            sessionUsage.cacheCreationTokens > 0 && (
              <div>
                ✏️ CW: {sessionUsage.cacheCreationTokens.toLocaleString()}
              </div>
            )}
        </div>
      )}
    </div>
  );
}

/**
 * 2026-12-06：压缩摘要消息识别（`session/summary` 事件派生 / 压缩提交写入）。
 *
 * 它把早期对话压成一段文字**喂给模型**，不是助手回复 —— 旧实现原样渲染成 3000+ 字
 * 气泡，并把 `<system-info>` 协议标签直接暴露给用户（真机 `sess-query-1`）。
 *
 * 判据见 `messageBoundaryTags.isCompactionSummaryMessage`（本文件已到 lint:size 上限）。
 */

/**
 * 压缩摘要折叠块：默认只显示一行入口，点开可查看摘要正文（排障/追溯用）。
 * 2026-12-27（Phase 39）：拆到独立组件，支持按摘要 seq 区间查看被折叠的原始事件（只读）。
 */

/**
 * Tier2 中间轮次裁剪（`<snip-boundary>`）识别。
 *
 * 后端把该提示作为 `role=user` 注入模型上下文；写入会话后，旧前端会把它当作用户
 * 发言原样渲染（真机 `session_mxa7h10r0a91d1ba17`：用户看到自己"说"了一段
 * `<snip-boundary>` 协议文本）。分类与剥标签实现见 `messageBoundaryTags`。
 */

/** 内部裁剪提示：与压缩摘要同款折叠入口，避免协议标签与"用户发言"误导 */
function SnipBoundaryBubble({ message }: { message: Message }) {
  const { t } = useTranslation();
  const text = useMemo(
    () => stripSnipBoundaryTags(message.content ?? ""),
    [message.content],
  );
  return (
    <div className="text-sm break-words max-w-none">
      <details className="rounded-[10px] border border-dashed border-gray-400/30 bg-gray-400/[0.04] px-2.5 py-1.5">
        <summary className="cursor-pointer select-none text-[11px] text-gray-500 dark:text-gray-400">
          ✂️ {t("chat.snipBoundary", "历史消息已裁剪")}
        </summary>
        <pre className="mt-1 max-h-[240px] overflow-y-auto whitespace-pre-wrap break-words text-[11px] leading-relaxed text-gray-600 dark:text-gray-300">
          {text}
        </pre>
      </details>
    </div>
  );
}

function AssistantMessage({
  message,
  isStreaming,
  turnEnded,
}: {
  message: Message;
  isStreaming?: boolean;
  /** RC-4（2026-12-07）：会话已空闲（无在跑回合）——任务卡终态判定 */
  turnEnded?: boolean;
}) {
  const { t } = useTranslation();
  const sessionFiles = useChatStore(useShallow((s) => s.sessionFiles));
  const knownPaths = useMemo(
    () => sessionFiles.map((f) => f.path),
    [sessionFiles],
  );

  // 优先使用 blocks 渲染。
  // H-FIX：blocks 存在但仅含 status/progress 临时块时，仍走兜底从 content 重建，
  // 避免流式过程中状态块被落盘而正文 text 块缺失时前端无正文。
  //
  // 关键修复（2026-08-23，根因对应后端 _appendEventsForMessage 宽泛过滤 Bug）：
  // 之前仅 hasMeaningfulContentBlocks 通过时直接使用 blocks，不执行 ensureTextBlockFromContent。
  // 若 blocks 只有 thinking（如流式只写了 thinking chunk、text/thinking 被后端错误过滤），
  // 就会导致 content 虽有正文但 blocks 无 text 块 → 触发"生成中断"误报 + 正文消失。
  // 修复：无论走哪个分支，最后统一调用 ensureTextBlockFromContent 补 text 块兜底。
  let blocks: MessageBlock[];
  if (
    message.blocks &&
    message.blocks.length > 0 &&
    hasMeaningfulContentBlocks(message.blocks)
  ) {
    blocks = message.blocks.map((b) => ({ ...b }));
  } else {
    blocks = buildFallbackBlocks(message);
  }
  // 统一兜底：content 有正文则补 text 块（确保旧损坏数据也能显示）
  blocks = ensureTextBlockFromContent(blocks, { content: message.content });
  // 历史数据清洗：同 toolCallId 的 tool_call 块去重（旧版前端重复 addToolCall 污染）
  blocks = msgFold.mergeMessageThinkingBlocks(dedupeToolCallBlocks(blocks));

  // C2（2026-10-30，一致性核查 §8.1）：assistant 正文若被序列化成 `{"data":"…"}` 窄包装
  // ⇒ 解包成可读正文（真机 18/30 条如此）。**只对 assistant 文本块**、只认窄形态；
  // 合法 JSON 代码（多字段/非字符串 data）原样保留（见 `utils/jsonPayloadText.ts`）。
  blocks = blocks.map((b) => {
    if (b.type !== "text") return b;
    const unwrapped = unwrapJsonDataPayload(b.content);
    return unwrapped === null ? b : { ...b, content: unwrapped };
  });

  // C4（2026-10-30，一致性核查 §8.1）：内部诊断（`[系统提示]` / `工具执行失败` / `安全检查失败`）
  // ⇒ 折叠为「诊断详情」（默认收起），气泡只留一行摘要，不再把原始 stderr / steering 文案铺开。
  blocks = blocks.map((b) => {
    if (b.type !== "text") return b;
    const split = splitDiagnosticText(b.content);
    if (!split) return b;
    return {
      ...b,
      type: "diagnostic" as const,
      content: split.detail,
      diagnosticData: split,
    };
  });

  // H-FIX-2 流式中断兜底：blocks 中没有 text 正文且 content 为空，
  // 但存在 thinking 块（典型的流式在思考阶段被打断场景），
  // 追加提示 text 块，避免用户以为"正文消失"。
  //
  // 修复（2026-08-22）：仅流式结束后才判断（!isStreaming）。
  // 流式过程中（isStreaming=true）推理模型（glm/deepseek 等）通常先输出 thinking、
  // text 正文稍后才到——若此时判断，整个思考阶段都会误报"生成中断"。
  // 且 text 未产出是正常等待，不是中断；只有流式结束仍 thinking-only 才是真中断。
  const hasTextBlock = blocks.some(
    // C4：诊断块也是"有可见内容"，否则只有诊断的消息会被误判为「生成中断/无正文」
    (b) =>
      (b.type === "text" || b.type === "diagnostic") &&
      (b.content || "").trim(),
  );
  const hasThinkBlock = blocks.some(
    (b) => b.type === "thinking" && (b.content || "").trim(),
  );
  const contentEmpty = !(
    typeof message.content === "string" && message.content.trim()
  );
  // 2026-08-24 中断提示链路（v3 修正⑥）：
  // - 中断判定收敛为 canceled/abort（error 已有"连接已断开"status 块，不重复提示）
  // - finishReason 判定优先：有正文被中断 → "该回复已中断"；无正文 → 沿用 H-FIX-2 文案
  // - H-FIX-2 兜底保留（兼容 finishReason 未落盘的存量消息 / thinking-only 中断）
  const isApprovalExpired = isApprovalExpiredTurn(message);
  const isInterruptedFinish =
    !isApprovalExpired &&
    (message.finishReason === "canceled" || message.finishReason === "abort");
  // N-45：让出轮次（持久标记 `finishReason === 'yielded'`）不得落进下方"生成中断"兜底；
  // 对用户的可见提示由**会话级提示条**承担（`YieldNoticeBar`，读后端读时派生的 yieldState）
  const isYieldFinish = message.finishReason === "yielded";
  // 2026-11-12（真机 `session_mwd9bnoyc7e3051cde`）：以工具调用收尾的轮次（`tool_use`）或
  // 结构化 `awaiting_approval` 轮次，正文为空是**正常**的（内容由工具卡/审批卡承载），
  // 不得落进下方 H-FIX-2「生成中断」兜底 —— 否则「思考 → 调工具审批」的正常轮次会被
  // 误标成「该回复生成中断，未完成最终输出」。
  // 2026-11-24（批次 4 / B4）：`awaiting_approval` 改用**单一判据**
  // （`isAwaitingApprovalTurn` 覆盖顶层与 `metadata` 两处落盘形态）——
  // 原实现只认顶层 `terminationReason`，持久化形状在 metadata 时漏判 ⇒ 浮动栏说
  // 「等待审批」、正文却插「生成中断」。
  const isNormalToolFinish =
    message.finishReason === "tool_use" ||
    message.finishReason === "stop" ||
    isApprovalExpired ||
    isAwaitingApprovalTurn(message);
  // 2026-11-03 P1：主循环终止原因（`turn/end.terminationReason`）→ 可见徽标。
  // - `completed` / 缺失 ⇒ 不显示（正常收尾，不制造噪音）
  // - 用户/系统中止已由上方「该回复已中断」覆盖 ⇒ 不重复
  // P0-5：未知原因不再静默（`getTerminationNotice` 会给兜底文案 + 原因码）
  const terminationNotice = !isStreaming
    ? getTerminationNotice(message.terminationReason)
    : null;
  const showTerminationNotice =
    !!terminationNotice &&
    !(
      isInterruptedFinish &&
      (message.terminationReason === "aborted" ||
        message.terminationReason === "system_aborted")
    );
  if (!isStreaming && isInterruptedFinish) {
    blocks = [
      {
        id: "fb_interrupted_hint_" + message.id,
        type: "text",
        content: hasTextBlock
          ? t("chat.interruptedHintInterrupted", INTERRUPTED_HINT_INTERRUPTED)
          : t("chat.interruptedHintGeneration", INTERRUPTED_HINT_GENERATION),
        isStreaming: false,
        groupId: "fb_interrupt_" + message.id,
        // 2026-12-06：中断提示必须直接可见，不参与「过程旁白」折叠
        pinned: true,
      },
      ...blocks,
    ];
  } else if (
    !isStreaming &&
    // N-45：让出轮次（常见为"只思考后让出"）不得落进"生成中断"的兜底文案
    !isYieldFinish &&
    // 2026-11-12：工具收尾 / 等待审批的正常轮次同样不得误报"生成中断"
    !isNormalToolFinish &&
    !hasTextBlock &&
    hasThinkBlock &&
    contentEmpty
  ) {
    blocks = [
      {
        id: "fb_interrupted_hint_" + message.id,
        type: "text",
        content: t(
          "chat.interruptedHintGeneration",
          INTERRUPTED_HINT_GENERATION,
        ),
        isStreaming: false,
        groupId: "fb_interrupt_" + message.id,
        // 2026-12-06：中断提示必须直接可见，不参与「过程旁白」折叠
        pinned: true,
      },
      ...blocks,
    ];
  }

  /**
   * RC-4（2026-12-07）：本消息所属回合是否**已结束**（非流式、非挂起）。
   * 任务卡据此把「执行中」改判为「已结束（x/y，N 项未完成）」，避免 idle 后仍谎报执行中。
   */
  const messageTurnEnded =
    turnEnded ??
    (!isStreaming &&
      message.finishReason !== "tool_use" &&
      !isAwaitingApprovalTurn(message) &&
      !isYieldFinish);

  /**
   * D3（2026-12-07）：本回合是否存在**成功完成的工具调用**（回合级执行证据）。
   * 任务卡的「已完成」若没有任何执行证据，只能标「待验证」（完成状态仅来自模型自报）。
   * ⚠️ 边界：这是回合级证据，不是逐项证据（逐项需 todo_write 扩展证据字段，未做）。
   */
  const hasToolEvidence = blocks.some(
    (b) => b.type === "tool_call" && b.toolCall?.status === "completed",
  );

  const renderedContent = renderBlocksWithGroups(
    blocks,
    message.session_id,
    knownPaths,
    (content) => {
      // 非流式路径：QuestionBlock 提交后后端返回了最终内容，追加为新的 assistant 消息
      const newMsg: Message = {
        id: crypto.randomUUID(),
        role: "assistant",
        content,
        timestamp: Date.now(),
        session_id: message.session_id,
      };
      const store = useChatStore.getState();
      store.addMessage(newMsg);
      // 用户已回答 question，清除该会话的待回答标记（P2-3 按会话隔离）
      const questionState = useChatStore.getState().hasPendingQuestion;
      useChatStore.setState({
        hasPendingQuestion: {
          ...questionState,
          [message.session_id]: false,
        },
      });
    },
    // 2026-11-24（批次 1）：过程组需要消息级流式状态 —— 执行中不得显示终态图标
    isStreaming,
    // RC-4（2026-12-07）：任务卡终态判定（回合已结束但未收尾）
    messageTurnEnded,
    // D3（2026-12-07）：任务卡「待验证」判定（无成功工具调用 ⇒ 完成仅来自模型自报）
    hasToolEvidence,
  );

  return (
    <div className="text-sm break-words max-w-none space-y-1">
      {/* DEBUG: blocks 调试信息（**显式 opt-in**：仅 VITE_SHOW_DEBUG=true 时显示）
          2026-09-27 真机排查：原门控含 `NODE_ENV === "development"` ⇒ dev 下每轮消息顶部
          都渲染红框「🐛 Debug: N blocks」（真机同屏 4 处），干扰真实观感；
          改为显式开关（能力保留，默认整洁）。 */}
      {import.meta.env.VITE_SHOW_DEBUG === "true" && (
        <DebugBlockInfo blocks={blocks} messageId={message.id} />
      )}
      <EarlierBlocksControl message={message} isStreaming={isStreaming} />
      {renderedContent}
      {/* 2026-11-03 P1：本轮终止原因徽标（`turn/end.terminationReason`）——
          "长程任务为什么停下"从只能翻日志变为消息内可见；原值为结构化状态码，
          悬停可看原始 code（便于对照日志/台账）。 */}
      {showTerminationNotice && terminationNotice && (
        <div
          className="mt-1 text-[11px] text-amber-600 dark:text-amber-400 select-none"
          title={`terminationReason: ${message.terminationReason}`}
        >
          {t(terminationNotice.key, {
            ...terminationNotice.params,
            defaultValue: terminationNotice.fallback,
          })}
        </div>
      )}
      {/* 流式光标：消息仍在生成中时，末尾显示闪烁指示器（单一实现见 src/index.css；
          原注释写"3 个脉冲圆点"与生效样式不符，2026-09-27 已随 P1-10 一并更正） */}
      {isStreaming && (
        <span
          className="streaming-cursor"
          aria-live="polite"
          aria-label={t("chat.streamingLabel")}
        />
      )}
    </div>
  );
}

/** 调试组件：显示 block 结构信息 */
function DebugBlockInfo({
  blocks,
  messageId,
}: {
  blocks: MessageBlock[];
  messageId: string;
}) {
  return (
    <details className="mb-2 border border-red-400/30 rounded bg-red-50/30 dark:bg-red-950/20 p-2 text-xs">
      <summary className="cursor-pointer text-red-500 font-medium">
        🐛 Debug: {blocks.length} blocks
      </summary>
      <div className="mt-1 font-mono space-y-0.5 text-gray-600 dark:text-gray-400">
        <div className="text-[10px] text-gray-400">
          msgId: {messageId.slice(0, 8)}...
        </div>
        {blocks.map((b, i) => (
          <div key={b.id} className="border-l-2 border-red-300 pl-2 py-0.5">
            <span className="font-semibold text-red-500">[{i}]</span>{" "}
            <span className="text-blue-500">{b.type}</span>
            {b.type === "question" && b.questionData ? (
              <span className="text-emerald-500">
                {" "}
                questionId={b.questionData.questionId.slice(0, 8)} options=
                {b.questionData.options?.length} header="{b.questionData.header}
                "
              </span>
            ) : b.type === "status" ? (
              <span className="text-amber-500" title={b.content.slice(0, 500)}>
                {" "}
                status="{b.content.slice(0, 50)}
                {b.content.length > 50 ? "..." : ""}"
              </span>
            ) : null}
            <span className="text-gray-400">
              {" "}
              isStreaming={String(b.isStreaming)} groupId=
              {b.groupId?.slice(0, 8) ?? "none"}
            </span>
          </div>
        ))}
      </div>
    </details>
  );
}

/**
 * 当消息没有 blocks 时，从 content 和 tool_calls 重建（兜底方案）
 * 每次 rebuildBlocksFromContent 已在 chatStore 中处理，此处仅作为最后防线
 */
function buildFallbackBlocks(message: Message): MessageBlock[] {
  const newBlocks: MessageBlock[] = [];

  const groupId = "fb_" + message.id;

  if (message.content) {
    newBlocks.push({
      id: "fb_text_" + message.id,
      type: "text",
      content: message.content,
      isStreaming: false,
      groupId,
      // 兜底正文来自权威 content 字段：必须直接可见，不得被「过程旁白」折叠
      pinned: true,
    });
  }

  if (message.tool_calls && message.tool_calls.length > 0) {
    message.tool_calls.forEach((tc) => {
      newBlocks.push({
        id: "fb_tc_" + tc.id,
        type: "tool_call",
        content: "",
        toolCall: tc,
        isStreaming: false,
        groupId,
      });
    });
  }

  return newBlocks;
}

/**
 * 判断 block 是否属于「过程」块（思考 / 状态 / 工具调用）。
 *
 * 2026-11-24（用户反馈：以正文为准，思考与工具调用同一阶段内合并进树）：
 * 原实现只把 status / tool_call 视为过程块，思考块会把阶段切开 ——
 * 真实会话（`session_mwrf18pu00456e0f2b`）里一轮就有 20+ 个「思考」标题
 * 与 20+ 个工具组头交替出现。现在思考也并入同一阶段，由树统一收起。
 */
function isProcessBlock(block: MessageBlock): boolean {
  return (
    block.type === "thinking" ||
    block.type === "status" ||
    block.type === "tool_call"
  );
}

/**
 * 高风险工具名单（默认走完整 ToolExecutionGroup 卡片，不降级为小标签）
 * 判断标准：有副作用（写文件/执行命令/删数据/外发请求）的工具必须让用户看清楚。
 * 低风险工具（读文件/搜索/查询类）走 ToolInlineTags 行内小标签 + 点击展开。
 */
const HIGH_RISK_TOOL_NAMES = new Set<string>([
  // Shell / 进程
  "Bash",
  "bash",
  "shell",
  "run_command",
  "RunCommand",
  "kill_process",
  "KillProcess",
  // 文件写
  "write_file",
  "Write",
  "edit_file",
  "Edit",
  "delete_file",
  "DeleteFile",
  "apply_patch",
  "ApplyPatch",
  "move_file",
  "rename_file",
  // 外部网络副作用（web_fetch 是只读但可能触发外部日志，保留观察）
  "web_fetch",
  "WebFetch",
  // MCP 外部桥接
  "mcp_call",
  "run_mcp",
]);

function isHighRiskToolBlock(block: MessageBlock): boolean {
  if (block.type !== "tool_call" || !block.toolCall) return false;
  const name = block.toolCall.name ?? "";
  return HIGH_RISK_TOOL_NAMES.has(name);
}

/**
 * 将 blocks 中的连续「过程」块（思考 / 状态 / 工具调用）合并为一组：
 * - **默认全部隐藏**（2026-12-02 用户裁定方案 1）：只渲染一个「查看过程」入口，
 *   执行中 / 等待审批 / 失败 / 未成功 会在入口上直接标出；
 * - 点开后按组内容选择渲染形态：
 *   - 普通工具组 → ToolInlineTags 行内小标签（P2，详细过程移右侧会话日志）
 *   - 含思考 / 审批等待 / 高风险工具的组 → ToolExecutionGroup（多级树 + 审批交互）
 * - 纯 status / 多媒体展示 → 直接渲染 BlockRenderer
 * groupId 由 ChronologicalBlockBuilder 在流式构建时分配，
 * 或由 rebuildBlocksFromContent 在重建时分配，
 * 确保同一逻辑组（文本→工具调用→状态）始终共享相同 groupId，避免割裂。
 * 向后兼容：旧数据无 groupId 时回退到 toolCallId 分组。
 *
 * 2026-11-24：分组边界由「文本/思考」改为「正文等非过程块」——同一阶段内
 * 思考与工具调用共用一个组头，正文保持原样独立渲染（以正文为准）。
 */
function renderBlocksWithGroups(
  blocks: MessageBlock[],
  sessionId?: string,
  knownFilePaths?: string[],
  onQuestionResponse?: (content: string) => void,
  messageIsStreaming?: boolean,
  turnEnded?: boolean,
  hasToolEvidence?: boolean,
): React.ReactNode[] {
  const result: React.ReactNode[] = [];
  let i = 0;

  // 过程旁白折叠判据与真机依据见 chatMessageFold.ts
  const fold = msgFold.computeNarrationFold(blocks);

  const isGroupable = (idx: number): boolean => {
    const b = blocks[idx];
    if (!b) return false;
    return isProcessBlock(b) || msgFold.isNarrationText(b, idx, fold);
  };

  const getGroupKey = (b: MessageBlock): string | undefined => {
    return b.groupId || b.toolCallId || b.toolCall?.id;
  };

  /** P2-2 收敛：BlockRenderer 调用参数统一（原 3 处重复展开） */
  const renderBlock = (block: MessageBlock): React.ReactNode => (
    <BlockRenderer
      key={block.id}
      block={block}
      sessionId={sessionId}
      knownFilePaths={knownFilePaths}
      onQuestionResponse={onQuestionResponse}
      turnEnded={turnEnded}
      hasToolEvidence={hasToolEvidence}
    />
  );

  while (i < blocks.length) {
    const block = blocks[i];

    if (!isGroupable(i)) {
      result.push(renderBlock(block));
      i++;
      continue;
    }

    const toolBlocks: MessageBlock[] = [];
    const groupKey = getGroupKey(block);

    /**
     * 2026-11-24（用户反馈：以正文为准，思考与工具调用同阶段合并进树）：
     * 把**连续的过程块**（思考 / 状态 / 工具调用）归入同一组，遇到正文等
     * 非过程块才断开，由 `ToolExecutionGroup` 渲染为「组 → 每条步骤 → 详情」的树。
     * 多媒体展示类单独成组（图片/视频必须直接可见，不能混进折叠树）。
     *
     * 2026-12-06：过程旁白 text 块同样并入该组（见 `isNarrationText`）。
     */
    const isMediaBlock = (b: MessageBlock): boolean =>
      b.type === "tool_call" && isMediaDisplayToolName(b.toolCall?.name);
    if (isMediaBlock(block)) {
      toolBlocks.push(block);
      i++;
    } else {
      while (i < blocks.length && isGroupable(i) && !isMediaBlock(blocks[i])) {
        toolBlocks.push(blocks[i]);
        i++;
      }
    }

    // key 优先用第一个 block 的唯一 id，避免无 groupId 时多个 group 因相同 toolCallId 产生 key 冲突
    const firstBlockId = toolBlocks[0]?.id;
    const hasToolCall = toolBlocks.some((b) => b.type === "tool_call");

    // 纯 status 块（无 tool_call）直接渲染，不包装为 "工具执行" 组
    if (!hasToolCall) {
      for (const tb of toolBlocks) {
        // 上下文水位：收缩为紧凑标签。
        // CS02：判据为**结构化标记** `block.status === "watermark"`（唯一来源，见 chat-stream-chunk / EventBasedStreamAggregator）；
        // 禁止按 content 文本前缀判定 —— 压缩进度块的 content 同样以「上下文水位」开头
        // （streamMessageFlow `statusType: 'compaction'`），字符串匹配会把压缩块误判为水位标签。
        // `watermark` 字段缺失时（旧事件载荷）回落到 renderBlock 渲染原始状态块，不静默丢弃。
        if (tb.type === "status" && tb.status === "watermark" && tb.watermark) {
          result.push(<WatermarkTag key={tb.id} watermark={tb.watermark} />);
          continue;
        }
        result.push(renderBlock(tb));
      }
      continue;
    }

    // 多媒体展示类工具（图片/视频/音频）直接渲染，不包装为 "工具执行" 组
    // 用户需要直接看到内容，不应要求展开两层折叠
    const isMediaDisplay = toolBlocks.some(
      (b) => b.type === "tool_call" && isMediaDisplayToolName(b.toolCall?.name),
    );
    if (isMediaDisplay) {
      for (const tb of toolBlocks) {
        result.push(renderBlock(tb));
      }
      continue;
    }

    // 审批等待组：保留完整交互（琥珀徽标 + 审批操作），走 ToolExecutionGroup
    const hasPendingApproval = toolBlocks.some(
      (b) => b.type === "tool_call" && b.toolCall?.pendingApproval,
    );
    // 高风险工具组：副作用大（写文件/Bash/MCP 等），默认走完整卡片让用户能直接看到 args/result
    const hasHighRiskTool = toolBlocks.some(isHighRiskToolBlock);
    // 含思考的组：思考行只能落在树里（ToolInlineTags 不渲染思考块，降级会丢内容）
    const hasThinking = toolBlocks.some((b) => b.type === "thinking");
    // 含过程旁白的组：ToolInlineTags 只渲染工具标签，旁白文本会丢失 ⇒ 必须走完整树
    const hasNarrationText = toolBlocks.some((b) => b.type === "text");
    // 2026-12-02（用户裁定方案 1）：过程组默认完全隐藏，只留「查看过程」入口。
    // 点开后仍按原口径选择渲染形态（完整树 / 行内标签），不改变既有展开行为。
    result.push(
      <ProcessGroupGate
        key={`tool-group-${firstBlockId || groupKey || i}`}
        blocks={toolBlocks}
        isStreaming={messageIsStreaming}
        variant={
          hasPendingApproval ||
          hasHighRiskTool ||
          hasThinking ||
          hasNarrationText
            ? "full"
            : "inline"
        }
      />,
    );
  }
  return result;
}
export default ChatMessageMemo;
