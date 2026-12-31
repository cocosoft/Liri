/**
 * OfficeChatPanel — 右侧 AI 辅助聊天面板（25%）
 * 消息持久化 + 清空对话 + 抽屉关闭 + 排队提示 + chatDirty 保护 + backdrop 遮罩
 */

import {
  useEffect,
  useRef,
  useState,
  useCallback,
  useMemo,
  type FormEvent,
} from "react";
import { useTranslation } from "react-i18next";
import { useOfficeStore, type ChatMessage } from "../../../stores/officeStore";
import ApprovalDock from "../../ChatArea/ApprovalDock";
import MarkdownRenderer from "../../ChatArea/MarkdownRenderer";
import { OfficeEditCard } from "./OfficeEditCard";
import {
  contextRefFromFile,
  formatAnchorLabel,
  formatFocusTargetLabel,
  inferOfficeFileExt,
  splitOfficeMessageSegments,
  OFFICE_CONTEXT_MAX_REFS,
  type OfficeContextRef,
  type OfficeFocusTarget,
  type OfficeViewAnchor,
} from "./officeContext";

/** localStorage 存储键 */
const CHAT_STORAGE_KEY = "liri-office-chat-messages";
/** 聊天消息上限 */
const OFFICE_CHAT_MAX_MESSAGES = 50;

/** 从 localStorage 恢复消息 */
function loadMessages(): ChatMessage[] {
  try {
    const raw = localStorage.getItem(CHAT_STORAGE_KEY);
    if (!raw) return [];
    const msgs = JSON.parse(raw) as ChatMessage[];
    return msgs.slice(-OFFICE_CHAT_MAX_MESSAGES);
  } catch {
    return [];
  }
}

/** 持久化消息到 localStorage */
function saveMessages(msgs: ChatMessage[]) {
  try {
    localStorage.setItem(
      CHAT_STORAGE_KEY,
      JSON.stringify(msgs.slice(-OFFICE_CHAT_MAX_MESSAGES)),
    );
  } catch {
    // localStorage 满时静默失败
  }
}

interface OfficeChatPanelProps {
  /** 是否显示遮罩（抽屉模式） */
  showBackdrop?: boolean;
  /** 关闭抽屉回调 */
  onClose?: () => void;
  /** 是否为抽屉模式（显示收起按钮） */
  drawerMode?: boolean;
  /** 用户发送消息回调（接入 AI；附带当前文件上下文引用） */
  onSendMessage?: (message: string, contextRefs: OfficeContextRef[]) => void;
  /** 办公专用会话 ID（用于内联展示该会话的待审批停靠栏） */
  sessionId?: string | null;
}

export function OfficeChatPanel({
  showBackdrop = false,
  onClose,
  drawerMode = false,
  onSendMessage,
  sessionId,
}: OfficeChatPanelProps) {
  const { t } = useTranslation();
  const messagesEndRef = useRef<HTMLDivElement>(null);

  const {
    chatMessages,
    pendingMessage,
    selectedFile,
    previewAnchor,
    fileList,
    editSessions,
    composerRefs,
    setChatDirty,
    addChatMessage,
    clearChatMessages,
    restoreChatMessages,
    addComposerContextRef,
    removeComposerContextRef,
    clearComposerRefs,
    requestPreviewFocus,
    generationStatus,
  } = useOfficeStore();
  const isGenerating = generationStatus.active;

  const [input, setInput] = useState("");
  /** 跳过首次挂载和恢复时的自动滚动，仅在新增消息时滚动 */
  const skipScrollRef = useRef(true);
  /** 本次是否暂不附带当前文件上下文（切换文件或发送后恢复） */
  const [contextDismissed, setContextDismissed] = useState(false);
  /** 多文件引用选择浮层（@ 触发或「＋ 引用文件」打开） */
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerQuery, setPickerQuery] = useState("");
  const [pickerFromInput, setPickerFromInput] = useState(false);
  /** 达到引用上限提示 */
  const [limitNotice, setLimitNotice] = useState(false);
  /** 已更新文件入口点击后文件不可用的提示 */
  const [missingUpdatedFile, setMissingUpdatedFile] = useState<string | null>(
    null,
  );
  const [draftActionError, setDraftActionError] = useState<string | null>(null);
  const selectedFileId = selectedFile?.id ?? null;
  useEffect(() => {
    setContextDismissed(false);
  }, [selectedFileId]);
  const anchorLabel = previewAnchor ? formatAnchorLabel(previewAnchor) : "";
  const fileIdSet = useMemo(
    () => new Set(fileList.map((item) => item.id)),
    [fileList],
  );
  const pickerCandidates = useMemo(() => {
    const query = pickerQuery.trim().toLowerCase();
    return fileList
      .filter(
        (item) => !query || item.name.toLowerCase().includes(query),
      )
      .slice(0, 8);
  }, [fileList, pickerQuery]);
  /** 与当前文件相关的动态快捷指令（按扩展名/选区裁剪） */
  const fileQuickActions = useMemo(() => {
    if (!selectedFile) return [];
    type FileQuickAction = {
      key: string;
      label: string;
      prompt: string;
      anchor: OfficeViewAnchor | null;
      source: "current-file" | "selection";
    };
    const ext = inferOfficeFileExt(selectedFile.name);
    const actions: FileQuickAction[] = [];
    if (ext === "xlsx") {
      actions.push({
        key: "xlsx-summary",
        label: t("office.quickSummaryAction", "总结当前文件"),
        prompt: t("office.quickSummaryPrompt", "请总结这份文件的主要内容："),
        anchor: previewAnchor,
        source: "current-file",
      });
      if (previewAnchor?.kind === "xlsx" && previewAnchor.range) {
        actions.push({
          key: "xlsx-selection",
          label: t("office.quickExplainSelectionAction", "解释当前选区"),
          prompt: t(
            "office.quickExplainSelectionPrompt",
            "请帮我解释选区「{{range}}」：",
            { range: formatAnchorLabel(previewAnchor) },
          ),
          anchor: previewAnchor,
          source: "selection",
        });
      }
      actions.push({
        key: "xlsx-chart",
        label: t("office.quickChartAdviceAction", "生成图表建议"),
        prompt: t(
          "office.quickChartAdvicePrompt",
          "请基于当前表格给出图表建议：",
        ),
        anchor: previewAnchor,
        source: "current-file",
      });
    } else if (ext === "pptx") {
      actions.push({
        key: "pptx-summary",
        label: t("office.quickSummaryAction", "总结当前文件"),
        prompt: t("office.quickSummaryPrompt", "请总结这份文件的主要内容："),
        anchor: previewAnchor,
        source: "current-file",
      });
      const page =
        previewAnchor?.kind === "pptx" ? previewAnchor.slideIndex + 1 : null;
      actions.push({
        key: "pptx-slide-check",
        label: t("office.quickCheckSlideAction", "检查当前页问题"),
        prompt:
          page !== null
            ? t(
                "office.quickCheckSlidePrompt",
                "请帮我检查第 {{page}} 页存在的问题：",
                { page },
              )
            : t("office.quickCheckSlidePromptPlain", "请帮我检查这一页存在的问题："),
        anchor: previewAnchor,
        source: "selection",
      });
    } else if (ext === "docx") {
      actions.push({
        key: "docx-summary",
        label: t("office.quickSummaryAction", "总结当前文件"),
        prompt: t("office.quickSummaryPrompt", "请总结这份文件的主要内容："),
        anchor: previewAnchor,
        source: "current-file",
      });
    }
    return actions;
  }, [selectedFile, previewAnchor, t]);

  /** 初始化：从 localStorage 恢复 */
  useEffect(() => {
    if (chatMessages.length === 0) {
      const saved = loadMessages();
      if (saved.length > 0) {
        restoreChatMessages(saved);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 消息变更 → 持久化 */
  useEffect(() => {
    if (chatMessages.length > 0) {
      saveMessages(chatMessages);
    }
  }, [chatMessages]);

  /** 自动滚到底部（跳过挂载和恢复时的首次触发） */
  useEffect(() => {
    if (skipScrollRef.current) {
      skipScrollRef.current = false;
      return;
    }
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [chatMessages]);

  /** 生成唯一 ID */
  const genId = () =>
    `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  /** 发送消息 */
  const handleSend = useCallback(
    (e?: FormEvent) => {
      e?.preventDefault();
      const text = input.trim();
      if (!text) return;

      // 失效引用（文件已从列表删除）不再发送，仅保留仍可用的引用
      const explicitRefs = composerRefs.filter(
        (ref) => fileList.length === 0 || fileIdSet.has(ref.file.id),
      );
      const contextRefs: OfficeContextRef[] = [...explicitRefs];
      const currentFileReferenced = explicitRefs.some(
        (ref) => ref.file.id === selectedFile?.id,
      );
      if (
        selectedFile &&
        !contextDismissed &&
        !currentFileReferenced &&
        contextRefs.length < OFFICE_CONTEXT_MAX_REFS
      ) {
        contextRefs.unshift(
          contextRefFromFile(selectedFile, previewAnchor, {
            source: "current-file",
          }),
        );
      }
      if (contextRefs.length > OFFICE_CONTEXT_MAX_REFS) {
        contextRefs.length = OFFICE_CONTEXT_MAX_REFS;
      }

      const userMsg: ChatMessage = {
        id: genId(),
        role: "user",
        content: text,
        timestamp: Date.now(),
        ...(contextRefs.length > 0 ? { contextRefs } : {}),
      };
      addChatMessage(userMsg);
      setInput("");
      setChatDirty(false);
      setContextDismissed(false);
      clearComposerRefs();
      setPickerOpen(false);
      setPickerQuery("");
      setPickerFromInput(false);
      setLimitNotice(false);

      onSendMessage?.(text, contextRefs);
    },
    [
      input,
      selectedFile,
      previewAnchor,
      contextDismissed,
      composerRefs,
      fileList,
      fileIdSet,
      addChatMessage,
      clearComposerRefs,
      setChatDirty,
      onSendMessage,
    ],
  );

  /** 清空对话 */
  const handleClear = useCallback(() => {
    if (!window.confirm(t("office.confirmClearChat", "确定要清空所有对话吗？")))
      return;
    clearChatMessages();
    clearComposerRefs();
    localStorage.removeItem(CHAT_STORAGE_KEY);
  }, [clearChatMessages, clearComposerRefs, t]);

  /** 输入变更（检测末尾 @ 触发文件引用选择；生成中不响应引用编辑） */
  const handleInputChange = (value: string) => {
    setInput(value);
    setChatDirty(value.trim().length > 0);
    if (isGenerating) return;
    const mention = /@([^\s@]*)$/.exec(value);
    if (mention) {
      setPickerOpen(true);
      setPickerQuery(mention[1] ?? "");
      setPickerFromInput(true);
    } else if (pickerFromInput) {
      setPickerOpen(false);
      setPickerQuery("");
      setPickerFromInput(false);
    }
  };

  /** 从文件选择浮层添加一条文件引用 */
  const handlePickFile = (candidate: (typeof fileList)[number]) => {
    if (isGenerating) return;
    const anchor =
      candidate.id === selectedFile?.id ? previewAnchor : null;
    const ref = contextRefFromFile(candidate, anchor, {
      source: "file-picker",
    });
    if (!addComposerContextRef(ref)) {
      setLimitNotice(true);
      return;
    }
    setLimitNotice(false);
    if (pickerFromInput) {
      const nextInput = input.replace(/@[^\s@]*$/, "");
      setInput(nextInput);
      setChatDirty(nextInput.trim().length > 0);
    }
    setPickerOpen(false);
    setPickerQuery("");
    setPickerFromInput(false);
  };

  /** 切换多文件引用选择浮层 */
  const togglePicker = () => {
    if (isGenerating) return;
    setPickerOpen((open) => !open);
    setPickerQuery("");
    setPickerFromInput(false);
  };

  /** 点击动态快捷指令：设置对应引用并预填提示词 */
  const handleQuickFileAction = (action: {
    anchor: OfficeViewAnchor | null;
    prompt: string;
    source: "current-file" | "selection";
  }) => {
    if (isGenerating || !selectedFile) return;
    const ref = contextRefFromFile(selectedFile, action.anchor, {
      source: action.source,
    });
    if (!addComposerContextRef(ref)) {
      setLimitNotice(true);
      return;
    }
    setLimitNotice(false);
    setContextDismissed(false);
    setInput(action.prompt);
    setChatDirty(action.prompt.trim().length > 0);
  };

  /** 渲染消息正文：助手回答定位标记转为 chip，非法或文件不存在时降级普通文本 */
  const renderMessageContent = (msg: ChatMessage) => {
    if (msg.role !== "assistant") return msg.content;
    const locators: Array<{
      fileRef: string;
      target: OfficeFocusTarget;
    }> = [];
    let markdown = "";
    for (const segment of splitOfficeMessageSegments(msg.content)) {
      if (segment.type === "text") {
        markdown += segment.text;
        continue;
      }
      if (!fileIdSet.has(segment.fileRef)) {
        markdown += segment.raw;
        continue;
      }
      const index = locators.length;
      locators.push({ fileRef: segment.fileRef, target: segment.target });
      // 转成安全锚点链接，经 renderLink 还原为定位 chip，同时保留 Markdown 块结构
      markdown += `[office-locator-${index}](#office-locator-${index})`;
    }
    return (
      <div className="office-chat-markdown min-w-0 [&_h1]:text-base [&_h2]:text-base [&_h3]:text-sm [&_h4]:text-sm [&_h5]:text-sm [&_h6]:text-sm [&_table]:min-w-[480px] [&_th]:whitespace-nowrap [&_th]:px-2 [&_td]:px-2 [&_td]:align-top">
        <MarkdownRenderer
          content={markdown}
          renderLink={(_label, href) => {
            const matched = /^#office-locator-(\d+)$/.exec(href);
            if (!matched) return null;
            const locator = locators[Number(matched[1])];
            if (!locator) return null;
            return (
              <button
                type="button"
                data-testid="office-locator-chip"
                onClick={() =>
                  requestPreviewFocus(locator.fileRef, locator.target)
                }
                title={formatFocusTargetLabel(
                  locator.fileRef,
                  locator.target,
                )}
                className="mx-0.5 inline-flex max-w-full items-center gap-0.5 rounded bg-blue-50 px-1.5 py-0.5 align-baseline text-[11px] text-blue-600 underline decoration-blue-300 underline-offset-2 hover:bg-blue-100 dark:bg-blue-950/40 dark:text-blue-300"
              >
                📍{" "}
                <span className="truncate">
                  {formatFocusTargetLabel(locator.fileRef, locator.target)}
                </span>
              </button>
            );
          }}
        />
      </div>
    );
  };

  /** 快捷指令 */
  const quickActions = [
    {
      label: t("office.createDoc", "创建文档"),
      prompt: "请帮我创建一份文档：",
    },
    {
      label: t("office.createTable", "创建表格"),
      prompt: "请帮我创建一份表格：",
    },
    {
      label: t("office.createPpt", "创建演示"),
      prompt: "请帮我创建一份演示文稿：",
    },
  ];

  return (
    <div
      className="h-full flex flex-col bg-white dark:bg-gray-950 border-l border-gray-200 dark:border-gray-700"
      role="region"
      aria-label={t("office.aiAssistant", "AI 辅助")}
    >
      {/* Backdrop 遮罩（抽屉模式） */}
      {showBackdrop && (
        <div
          className="fixed inset-0 bg-black/30 z-[999]"
          onClick={onClose}
          aria-label={t("office.closeAiPanel", "关闭AI面板")}
        />
      )}

      {/* ChatHeader */}
      <div className="flex items-center justify-between px-3 py-2.5 border-b border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900">
        <div className="flex items-center gap-2">
          {drawerMode && (
            <button
              onClick={onClose}
              className="text-sm text-gray-500 hover:text-gray-700 dark:hover:text-gray-300 p-0.5"
              aria-label={t("office.closeAiPanel", "关闭AI面板")}
            >
              ←
            </button>
          )}
          <span className="text-sm font-semibold text-gray-900 dark:text-white">
            💬 {t("office.aiAssistant", "AI 助手")}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <button
            onClick={handleClear}
            className="text-xs text-gray-400 hover:text-gray-600 dark:hover:text-gray-300"
            title={t("office.clearChat", "清空对话")}
            aria-label={t("office.clearChat", "清空对话")}
          >
            🗑️
          </button>
        </div>
      </div>

      {/* 当前文件上下文栏 */}
      {selectedFile && (
        <div
          data-testid="office-context-bar"
          className="flex items-center justify-between gap-2 border-b border-gray-200 dark:border-gray-700 bg-blue-50/60 dark:bg-blue-950/30 px-3 py-1.5 text-xs text-gray-600 dark:text-gray-300"
        >
          {contextDismissed ? (
            <>
              <span className="truncate">
                {t("office.fileContextIgnored", "已忽略当前文件上下文")}
              </span>
              <button
                type="button"
                disabled={isGenerating}
                onClick={() => setContextDismissed(false)}
                className="shrink-0 text-blue-600 hover:underline disabled:opacity-40 disabled:cursor-not-allowed dark:text-blue-400"
              >
                {t("office.restoreFileContext", "恢复")}
              </button>
            </>
          ) : (
            <>
              <div className="min-w-0 flex-1">
                <div
                  className="truncate font-medium"
                  title={selectedFile.name}
                >
                  📎 {t("office.currentFileContext", "当前文件")}：
                  {selectedFile.name}
                </div>
                {anchorLabel && (
                  <div
                    data-testid="office-context-anchor"
                    className="truncate text-[11px] text-gray-400 dark:text-gray-500"
                  >
                    {anchorLabel}
                  </div>
                )}
              </div>
              <button
                type="button"
                disabled={isGenerating}
                onClick={() => setContextDismissed(true)}
                aria-label={t("office.dismissFileContext", "本次不附带")}
                title={t("office.dismissFileContext", "本次不附带")}
                className="shrink-0 text-gray-400 hover:text-gray-600 disabled:opacity-40 disabled:cursor-not-allowed dark:hover:text-gray-300"
              >
                ×
              </button>
            </>
          )}
        </div>
      )}

      {/* ChatMessages */}
      <div className="flex-1 min-h-0 overflow-y-auto px-3 py-2 space-y-3">
        {chatMessages.length === 0 ? (
          <ChatWelcome
            quickActions={quickActions}
            onActionClick={(prompt) => {
              setInput(prompt);
              setChatDirty(true);
            }}
          />
        ) : (
          chatMessages.map((msg) => (
            <div
              key={msg.id}
              className={`flex flex-col ${
                msg.role === "user" ? "items-end" : "items-start"
              }`}
            >
              {msg.role === "user" && msg.contextRefs?.length ? (
                <div className="mb-1 flex max-w-[85%] flex-wrap justify-end gap-1">
                  {msg.contextRefs.map((ref) => (
                    <span
                      key={ref.id}
                      data-testid="office-message-context-ref"
                      className="truncate rounded bg-blue-50 dark:bg-blue-950/40 px-1.5 py-0.5 text-[10px] text-blue-600 dark:text-blue-300"
                      title={ref.file.name}
                    >
                      📎 {ref.file.name}
                      {ref.anchor ? ` · ${formatAnchorLabel(ref.anchor)}` : ""}
                    </span>
                  ))}
                </div>
              ) : null}
              <div
                className={`max-w-[85%] px-3 py-1.5 rounded-xl text-sm ${
                  msg.role === "user"
                    ? "whitespace-pre-wrap bg-blue-600 text-white"
                    : "whitespace-normal break-words bg-gray-100 text-gray-900 dark:bg-gray-800 dark:text-white"
                }`}
              >
                {renderMessageContent(msg)}
              </div>
              {msg.role === "assistant" && msg.updatedFiles?.length ? (
                <div className="mt-1 max-w-[85%]">
                  <div className="flex flex-wrap gap-1">
                    {msg.updatedFiles.map((fileName) => (
                      <button
                        key={fileName}
                        type="button"
                        data-testid="office-updated-file"
                        onClick={() => {
                          const opened = requestPreviewFocus(fileName);
                          setMissingUpdatedFile(opened ? null : fileName);
                        }}
                        className="rounded border border-green-200 bg-green-50 px-1.5 py-0.5 text-[10px] text-green-700 hover:bg-green-100 dark:border-green-800 dark:bg-green-950/40 dark:text-green-300"
                      >
                        {t(
                          "office.fileUpdatedView",
                          "已更新 {{name}}（点击查看）",
                          { name: fileName },
                        )}
                      </button>
                    ))}
                  </div>
                  {missingUpdatedFile && (
                    <div
                      data-testid="office-updated-file-missing"
                      role="status"
                      className="mt-1 text-[10px] text-amber-600 dark:text-amber-400"
                    >
                      {t(
                        "office.fileUnavailableDetail",
                        "文件「{{name}}」不可用（可能已删除或重命名）",
                        { name: missingUpdatedFile },
                      )}
                    </div>
                  )}
                </div>
              ) : null}
              {msg.role === "assistant" && msg.editCards?.length ? (
                <div className="flex w-full max-w-[85%] flex-col">
                  {msg.editCards.map((card) => {
                    const session = editSessions[card.fileName];
                    const canUndoStep =
                      card.saveMode === "draft" &&
                      Boolean(card.editSessionId) &&
                      session?.status === "active" &&
                      session.revision === card.revision &&
                      session.revision > 0;
                    return (
                      <OfficeEditCard
                        key={card.id}
                        card={card}
                        onFocus={(fileName, target) => {
                          const opened = requestPreviewFocus(fileName, target);
                          setMissingUpdatedFile(opened ? null : fileName);
                        }}
                        {...(canUndoStep
                          ? {
                              onUndoStep: () => {
                                void (async () => {
                                  const result = await useOfficeStore
                                    .getState()
                                    .undoEditSession(card.fileName);
                                  if (!result.ok) {
                                    setDraftActionError(
                                      result.error ??
                                        t(
                                          "office.draftUndoFailed",
                                          "撤销草稿操作失败",
                                        ),
                                    );
                                    return;
                                  }
                                  setDraftActionError(null);
                                  useOfficeStore
                                    .getState()
                                    .setPreviewState("loading");
                                })();
                              },
                            }
                          : {})}
                      />
                    );
                  })}
                  {draftActionError && (
                    <div
                      role="alert"
                      data-testid="office-draft-card-error"
                      className="mt-1 text-[10px] text-red-600 dark:text-red-400"
                    >
                      {draftActionError}
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          ))
        )}
        {isGenerating && (
          <div
            data-testid="office-ai-thinking"
            role="status"
            className="flex justify-start"
          >
            <div className="max-w-[85%] rounded-xl bg-gray-100 px-3 py-1.5 text-sm text-gray-500 animate-pulse dark:bg-gray-800 dark:text-gray-400">
              {generationStatus.progress ||
                t("office.generatingProgress", "AI 正在处理您的请求...")}
            </div>
          </div>
        )}
        <div ref={messagesEndRef} />
      </div>

      {/* 排队提示 */}
      {pendingMessage && (
        <div className="px-3 py-1.5 text-xs text-center text-gray-500 bg-yellow-50 dark:bg-yellow-950 dark:text-yellow-400">
          {t("office.generationQueued", "正在生成中，您的消息已排队...")}
        </div>
      )}

      {/* 办公会话待审批停靠栏（工具调用需审批时直接在面板内处理） */}
      {sessionId && <ApprovalDock sessionId={sessionId} fluid />}

      {/* 与当前文件相关的动态快捷指令 */}
      {selectedFile && fileQuickActions.length > 0 && (
        <div
          data-testid="office-quick-actions"
          className="flex flex-wrap gap-1 border-t border-gray-200 dark:border-gray-700 px-2 pt-1.5"
        >
          {fileQuickActions.map((action) => (
            <button
              key={action.key}
              type="button"
              data-testid="office-quick-action"
              disabled={isGenerating}
              onClick={() => handleQuickFileAction(action)}
              className="rounded-full border border-gray-200 px-2 py-0.5 text-[11px] text-gray-600 hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
            >
              {action.label}
            </button>
          ))}
        </div>
      )}

      {/* 显式引用芯片 + 多文件引用入口 */}
      {(composerRefs.length > 0 || fileList.length > 0 || limitNotice) && (
        <div
          data-testid="office-composer-refs"
          className="border-t border-gray-200 dark:border-gray-700 px-2 py-1.5"
        >
          <div className="flex flex-wrap items-center gap-1">
            {composerRefs.map((ref) => {
              const unavailable =
                fileList.length > 0 && !fileIdSet.has(ref.file.id);
              const label = formatAnchorLabel(ref.anchor);
              return (
                <span
                  key={ref.id}
                  data-testid="office-composer-ref"
                  title={
                    unavailable
                      ? t("office.contextRefUnavailable", "文件不可用")
                      : ref.file.name
                  }
                  className={`inline-flex max-w-full items-center gap-1 rounded px-1.5 py-0.5 text-[11px] ${
                    unavailable
                      ? "bg-red-50 text-red-500 dark:bg-red-950/40 dark:text-red-300"
                      : "bg-blue-50 text-blue-600 dark:bg-blue-950/40 dark:text-blue-300"
                  }`}
                >
                  <span className="truncate">
                    {unavailable ? "⚠ " : "📎 "}
                    {ref.file.name}
                    {label ? ` · ${label}` : ""}
                  </span>
                  <button
                    type="button"
                    disabled={isGenerating}
                    onClick={() => {
                      removeComposerContextRef(ref.id);
                      setLimitNotice(false);
                    }}
                    aria-label={`${t("office.removeContextRef", "移除引用")} ${ref.file.name}`}
                    title={t("office.removeContextRef", "移除引用")}
                    className="shrink-0 text-gray-400 hover:text-gray-600 disabled:opacity-40 disabled:cursor-not-allowed dark:hover:text-gray-300"
                  >
                    ×
                  </button>
                </span>
              );
            })}
            {fileList.length > 0 && (
              <button
                type="button"
                data-testid="office-context-add"
                disabled={isGenerating}
                onClick={togglePicker}
                aria-expanded={pickerOpen}
                title={t("office.addFileContext", "引用其他文件")}
                className="rounded border border-dashed border-gray-300 px-1.5 py-0.5 text-[11px] text-gray-500 hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed dark:border-gray-700 dark:text-gray-400 dark:hover:bg-gray-800"
              >
                ＋ {t("office.addFileContext", "引用其他文件")}
              </button>
            )}
          </div>
          {(limitNotice || composerRefs.length >= OFFICE_CONTEXT_MAX_REFS) && (
            <div
              data-testid="office-context-limit"
              role="status"
              className="mt-1 text-[11px] text-amber-600 dark:text-amber-400"
            >
              {t("office.contextRefLimit", "单条消息最多引用 5 个文件")}
            </div>
          )}
        </div>
      )}

      {/* 多文件引用选择浮层 */}
      {pickerOpen && (
        <div
          data-testid="office-context-picker"
          className="border-t border-gray-200 dark:border-gray-700 px-2 py-1.5"
        >
          <div className="mb-1 text-[11px] text-gray-400">
            {t("office.pickFileContext", "选择要引用的文件")}
          </div>
          {pickerCandidates.length === 0 ? (
            <div className="px-1 py-1 text-xs text-gray-400">
              {t("office.noMatchingFiles", "没有匹配的文件")}
            </div>
          ) : (
            <div className="max-h-40 space-y-0.5 overflow-auto">
              {pickerCandidates.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handlePickFile(item)}
                  title={item.name}
                  data-testid="office-context-picker-item"
                  disabled={isGenerating}
                  className="flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-xs text-gray-700 hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed dark:text-gray-200 dark:hover:bg-gray-800"
                >
                  <span className="truncate">📄 {item.name}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ChatInput */}
      <form
        onSubmit={handleSend}
        className="border-t border-gray-200 dark:border-gray-700 p-2"
      >
        <div className="flex gap-2">
          <input
            type="text"
            value={input}
            onChange={(e) => handleInputChange(e.target.value)}
            placeholder={
              selectedFile && !contextDismissed
                ? t(
                    "office.chatPlaceholderWithFile",
                    "询问关于「{{name}}」的问题…",
                    { name: selectedFile.name },
                  )
                : t(
                    "office.chatPlaceholder",
                    "输入指令，让 AI 帮你处理文档...",
                  )
            }
            data-office-chat-input
            className="flex-1 px-2.5 py-1.5 text-sm border border-gray-200 
              dark:border-gray-700 rounded-lg bg-white dark:bg-gray-800 
              text-gray-900 dark:text-white placeholder-gray-400
              focus:outline-none focus:ring-1 focus:ring-blue-400"
            aria-label={t("office.chatInput", "输入消息")}
          />
          <button
            type="submit"
            disabled={!input.trim()}
            className="px-3 py-1.5 text-sm bg-blue-600 text-white rounded-lg 
              hover:bg-blue-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            aria-label={t("office.send", "发送")}
          >
            {t("office.send", "发送")}
          </button>
        </div>
      </form>
    </div>
  );
}

/** ChatWelcome — 欢迎语 + 快捷指令 */
function ChatWelcome({
  quickActions,
  onActionClick,
}: {
  quickActions: Array<{ label: string; prompt: string }>;
  onActionClick: (prompt: string) => void;
}) {
  const { t } = useTranslation();

  return (
    <div className="flex flex-col items-center justify-center h-full text-center px-4">
      <div className="text-2xl mb-3" aria-hidden="true">
        💬
      </div>
      <p className="text-sm text-gray-500 dark:text-gray-400 mb-2">
        {t("office.aiWelcome", "我可以帮你创建/编辑文档...")}
      </p>
      <div className="flex flex-col gap-1.5 mt-3">
        {quickActions.map((action) => (
          <button
            key={action.label}
            onClick={() => onActionClick(action.prompt)}
            className="px-3 py-1.5 text-xs border border-gray-200 dark:border-gray-700 
              rounded-lg hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors 
              text-gray-600 dark:text-gray-400"
          >
            {action.label}
          </button>
        ))}
      </div>
    </div>
  );
}
