import React, {
  useState,
  useRef,
  useEffect,
  useMemo,
  useCallback,
} from "react";
import { useTranslation } from "react-i18next";
import { useChatStore } from "../../stores/chat";
import { useShallow } from "zustand/shallow";
import {
  selectIsSessionSending,
  selectIsSessionStreaming,
  selectSessionMessageQueue,
} from "@/stores/chat/sessionScopedState";
import { useSessionStore } from "../../stores/sessionStore";
import { useConfigStore } from "../../stores/configStore";
import { useNavigationStore } from "../../stores/navigationStore";
import { useRootStore } from "../../stores/root-store";
import { useVoiceStore } from "../../stores/voiceStore";
import { useFeatureFlagStore } from "../../stores/featureFlags";
import { chatService } from "../../services/chatService";
import { sessionService } from "../../services/sessionService";
import {
  fetchArtifacts,
  fetchProjectContext,
} from "../../services/projectArtifactService";
import { registerComposerInsert } from "../../lib/composerBridge";
import type { VoiceInputHandle } from "../VoiceInputButton";
import CameraCaptureModal from "./CameraCaptureModal";
import type { FileAttachmentBarHandle } from "./FileAttachmentBar";
import { SLASH_COMMANDS } from "./SlashCommandMenu";
import type { MentionItem } from "./MentionMenu";
import { useChatDraft } from "./useChatDraft";
import { useChatInputAttachments } from "./useChatInputAttachments";
import { useChatInputSubmit } from "./useChatInputSubmit";
import ChatInputAttachments from "./ChatInputAttachments";
import ChatInputOverlays from "./ChatInputOverlays";
import ChatInputToolbar from "./ChatInputToolbar";
import { parseSessionReferencesFromText } from "../../utils/sessionReference";
import ConfirmDialog from "../common/ConfirmDialog";
import { type ReplyMode } from "./replyModeOptions";
import { resolveReplyModeFromSession } from "./replyModeSession";
import { handleClientError } from "../../utils/handleError";
import type { Message } from "../../types";

function ChatInput({ fluid = false }: { fluid?: boolean }) {
  const { t } = useTranslation();
  const [showCommands, setShowCommands] = useState(false);
  const [commandIndex, setCommandIndex] = useState(0);
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const [showUploadMenu, setShowUploadMenu] = useState(false);
  const [showCameraCapture, setShowCameraCapture] = useState(false);
  const [chatMode, setChatMode] = useState<ReplyMode>("auto");
  /** P1（2026-12-02）：研究模式遇到附件/图片/引用回复时的显式确认（禁止静默降级） */
  const [researchFallbackSource, setResearchFallbackSource] = useState<
    "submit" | "voice" | null
  >(null);
  /** 同一次提交内的"已确认按普通对话继续"标记（只影响本轮，不改变选择器状态） */
  const researchFallbackConfirmedRef = useRef(false);
  /** 语音提交被确认拦下时的待发送文本 */
  const pendingVoiceTextRef = useRef("");
  /**
   * P2a（2026-12-02）：本组件刚创建/切换到的会话 id —— 首次同步时跳过，
   * 避免把用户刚选好的档位覆盖回新会话的默认 `auto`。
   */
  const skipModeSyncSessionIdRef = useRef<string | null>(null);
  /** @ 引用自动补全状态 */
  const [showMentions, setShowMentions] = useState(false);
  const [mentionQuery, setMentionQuery] = useState("");
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionStartPos, setMentionStartPos] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileBarRef = useRef<FileAttachmentBarHandle>(null);
  const uploadMenuRef = useRef<HTMLDivElement>(null);
  const wasShowingCommandsRef = useRef(false);
  const voiceBtnRef = useRef<VoiceInputHandle>(null);
  /** CG3: Steering — 任务执行中注入指导 */
  const [showSteering, setShowSteering] = useState(false);
  const [steeringText, setSteeringText] = useState("");
  const steeringInputRef = useRef<HTMLInputElement>(null);
  /** R3 修复：流式（非排队模式）阻止发送时给用户可见提示，避免"输入被静默丢弃" */
  const [streamBlockedHint, setStreamBlockedHint] = useState(false);
  const streamBlockedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** 闪烁提示"正在回复中"（2.5s 后自动消失） */
  const flashStreamBlocked = useCallback(() => {
    setStreamBlockedHint(true);
    if (streamBlockedTimer.current) clearTimeout(streamBlockedTimer.current);
    streamBlockedTimer.current = setTimeout(() => {
      setStreamBlockedHint(false);
      streamBlockedTimer.current = null;
    }, 2500);
  }, []);

  /** textarea 自动扩展高度 */
  const autoGrow = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "44px";
    el.style.height = Math.min(el.scrollHeight, 200) + "px";
  }, []);
  // P0-5：精准 selector 订阅（避免流式期间无关字段变化触发本组件重渲染）
  const currentSid = useSessionStore((s) => s.currentSession?.id);
  const streamMessage = useChatStore((s) => s.streamMessage);
  const isSending = useChatStore((s) => selectIsSessionSending(s, currentSid));
  const isStreaming = useChatStore((s) =>
    selectIsSessionStreaming(s, currentSid),
  );
  const isUploading = useChatStore((s) => s.isUploading);
  // P2-3: 会话级待回答 question 标记 —— 有 pending question 时输入框显示"请先回答"提示
  const hasPendingQuestion = useChatStore(
    useShallow((s) => s.hasPendingQuestion),
  );
  const pendingQuestionActive = Boolean(
    currentSid && hasPendingQuestion[currentSid],
  );
  const clearSessionMessages = useChatStore((s) => s.clearSessionMessages);
  const messageQueue = useChatStore(
    useShallow((s) => selectSessionMessageQueue(s.messageQueue, currentSid)),
  );
  const stopMessage = useChatStore((s) => s.stopMessage);
  const sessionFiles = useChatStore(useShallow((s) => s.sessionFiles));
  const { currentSession, createSession } = useSessionStore();
  const { config } = useConfigStore();
  const setActivePage = useNavigationStore((s) => s.setActivePage);
  const messageQueueEnabled = useFeatureFlagStore((s) => s.flags.message_queue);
  const voiceIsRecording = useVoiceStore((s) => s.isRecording);
  const projectId = useRootStore((s) => s.moduleContext.projectId);

  // 项目引用条目（资料 + 成果）
  const [projectMentionItems, setProjectMentionItems] = useState<MentionItem[]>(
    [],
  );

  // 项目上下文变化时加载引用条目
  useEffect(() => {
    if (!projectId) {
      setProjectMentionItems([]);
      return;
    }
    let cancelled = false;
    async function load() {
      try {
        const [context, artifacts] = await Promise.all([
          fetchProjectContext(projectId!),
          fetchArtifacts(projectId!, "output"),
        ]);
        if (cancelled) return;
        const items: MentionItem[] = [
          ...context.map((c) => ({
            id: `ctx-${c.type}-${c.line}`,
            label: `[${c.type}] ${c.content}`,
            type: "context" as const,
            content: c.content,
          })),
          ...artifacts.map((a) => ({
            id: `art-${a.id}`,
            label: a.title,
            type: "artifact" as const,
            content: a.content,
          })),
        ];
        setProjectMentionItems(items);
      } catch {
        /* 加载失败静默处理 */
      }
    }
    load();
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  // 草稿持久化（P0-4：setInput 内部已统一走持久化，无 setInputWithDraft 双轨）
  const { input, setInput, clearDraft } = useChatDraft(currentSession?.id);

  const {
    attachments,
    setAttachments,
    imageItems,
    setImageItems,
    translatingId,
    isImageDragOver,
    showAllThumbnails,
    setShowAllThumbnails,
    imageInputRef,
    handleImageFiles,
    handleRemoveImage,
    handleTranslateImage,
    handlePaste,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    uploadImages,
  } = useChatInputAttachments({ t, setInput, fileBarRef });

  // 2026-12-06：独立浏览器窗口「插入输入框」——登记插入函数（卸载自动注销）。
  // 用 ref 保存最新输入，避免把整个 input 放进 effect 依赖导致每次按键重注册。
  const inputRef = useRef(input);
  useEffect(() => {
    inputRef.current = input;
  }, [input]);
  useEffect(
    () =>
      registerComposerInsert(
        (text) => {
          const prev = inputRef.current;
          setInput(prev.trim() ? `${prev}\n\n${text}` : text);
          textareaRef.current?.focus();
        },
        currentSession?.id
      ),
    [setInput, currentSession?.id],
  );

  // P2a（2026-12-02）：选择器回显会话最后生效的档位。
  // 只在**会话切换 / 首次加载**时同步；不跟随同一会话内 metadata 的后续变化
  // （研究回退只影响本轮，不应把用户选择改回 auto）。
  // 本组件自己创建/切换的会话（发送时新建、编辑分支）由 skip ref 跳过，
  // 否则会把刚选好的档位覆盖成新会话的默认 auto。
  useEffect(() => {
    const sessionId = currentSession?.id;
    if (!sessionId) return;
    if (skipModeSyncSessionIdRef.current === sessionId) {
      skipModeSyncSessionIdRef.current = null;
      return;
    }
    const session = useSessionStore.getState().currentSession;
    setChatMode(resolveReplyModeFromSession(session?.metadata));
  }, [currentSession?.id]);

  useEffect(() => {
    autoGrow();
  }, [input, autoGrow]);

  // 回复/编辑状态同步
  const [replyMessage, setReplyMessage] = useState<Message | null>(null);
  /** 2026-12-25：输入框内会话引用解析结果（只做展示提示，不修改发送内容） */
  const parsedSessionRefs = useMemo(
    () => parseSessionReferencesFromText(input),
    [input],
  );
  const sessionRefKey = parsedSessionRefs.map((ref) => ref.sessionId).join(",");
  const [sessionRefInfo, setSessionRefInfo] = useState<
    Record<
      string,
      {
        exists: boolean;
        label: string;
        archived: boolean;
      }
    >
  >({});
  useEffect(() => {
    const ids = Array.from(new Set(parsedSessionRefs.map((r) => r.sessionId)));
    if (ids.length === 0) {
      setSessionRefInfo({});
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const result = await sessionService.resolveSessionReferences(ids);
        if (cancelled) return;
        const map: Record<
          string,
          { exists: boolean; label: string; archived: boolean }
        > = {};
        for (const ref of result.references) {
          map[ref.sessionId] = {
            exists: ref.exists,
            label: ref.label,
            archived: ref.archived,
          };
        }
        setSessionRefInfo(map);
      } catch (err) {
        if (!cancelled) {
          handleClientError(
            err,
            { module: "ui:chat-input", action: "resolveSessionReferences" },
            "warn",
          );
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionRefKey]);
  const [editTarget, setEditTarget] = useState<Message | null>(null);
  /** 编辑模式下是否"另存为分支"发送 */
  const [branchOnEdit, setBranchOnEdit] = useState(false);

  // 每次进入编辑模式时重置 branchOnEdit
  useEffect(() => {
    if (editTarget?.id) {
      setBranchOnEdit(false);
    }
  }, [editTarget?.id]);

  /** 点击外部区域关闭上传菜单 */
  useEffect(() => {
    if (!showUploadMenu) return;
    const handleClick = (e: MouseEvent) => {
      if (
        uploadMenuRef.current &&
        !uploadMenuRef.current.contains(e.target as Node)
      ) {
        setShowUploadMenu(false);
      }
    };
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [showUploadMenu]);

  useEffect(() => {
    const unsub = useChatStore.subscribe((state) => {
      if (state.replyMessage !== replyMessage) {
        setReplyMessage(state.replyMessage);
        if (state.replyMessage) textareaRef.current?.focus();
      }
    });
    return unsub;
  }, [replyMessage]);

  useEffect(() => {
    const unsub = useChatStore.subscribe((state) => {
      if (state.editTarget !== editTarget) {
        setEditTarget(state.editTarget);
        if (state.editTarget) {
          const c =
            typeof state.editTarget.content === "string"
              ? state.editTarget.content
              : "";
          setInput(c);
          textareaRef.current?.focus();
          textareaRef.current?.setSelectionRange(c.length, c.length);
        }
      }
    });
    return unsub;
  }, [editTarget, setInput]);

  /** 插入 emoji 到输入框 */
  const handleEmojiSelect = (emoji: string) => {
    const textarea = textareaRef.current;
    if (textarea) {
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      const newValue = input.substring(0, start) + emoji + input.substring(end);
      setInput(newValue);
      setTimeout(() => {
        textarea.focus();
        textarea.setSelectionRange(start + emoji.length, start + emoji.length);
      }, 0);
    } else {
      setInput(input + emoji);
    }
  };
  /**
   * CG3: 发送 Steering 指令到正在运行的任务
   */
  const handleSteering = async () => {
    const trimmed = steeringText.trim();
    if (!trimmed || !currentSession?.id) return;
    try {
      await chatService.steerSession(currentSession.id, trimmed);
      setSteeringText("");
      setShowSteering(false);
    } catch (err) {
      handleClientError(err, {
        module: "components:chatInput",
        action: "steerSession",
      });
    }
  };

  const { handleSubmit, handleVoiceSubmit } = useChatInputSubmit({
    t,
    input,
    setInput,
    clearDraft,
    isStreaming,
    messageQueueEnabled,
    flashStreamBlocked,
    editTarget,
    branchOnEdit,
    setShowCommands,
    setCommandIndex,
    clearSessionMessages,
    setActivePage,
    attachments,
    setAttachments,
    imageItems,
    setImageItems,
    chatMode,
    replyMessage,
    setReplyMessage,
    currentSession,
    createSession,
    skipModeSyncSessionIdRef,
    setResearchFallbackSource,
    researchFallbackConfirmedRef,
    pendingVoiceTextRef,
    uploadImages,
    streamMessage,
  });
  /** 键盘松开事件处理 — 检测 PTT 松手停止录音 */
  const handleKeyUp = (e: React.KeyboardEvent) => {
    // PTT 松手：Ctrl+Space 松开时停止录音
    if (e.key === " " || e.key === "Control") {
      if (voiceBtnRef.current && voiceIsRecording) {
        voiceBtnRef.current.stop();
      }
    }
  };

  /** 键盘事件处理 */
  const handleKeyDown = (e: React.KeyboardEvent) => {
    /** @ 引用菜单键盘导航 */
    if (showMentions) {
      // 计算过滤后的条目数（与 MentionMenu 内逻辑一致：文件按 name + 项目条目按 label）
      const q = mentionQuery.toLowerCase();
      const filtered = [
        ...sessionFiles
          .filter((f) => f.name.toLowerCase().includes(q))
          .map((f): MentionItem => ({
            id: f.path,
            label: f.name,
            type: "file",
            path: f.path,
          })),
        // #7 修复：键盘导航纳入项目资料/成果条目（原只含 sessionFiles，
        // 项目条目只能鼠标点选，且文件索引在含项目条目时错位）
        ...projectMentionItems.filter((p) => p.label.toLowerCase().includes(q)),
      ];
      const size = filtered.length || 1;

      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMentionIndex((i) => (i + 1) % size);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMentionIndex((i) => (i - 1 + size) % size);
        return;
      }
      if (e.key === "Tab" || e.key === "Enter") {
        e.preventDefault();
        if (filtered.length > 0) {
          handleMentionSelect(
            filtered[Math.min(mentionIndex, filtered.length - 1)],
          );
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setShowMentions(false);
        return;
      }
    }

    if (showCommands) {
      // #5 修复：索引基于前缀过滤子集（与 SlashCommandMenu 一致）——
      // 原实现用全量数组取模，输入 /k 后按 Enter 会选中 /dashboard 而非 /knowledge
      const filtered = SLASH_COMMANDS.filter((cmd) =>
        cmd.key.startsWith(input.toLowerCase()),
      );
      if (filtered.length === 0) {
        return;
      }
      const size = filtered.length;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setCommandIndex((i) => (i + 1) % size);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setCommandIndex((i) => (i - 1 + size) % size);
        return;
      }
      if (e.key === "Tab" || e.key === "Enter") {
        e.preventDefault();
        const cmd = filtered[Math.min(commandIndex, size - 1)];
        // N-20（2026-09-20）**完全匹配即直接执行**：输入恰为当前选中命令名时
        // （如 `/help`），Enter 直接交给 `handleSubmit()` 执行 —— 其斜杠分支本就是
        // `SLASH_COMMANDS.find(cmd => cmd.key === trimmed)` 精确匹配，故零逻辑重复。
        // 未完全匹配、或按 Tab 时，仍按原行为补全（并追加空格，便于带参命令续写）。
        if (e.key === "Enter" && input.trim() === cmd.key) {
          setCommandIndex(0);
          setShowCommands(false);
          handleSubmit();
          return;
        }
        setInput(cmd.key + " ");
        setCommandIndex(0);
        setShowCommands(false);
        return;
      }
    }

    // PTT 快捷键：按住 Ctrl+Space 说话，松手停止（仅输入框为空时生效——
    // 有内容时不 preventDefault，避免劫持中文输入法切换热键）
    if (
      e.key === " " &&
      e.ctrlKey &&
      !e.shiftKey &&
      !e.altKey &&
      !e.metaKey &&
      !input.trim()
    ) {
      e.preventDefault();
      if (!e.repeat && voiceBtnRef.current && !voiceIsRecording) {
        voiceBtnRef.current.start();
      }
      return;
    }

    if (e.key === "Escape") {
      setShowCommands(false);
      setShowEmojiPicker(false);
      return;
    }

    // 流式传输中 Enter：消息排队模式下允许发送
    if (isStreaming && e.key === "Enter" && !e.shiftKey) {
      if (!messageQueueEnabled) {
        e.preventDefault();
        flashStreamBlocked();
        return;
      }
    }

    if (
      (e.key === "Enter" && !e.shiftKey) ||
      (e.key === "Enter" && (e.ctrlKey || e.metaKey))
    ) {
      e.preventDefault();
      handleSubmit();
    }
  };

  /**
   * 输入框内容变化处理
   * 同时检测 / 命令和 @ 引用触发
   */
  const handleInputChange = (value: string) => {
    const willShowCommands = value.startsWith("/") && value.indexOf(" ") === -1;
    setInput(value);
    setShowCommands(willShowCommands);

    if (!wasShowingCommandsRef.current && willShowCommands) {
      setCommandIndex(0);
    }
    wasShowingCommandsRef.current = willShowCommands;

    /** 检测 @ 引用触发：找到光标前最近的合法 @ 位置 */
    const textarea = textareaRef.current;
    const cursorPos = textarea?.selectionStart ?? value.length;

    let atPos = -1;
    for (let i = cursorPos - 1; i >= 0; i--) {
      if (value[i] === "@" && (i === 0 || /\s/.test(value[i - 1]))) {
        atPos = i;
        break;
      }
      if (/\s/.test(value[i])) break;
    }

    const hasMentionItems =
      sessionFiles.length > 0 || projectMentionItems.length > 0;
    if (atPos >= 0 && hasMentionItems) {
      const query = value.slice(atPos + 1, cursorPos);
      if (!query.includes(" ")) {
        setShowMentions(true);
        setMentionQuery(query);
        setMentionStartPos(atPos);
        setMentionIndex(0);
        return;
      }
    }
    setShowMentions(false);
  };

  /** @ 引用选中回调：根据类型替换 @query 为对应引用格式 */
  const handleMentionSelect = useCallback(
    (item: MentionItem) => {
      const before = input.slice(0, mentionStartPos);
      const after = input.slice(mentionStartPos + 1 + mentionQuery.length);
      let reference: string;
      if (item.type === "file") {
        reference = `[${item.label}](file://${item.path})`;
      } else if (item.type === "context") {
        reference = `@${t("chat.mentionTypeContext")}: ${item.content || item.label}`;
      } else {
        reference = `@${t("chat.mentionTypeArtifact")}: ${item.label}`;
      }
      const newValue = before + reference + after;
      setInput(newValue);
      setShowMentions(false);
      // 将光标移到插入文本之后
      setTimeout(() => {
        const textarea = textareaRef.current;
        if (textarea) {
          const newPos = mentionStartPos + reference.length;
          textarea.focus();
          textarea.setSelectionRange(newPos, newPos);
        }
      }, 0);
    },
    [input, mentionStartPos, mentionQuery, setInput, t],
  );
  return (
    <div
      className={`px-3 py-2 bg-transparent transition-colors`}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div className={fluid ? "w-full" : "max-w-3xl mx-auto"}>
        <div className="rounded-2xl bg-white dark:bg-gray-800 border border-gray-200/50 dark:border-gray-700/50 shadow-lg p-2">
          <ChatInputAttachments
            imageItems={imageItems}
            showAllThumbnails={showAllThumbnails}
            onToggleShowAll={() => setShowAllThumbnails((v) => !v)}
            translatingId={translatingId}
            onTranslateImage={handleTranslateImage}
            onRemoveImage={handleRemoveImage}
            isImageDragOver={isImageDragOver}
            attachments={attachments}
            onAttachmentsChange={setAttachments}
            fileBarRef={fileBarRef}
            disabled={
              !currentSession ||
              (!messageQueueEnabled && isSending) ||
              isUploading
            }
          />

          {/* 输入框区域 */}
          <div className="relative">
            <ChatInputOverlays
              input={input}
              setInput={setInput}
              showCommands={showCommands}
              commandIndex={commandIndex}
              onCommandSelect={(key) => {
                setInput(key + " ");
                setShowCommands(false);
              }}
              onCommandHover={setCommandIndex}
              showMentions={showMentions}
              mentionQuery={mentionQuery}
              mentionIndex={mentionIndex}
              sessionFiles={sessionFiles}
              projectMentionItems={projectMentionItems}
              onMentionSelect={handleMentionSelect}
              onMentionHover={setMentionIndex}
              showEmojiPicker={showEmojiPicker}
              setShowEmojiPicker={setShowEmojiPicker}
              onEmojiSelect={handleEmojiSelect}
              parsedSessionRefs={parsedSessionRefs}
              sessionRefInfo={sessionRefInfo}
              replyMessage={replyMessage}
              onCancelReply={() => {
                setReplyMessage(null);
                useChatStore.getState().setReplyMessage(null);
              }}
              editTarget={editTarget}
              branchOnEdit={branchOnEdit}
              setBranchOnEdit={setBranchOnEdit}
              onCancelEdit={() => {
                setEditTarget(null);
                useChatStore.getState().setEditTarget(null);
                setInput("");
              }}
              streamBlockedHint={streamBlockedHint}
            />
            {/* 2026-11-05（A′ v2）：原「输入框上方工具行」已取消 ——
                策略控件并入输入框底栏（左侧策略 / 右侧语音与发送），对标 Trae。 */}
            {/* 输入框 + 按钮 — textarea 独占整行，按钮在下方右对齐 */}
            <div className="flex flex-col gap-1 bg-gray-100 dark:bg-gray-700 rounded-2xl p-1 ring-1 ring-transparent focus-within:ring-blue-500/40 dark:focus-within:ring-blue-400/30 focus-within:shadow-md transition-all duration-200">
              {/* 文本输入 */}
              <div className="flex-1 relative">
                <textarea
                  ref={textareaRef}
                  value={input}
                  onChange={(e) => handleInputChange(e.target.value)}
                  onKeyDown={handleKeyDown}
                  onKeyUp={handleKeyUp}
                  onPaste={handlePaste}
                  aria-label={t("chat.messageInput")}
                  placeholder={
                    currentSession
                      ? pendingQuestionActive
                        ? t("chat.pendingQuestionPlaceholder")
                        : isStreaming && messageQueueEnabled
                          ? t("chat.streamingInputHint")
                          : t("chat.inputPlaceholder")
                      : t("chat.selectSessionHint")
                  }
                  disabled={!currentSession}
                  className="w-full px-3 py-2.5 bg-transparent resize-none focus:outline-none text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 disabled:cursor-not-allowed"
                  rows={1}
                  style={{ minHeight: "44px", maxHeight: "200px" }}
                />
              </div>

              {/* P2-3: 待回答 question 等待态提示条 —— 明确告知用户 AI 在等待回答 */}
              {pendingQuestionActive && (
                <div className="px-2 py-1.5 bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800/60 rounded-lg text-xs text-blue-600 dark:text-blue-300 flex items-center gap-1.5">
                  <span className="inline-block w-1.5 h-1.5 rounded-full bg-blue-400 animate-pulse" />
                  {t("chat.pendingQuestionHint")}
                </div>
              )}

              {/* 底栏（A′ v2）：左侧策略控件 / 右侧语音与发送（对标 Trae 输入区） */}
              <ChatInputToolbar
                chatMode={chatMode}
                onChatModeChange={setChatMode}
                currentSession={currentSession}
                isStreaming={isStreaming}
                isUploading={isUploading}
                isSending={isSending}
                messageQueueEnabled={messageQueueEnabled}
                messageQueue={messageQueue}
                input={input}
                attachments={attachments}
                imageItems={imageItems}
                isDark={config.theme === "dark"}
                showUploadMenu={showUploadMenu}
                setShowUploadMenu={setShowUploadMenu}
                uploadMenuRef={uploadMenuRef}
                imageInputRef={imageInputRef}
                handleImageFiles={handleImageFiles}
                setShowCameraCapture={setShowCameraCapture}
                fileBarRef={fileBarRef}
                setShowEmojiPicker={setShowEmojiPicker}
                voiceBtnRef={voiceBtnRef}
                handleVoiceSubmit={handleVoiceSubmit}
                onVoiceTranscribed={(text) => {
                  setInput(text);
                  // 填入文字后自动聚焦到输入框
                  textareaRef.current?.focus();
                }}
                showSteering={showSteering}
                setShowSteering={setShowSteering}
                steeringText={steeringText}
                setSteeringText={setSteeringText}
                steeringInputRef={steeringInputRef}
                handleSteering={handleSteering}
                handleSubmit={handleSubmit}
                stopMessage={stopMessage}
              />
            </div>
          </div>
        </div>
      </div>

      <CameraCaptureModal
        open={showCameraCapture}
        onClose={() => setShowCameraCapture(false)}
        onCapture={(file) => handleImageFiles([file])}
      />

      {/* P1（2026-12-02）：研究模式无法承载附件/图片/引用回复 ⇒ 显式确认，
          禁止静默按普通对话执行（用户会误以为在跑研究链路）。 */}
      <ConfirmDialog
        open={researchFallbackSource !== null}
        title={t("chat.researchFallbackTitle")}
        message={t("chat.researchFallbackMessage")}
        confirmText={t("chat.researchFallbackConfirm")}
        cancelText={t("common.cancel")}
        onCancel={() => setResearchFallbackSource(null)}
        onConfirm={() => {
          const source = researchFallbackSource;
          setResearchFallbackSource(null);
          researchFallbackConfirmedRef.current = true;
          if (source === "voice") {
            const pending = pendingVoiceTextRef.current;
            pendingVoiceTextRef.current = "";
            if (pending) void handleVoiceSubmit(pending);
            return;
          }
          void handleSubmit();
        }}
      />
    </div>
  );
}

export default ChatInput;
