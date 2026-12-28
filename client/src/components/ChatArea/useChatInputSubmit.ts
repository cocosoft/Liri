import React from "react";
import type { TFunction } from "i18next";
import { inferFileType, useChatStore } from "../../stores/chat";
import { useSessionStore } from "../../stores/sessionStore";
import { useRootStore } from "../../stores/root-store";
import { fileService } from "../../services/fileService";
import { sessionService } from "../../services/sessionService";
import { researchService } from "../../services/planService";
import { APP_EVENTS } from "../../constants/events";
import { SLASH_COMMANDS } from "./SlashCommandMenu";
import { executeSideChatSlashCommand } from "../../utils/sideChatCommand";
import { toChatMode, type ReplyMode } from "./replyModeOptions";
import { handleClientError } from "../../utils/handleError";
import { toastError, toastWarning } from "../../stores/toastStore";
import type { AttachedImage, Message, Session } from "../../types";
import type { FileAttachment, ImageItem } from "./useChatInputAttachments";

interface UseChatInputSubmitOptions {
  t: TFunction;
  input: string;
  setInput: (value: string) => void;
  clearDraft: () => void;
  isStreaming: boolean;
  messageQueueEnabled: boolean;
  flashStreamBlocked: () => void;
  editTarget: Message | null;
  branchOnEdit: boolean;
  setShowCommands: (show: boolean) => void;
  setCommandIndex: (index: number) => void;
  clearSessionMessages: () => void | Promise<void>;
  setActivePage: (page: "dashboard" | "files" | "knowledge" | "agent") => void;
  attachments: FileAttachment[];
  setAttachments: React.Dispatch<React.SetStateAction<FileAttachment[]>>;
  imageItems: ImageItem[];
  setImageItems: React.Dispatch<React.SetStateAction<ImageItem[]>>;
  chatMode: ReplyMode;
  replyMessage: Message | null;
  setReplyMessage: React.Dispatch<React.SetStateAction<Message | null>>;
  currentSession: Session | null;
  createSession: (title: string) => Promise<Session>;
  skipModeSyncSessionIdRef: { current: string | null };
  setResearchFallbackSource: React.Dispatch<
    React.SetStateAction<"submit" | "voice" | null>
  >;
  researchFallbackConfirmedRef: { current: boolean };
  pendingVoiceTextRef: { current: string };
  uploadImages: () => Promise<AttachedImage[]>;
  streamMessage: ReturnType<typeof useChatStore.getState>["streamMessage"];
}

/**
 * 发送编排：/ 命令与 /search、编辑重发/分支、附件上传、研究模式回退确认、
 * 普通消息流式发送与语音转写发送。
 */
export function useChatInputSubmit({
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
}: UseChatInputSubmitOptions) {
  /**
   * 发送消息，先上传附件
   */
  const handleSubmit = async () => {
    const trimmed = input.trim();

    // 流式传输中：消息排队模式下不阻塞，旧模式下阻止
    if (isStreaming && !messageQueueEnabled) {
      flashStreamBlocked();
      return;
    }

    // 编辑重发：内容未变守卫
    if (editTarget && typeof editTarget.content === "string") {
      if (trimmed === editTarget.content.trim()) {
        toastWarning(t("chat.contentUnchanged"));
        return;
      }
    }

    // §4.2-4（方案 B）：`/search [关键词]` → 打开全局搜索弹窗并预填关键词。
    // 复用 App 层既有的 `open-global-search` 事件通道（不新建 store、不复制弹窗）。
    if (trimmed === "/search" || trimmed.startsWith("/search ")) {
      const query = trimmed.slice("/search".length).trim();
      setInput("");
      setShowCommands(false);
      window.dispatchEvent(
        new CustomEvent(APP_EVENTS.openGlobalSearch, { detail: { query } }),
      );
      return;
    }

    const matched = SLASH_COMMANDS.find((cmd) => cmd.key === trimmed);
    if (matched) {
      // D7：翻译并入聊天——/translate 插入翻译提示词，用户补全文本后按普通消息发送
      if (matched.key === "/translate") {
        setInput(t("translate.slashPrompt"));
        setShowCommands(false);
        return;
      }
      // 命令由 ChatInput 执行（因为涉及 createSession、setActivePage 等 store 调用）
      if (matched.key === "/side") {
        setInput("");
        setShowCommands(false);
        void executeSideChatSlashCommand(currentSession);
        return;
      } // Issue #459
      if (matched.key === "/clear") {
        // R-A 修复：同步清空后端，避免切回会话"消息复活"
        void clearSessionMessages();
        setInput("");
      } else if (matched.key === "/dashboard") {
        setActivePage("dashboard");
      } else if (matched.key === "/files") {
        setActivePage("files");
      } else if (matched.key === "/knowledge") {
        setActivePage("knowledge");
      } else if (matched.key === "/agent") {
        setActivePage("agent");
      } else if (matched.key === "/help") {
        // N-32（2026-09-20）：`/help` 的语义是"显示可用命令列表"。**双重陷阱**：
        // ① 原实现在 `setShowCommands(true)` 之后被紧随的**无条件** `setShowCommands(false)`
        //    覆盖 ⇒ 菜单刚打开又关闭；故此处提前 `return`；
        // ② 且**不能清空输入**——`SlashCommandMenu` 在 `input` 不以 `/` 开头时返回空列表、
        //    进而 `return null`（`SlashCommandMenu.tsx:39-46`）⇒ 清空后菜单必然不渲染。
        // 因此置为单独一个 `/`：菜单列出全部命令，用户继续输入即变为过滤。
        setInput("/");
        setCommandIndex(0);
        setShowCommands(true);
        return;
      }
      setInput("");
      setShowCommands(false);
      return;
    }

    if (!trimmed && attachments.length === 0 && imageItems.length === 0) return;

    // P1（2026-12-02）：研究模式走独立链路，无法承载附件 / 图片 / 引用回复。
    // 此前这种情况会静默落入普通对话（后端把 research 当 auto）⇒ 用户以为在跑研究。
    // 现在必须显式确认；确认后**本轮**按普通对话（auto）发送，取消则保留研究模式。
    const researchCannotRun =
      chatMode === "research" &&
      (attachments.length > 0 ||
        imageItems.length > 0 ||
        Boolean(replyMessage));
    if (researchCannotRun && !researchFallbackConfirmedRef.current) {
      setResearchFallbackSource("submit");
      return;
    }
    const fellBackToChat = researchFallbackConfirmedRef.current;
    researchFallbackConfirmedRef.current = false;
    const effectiveMode: ReplyMode = fellBackToChat ? "auto" : chatMode;

    useChatStore.setState({ isUploading: true });

    try {
      let sessionId = currentSession?.id;

      // 编辑重发 + 另存为分支：真实事件级 fork（只复制编辑点**之前**的历史）
      if (editTarget && branchOnEdit) {
        const branchTitle = currentSession
          ? `${t("chat.branchPrefix")}${currentSession.title}`
          : t("chat.newBranchSession");
        if (currentSession) {
          // 真机缺陷修复（2026-10-16）：原实现「fork 全量 → 事后 editTruncate」在新会话恒被
          // 后端 404（`Target message not found`）——fork 只复制**事件**，子会话 `messages.jsonl`
          // 为空，而截断按投影查 id ⇒ 截断落空 ⇒ 分支重载后旧消息回显。
          // 现改为把边界交给**后端按源会话事件解析**（`truncateBeforeMessageId`）：只复制
          // 编辑点之前**已闭合轮次**的前缀；编辑点在首轮时后端解析出 0 ⇒ 零种子（等价空分支）。
          // 客户端不自算边界（`lastEventSeq` 常为 null、`withPaginationSeq` 合成的是分页游标
          // 而非事件 seq、写盘 tail 戳可能落在未闭合 turn 内 ⇒ 两次真机被打回）。
          try {
            const forked = await sessionService.forkSession(currentSession.id, {
              childTitle: branchTitle,
              truncateBeforeMessageId: editTarget.id,
            });
            // fork 后端已建会话，但侧栏 `chatSessions` 尚未收录 ⇒ 立刻 switch 会被
            // `switchChatSession` 的 G5 守卫判「目标会话已不在列表」并丢弃切换（回落旧会话）
            // ⇒ 先轻量 upsert 收录再切。
            useRootStore.getState().upsertChatSession(forked.session);
            await useSessionStore.getState().switchSession(forked.session.id);
            skipModeSyncSessionIdRef.current = forked.session.id;
            sessionId = forked.session.id;
            // 子会话已只含编辑点之前的历史 ⇒ 无需（也不应）再截断：清空编辑点，
            // 否则 `streamMessage` 会拿**旧会话**的 messageId 去截新会话（404 噪音）。
            useChatStore.getState().setEditTarget(null);
          } catch (err) {
            // 边界无法解析：该消息在**源会话事件日志**中不存在（如纯投影的存量消息）。
            // 2026-10-16 改为**明确失败并中止发送**（不再静默退回「fork 全量 + 事后截断」）：
            // 后端 fork 只复制**事件**（子会话 `messages.jsonl` 为空），事后截断按投影查 id 恒 404
            // ⇒ 退回该路径会产出"**含被编辑掉的旧消息**"的分支（台账 BRANCH-EDIT-ZERO-HISTORY /
            // FORK-PREFIX-WINDOW）。宁可失败可见，也不产出错误历史。
            handleClientError(
              err,
              {
                module: "components:chatInput",
                action: "forkSession:truncateBefore",
              },
              "warn",
            );
            useChatStore.setState({ isUploading: false });
            toastError(new Error(t("chat.branchCreateFailed")));
            return;
          }
        } else {
          const branchSession = await createSession(branchTitle);
          await useSessionStore.getState().switchSession(branchSession.id);
          skipModeSyncSessionIdRef.current = branchSession.id;
          sessionId = branchSession.id;
        }
      }

      if (!sessionId) {
        const newSession = await createSession(t("chat.newSession"));
        sessionId = newSession.id;
        skipModeSyncSessionIdRef.current = sessionId;
      }

      // 上传图片
      const uploadedImages = await uploadImages();

      const uploadedPaths: string[] = [];
      const uploadedFiles: Array<{ name: string; path: string }> = [];

      for (const file of attachments) {
        const result = await fileService.uploadBase64(file.name, file.data);
        uploadedPaths.push(result.path);
        uploadedFiles.push({ name: file.name, path: result.path });
      }

      useChatStore.setState({ isUploading: false });

      const addSessionFile = useChatStore.getState().addSessionFile;
      for (const f of uploadedFiles) {
        addSessionFile({
          path: f.path,
          name: f.name,
          content: "",
          type: inferFileType(f.path),
        });
      }
      for (const img of uploadedImages) {
        addSessionFile({
          path: img.path,
          name: img.filename,
          content: "",
          type: "image",
        });
      }

      let messageContent = trimmed;
      // 设置回复引用 ID，streamMessage 中会读取并写入消息的 replyToId
      if (replyMessage) {
        useChatStore.getState().setReplyMessage(null);
        // 将当前回复传递给 store 的 pendingReplyToId 字段
        useChatStore.setState({ pendingReplyToId: replyMessage.id });
        const replyContent =
          typeof replyMessage.content === "string"
            ? replyMessage.content.slice(0, 100) +
              (replyMessage.content.length > 100 ? "..." : "")
            : t("chat.complexContent");
        messageContent = `${t("chat.replyPrefix")}${replyContent}\n\n${messageContent}`;
      }
      if (uploadedPaths.length > 0) {
        const fileRefs = uploadedPaths
          .map((p, i) => `[${attachments[i].name}](${p})`)
          .join(", ");
        messageContent = messageContent
          ? `${messageContent}\n\n${t("chat.attachments")}: ${fileRefs}`
          : `${t("chat.uploadFile")}: ${fileRefs}`;
      }

      if (messageContent) {
        // P0-3（2026-09-06）：显式研究模式——不进入普通 AI 流（避免双份成本），
        // 本地展示用户消息并启动候选生成 + 对抗评审编排（异步；结果经 pdca SSE 事件呈现）
        if (
          effectiveMode === "research" &&
          attachments.length === 0 &&
          imageItems.length === 0 &&
          !replyMessage
        ) {
          const researchMsg: Message = {
            id: crypto.randomUUID(),
            role: "user",
            content: messageContent,
            timestamp: Date.now(),
            session_id: sessionId || "default",
          };
          useChatStore.getState().addMessage(researchMsg);
          setInput("");
          clearDraft();
          const taskId = await researchService.start(messageContent, sessionId);
          if (!taskId) {
            toastWarning(t("chat.researchStartFailed"));
          }
          setShowCommands(false);
          useChatStore.getState().setReplyMessage(null);
          return;
        }
        setInput("");
        setAttachments([]);
        setImageItems([]);
        setReplyMessage(null);
        // H1 修复：不能在此提前清空 store.editTarget——streamMessage 内部
        // 会读取 editTarget 截断其后的消息（chat-message-stream.ts），
        // 截断完成后它自己会置 null。提前清空会导致截断分支永不执行。
        clearDraft();
        // 工作模式：按**当前会话**派生（事实来源=后端会话 metadata.workMode）。
        // 复用 chat-message-actions 的 resolveWorkMode（CS01，不另写解析器）。
        const { resolveWorkMode } =
          await import("../../stores/chat/chat-message-actions");
        const workMode = await resolveWorkMode(sessionId);
        await streamMessage(
          messageContent,
          sessionId,
          workMode,
          uploadedImages.length > 0 ? uploadedImages : undefined,
          undefined,
          // 回答模式随消息下发（后端落到会话 metadata.chatMode）；
          // 「快速」档在协议上等同 auto，差异由全局 fastMode 承担
          toChatMode(effectiveMode),
        );
      }

      setShowCommands(false);
      useChatStore.getState().setReplyMessage(null);
    } catch (err) {
      handleClientError(err, {
        module: "components:chat:ChatInput",
        action: "handleSubmit",
      });
      const errorMsg = err instanceof Error ? err.message : String(err);
      toastError(new Error(t("chat.fileUploadFailed", { errorMsg })));
      useChatStore.setState({ isUploading: false });
    }
  };

  /**
   * 语音转录后自动发送消息
   */
  const handleVoiceSubmit = async (text: string) => {
    if (!text.trim()) return;

    // F9 修复（2026-08-24）：与 handleSubmit 对齐——流式中非队列模式拦截，
    // 避免绕过守卫直接 streamMessage 触发 F2（同会话双流 controller 竞态）
    if (isStreaming && !messageQueueEnabled) {
      flashStreamBlocked();
      return;
    }

    let sessionId = currentSession?.id;
    if (!sessionId) {
      const newSession = await createSession(t("chat.newSession"));
      sessionId = newSession.id;
      skipModeSyncSessionIdRef.current = sessionId;
    }

    // P1（2026-12-02）：与 handleSubmit 同口径 —— 研究模式不承载引用回复，
    // 必须先显式确认；确认后**本轮**按普通对话（auto）发送。
    if (
      chatMode === "research" &&
      replyMessage &&
      !researchFallbackConfirmedRef.current
    ) {
      pendingVoiceTextRef.current = text.trim();
      setResearchFallbackSource("voice");
      return;
    }
    const fellBackToChat = researchFallbackConfirmedRef.current;
    researchFallbackConfirmedRef.current = false;
    const effectiveMode: ReplyMode = fellBackToChat ? "auto" : chatMode;

    if (effectiveMode === "research") {
      const researchMsg: Message = {
        id: crypto.randomUUID(),
        role: "user",
        content: text.trim(),
        timestamp: Date.now(),
        session_id: sessionId || "default",
      };
      useChatStore.getState().addMessage(researchMsg);
      setInput("");
      clearDraft();
      const taskId = await researchService.start(text.trim(), sessionId);
      if (!taskId) {
        toastWarning(t("chat.researchStartFailed"));
      }
      return;
    }

    setInput("");
    clearDraft();
    // 与 handleSubmit 一致：透传当前会话的 plan/do 模式（不再空投 work_mode）
    const { resolveWorkMode } =
      await import("../../stores/chat/chat-message-actions");
    const workMode = await resolveWorkMode(sessionId);
    await streamMessage(
      text.trim(),
      sessionId,
      workMode,
      undefined,
      undefined,
      // 与 handleSubmit 一致：语音发送同样带上当前模式（快速档 → auto）
      toChatMode(effectiveMode),
    );
  };

  return { handleSubmit, handleVoiceSubmit };
}
