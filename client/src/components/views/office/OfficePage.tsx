/**
 * OfficePage — 办公模块入口页面（v6 三栏式）
 * 三栏布局：功能区(260px) | 预览区(1fr) | AI辅助(260px)
 * CSS Grid 过渡 + 响应式 + a11y + 拖拽
 */

import { useEffect, useCallback, useState, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router-dom";
import { useOfficeStore } from "../../../stores/officeStore";
import { useRootStore } from "../../../stores/root-store";
import { useChatStore } from "../../../stores/chat";
import { useSessionStore } from "../../../stores/sessionStore";
import { officeService } from "../../../services/officeService";
import { isMailConfiguredFromStatus } from "./officeStatus";
import { sessionService } from "../../../services/sessionService";
import { sseService } from "../../../services/sseService";
import type { Message } from "../../../types";
import type { CalendarEventItem } from "../../../types/office";
import { pickUpcomingCalendarEvents } from "./officeCalendarPreview";
import { useOfficeHotkeys } from "../../../hooks/useOfficeHotkeys";
import { LeftPanel } from "./LeftPanel";
import { CenterPanel } from "./CenterPanel";
import { OfficeChatPanel } from "./OfficeChatPanel";
import OfficeCalendarPage from "./OfficeCalendarPage";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { useSessionContextSync } from "../../../hooks/useSessionContextSync";
import { createLogger } from "../../../utils/logger";
import { handleClientError } from "../../../utils/handleError";
import {
  loadStoredOfficeChatSessionId,
  pickReusableOfficeChatSessionId,
  saveStoredOfficeChatSessionId,
} from "./officeChatSession";
import {
  buildMessageWithContext,
  type OfficeContextRef,
} from "./officeContext";
import { extractOfficeEditCards } from "./officeEditCards";
import { focusTargetFromEditSession } from "./officeEditFocus";
import type { OfficeFocusTarget } from "../../../types/office";

const logger = createLogger("components:office:OfficePage");

/** 从助手消息的交互块/文本块提取可见反馈（非流式空正文兜底） */
function extractAssistantBlockText(message: Message): string {
  const parts: string[] = [];
  for (const block of message.blocks ?? []) {
    if (block.type === "inbox" && block.inboxData) {
      const title = block.inboxData.title?.trim();
      const body = block.inboxData.content?.trim();
      if (title) parts.push(title);
      if (body) parts.push(body);
    } else if (block.type === "question" && block.questionData?.question) {
      parts.push(block.questionData.question.trim());
    } else if (block.type === "text" && block.content?.trim()) {
      parts.push(block.content.trim());
    }
  }
  return parts.join("\n");
}

/** 助手消息展示正文：优先 content，其次交互/文本块，最后退回占位文案 */
function resolveAssistantContent(
  message: Message,
  placeholder: string,
): string {
  const content = message.content?.trim();
  if (content) return content;
  return extractAssistantBlockText(message) || placeholder;
}

export default function OfficePage() {
  const { t } = useTranslation();
  const [searchParams] = useSearchParams();
  const {
    userCollapsed,
    responsiveMode,
    setDocStatus,
    setMailConfigured,
    setMailList,
    setCalendarEvents,
    setResponsiveMode,
    refreshFileList,
  } = useOfficeStore();

  const enterModule = useRootStore((s) => s.enterModule);
  const leaveModule = useRootStore((s) => s.leaveModule);
  useEffect(() => {
    enterModule({ moduleType: "office" });
    return () => leaveModule();
  }, [enterModule, leaveModule]);

  /** 注册快捷键 */
  useOfficeHotkeys();

  /** 待恢复的 fileRef：restore 可能早于文件列表加载完成，等 fileList 就绪后补应用 */
  const pendingRestoreFileRef = useRef<string | null>(null);
  /** 当前办公专用会话 ID（用于内联审批停靠栏与续跑消息同步） */
  const [officeSessionId, setOfficeSessionId] = useState<string | null>(() =>
    loadStoredOfficeChatSessionId(),
  );

  /** 模块上下文同步：保存/恢复 OfficeSessionContext */
  // P0-3 修复：解构 scheduleSave，在 selectedFile 变更时显式触发保存
  const { scheduleSave } = useSessionContextSync("office", {
    save: () => {
      const state = useOfficeStore.getState();
      return {
        moduleType: "office" as const,
        fileRef: state.selectedFile?.name ?? "",
      };
    },
    restore: (ctx) => {
      if (ctx.moduleType !== "office") return;
      if (!ctx.fileRef) return;
      const state = useOfficeStore.getState();
      const file = state.fileList.find((f) => f.name === ctx.fileRef);
      if (file) {
        pendingRestoreFileRef.current = null;
        state.selectFile(file);
        state.setPreviewState("loading");
      } else {
        // 文件列表尚未加载：暂存，由下方 fileList 就绪后补恢复
        pendingRestoreFileRef.current = ctx.fileRef;
      }
    },
  });

  /** 深链选中：/office?file=<name>（供文档管理页「预览」跳转到中栏预览） */
  const fileList = useOfficeStore((s) => s.fileList);
  const requestedFileRef = useRef<string | null>(null);
  useEffect(() => {
    const fileParam = searchParams.get("file");
    if (!fileParam) {
      requestedFileRef.current = null;
      return;
    }
    if (requestedFileRef.current === fileParam) return;
    const file = fileList.find((f) => f.name === fileParam);
    if (!file) return;
    requestedFileRef.current = fileParam;
    const state = useOfficeStore.getState();
    state.selectFile(file);
    state.setPreviewState("loading");
  }, [searchParams, fileList]);

  /** 会话上下文 fileRef 补恢复：文件列表就绪后应用 restore 暂存的文件引用 */
  useEffect(() => {
    const pending = pendingRestoreFileRef.current;
    if (!pending) return;
    // 深链显式指定文件时以深链为准，放弃旧上下文恢复
    if (searchParams.get("file")) {
      pendingRestoreFileRef.current = null;
      return;
    }
    const file = fileList.find((f) => f.name === pending);
    if (!file) return;
    pendingRestoreFileRef.current = null;
    const state = useOfficeStore.getState();
    state.selectFile(file);
    state.setPreviewState("loading");
  }, [fileList, searchParams]);

  /** P0-3：selectedFile 变更时触发保存 */
  const selectedFileName = useOfficeStore((s) => s.selectedFile?.name);
  const prevSelectedFileRef = useRef(selectedFileName);
  useEffect(() => {
    if (prevSelectedFileRef.current !== selectedFileName) {
      prevSelectedFileRef.current = selectedFileName;
      logger.debug("[P0-3:OfficePage] 文件选择变更，触发 scheduleSave", {
        selectedFileName,
      });
      scheduleSave();
    }
  }, [selectedFileName, scheduleSave]);

  /** 初始化：加载办公模块状态 */
  useEffect(() => {
    fetchOfficeStatus();
    refreshFileList();
    setupResizeListener();
    setupBeforeUnload();

    return () => {
      teardownResizeListener();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 获取各办公模块状态 */
  async function fetchOfficeStatus() {
    try {
      const [docEnvelope, mailEnvelope, calEnvelope] = await Promise.all([
        officeService.getDocStatus().catch(() => null),
        officeService.getMailStatus().catch(() => null),
        officeService.getCalendarStatus().catch(() => null),
      ]);

      const docData = (docEnvelope as unknown as Record<string, unknown>)
        ?.data as unknown as Record<string, unknown> | undefined;
      const docInstalled =
        (docData?.data as unknown as Record<string, unknown>)?.officeCliInfo &&
        (
          (docData?.data as unknown as Record<string, unknown>)
            ?.officeCliInfo as unknown as Record<string, unknown>
        )?.installed === true;

      const mailOk = isMailConfiguredFromStatus(mailEnvelope);
      setMailConfigured(mailOk);

      const calOk =
        (calEnvelope as unknown as Record<string, unknown>)?.ok === true;

      setDocStatus(docInstalled ? "active" : "degraded");

      if (mailOk) {
        try {
          const inboxRes = await officeService
            .getMailInbox(3)
            .catch(() => null);
          const inboxData = (inboxRes as unknown as Record<string, unknown>)
            ?.data as unknown as Record<string, unknown> | undefined;
          const mails =
            ((inboxData?.data as unknown as Record<string, unknown>)
              ?.mails as Array<Record<string, unknown>>) ?? [];
          setMailList(
            mails as unknown as Array<{
              subject: string;
              from: string;
              date: string;
            }>,
          );
        } catch (err) {
          handleClientError(err, {
            module: "views:office:OfficePage",
            action: "fetchMailInbox",
          });
        }
      }

      if (calOk) {
        try {
          const calRes = await officeService
            .getCalendarEvents()
            .catch(() => null);
          const calData = (calRes as unknown as Record<string, unknown>)
            ?.data as unknown as Record<string, unknown> | undefined;
          const events =
            ((calData?.data as unknown as Record<string, unknown>)
              ?.events as Array<Record<string, unknown>>) ?? [];
          setCalendarEvents(
            pickUpcomingCalendarEvents(
              events as unknown as CalendarEventItem[],
            ),
          );
        } catch (err) {
          handleClientError(err, {
            module: "views:office:OfficePage",
            action: "fetchCalendarEvents",
          });
        }
      }
    } catch (err) {
      handleClientError(err, {
        module: "views:office:OfficePage",
        action: "fetchOfficeStatus",
      });
      setDocStatus("degraded");
    }
  }

  // --- 响应式监听 ---
  let resizeTimer: ReturnType<typeof setTimeout>;

  function setupResizeListener() {
    handleResize();
    window.addEventListener("resize", handleResizeDebounced);
  }

  function teardownResizeListener() {
    window.removeEventListener("resize", handleResizeDebounced);
  }

  function handleResizeDebounced() {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(handleResize, 150);
  }

  function handleResize() {
    const w = window.innerWidth;
    if (w >= 1280) {
      setResponsiveMode("normal");
    } else if (w >= 1024) {
      setResponsiveMode("drawer");
    } else {
      setResponsiveMode("hidden");
    }
  }

  // --- beforeunload 保护 ---
  function setupBeforeUnload() {
    const handler = (e: BeforeUnloadEvent) => {
      if (useOfficeStore.getState().chatDirty) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", handler);
    // 存储引用以便清理
    (window as unknown as Record<string, unknown>).__officeBeforeUnload =
      handler;
  }

  useEffect(() => {
    return () => {
      const handler = (window as unknown as Record<string, unknown>)
        .__officeBeforeUnload as (e: BeforeUnloadEvent) => void;
      if (handler) {
        window.removeEventListener("beforeunload", handler);
      }
    };
  }, []);

  // --- 抽屉关闭 ---
  const handleCloseDrawer = useCallback(() => {
    useOfficeStore.getState().toggleRightPanel();
  }, []);

  // --- 发送消息回调（接入真实 AI 管线）---
  // 遗留项 3：复用办公专用会话，避免每次生成文档创建新会话无限堆积
  const officeSessionIdRef = useRef<string | null>(null);
  /** 生成中排队待发送的消息（设计 §7.6：串行发送，避免并发请求互相冲突） */
  const pendingSendsRef = useRef<
    Array<{ message: string; contextRefs: OfficeContextRef[] }>
  >([]);
  const sendingRef = useRef(false);
  const processSendMessage = useCallback(
    async (message: string, contextRefs: OfficeContextRef[] = []) => {
      const officeStore = useOfficeStore.getState();
      const chatStore = useChatStore.getState();
      const sessionStore = useSessionStore.getState();

      logger.debug("handleSendMessage 触发", {
        message: message.slice(0, 50),
        contextRefCount: contextRefs.length,
      });

      // 跨页面/刷新复用持久化的办公专用会话；会话已删除时重建
      let sessionId = pickReusableOfficeChatSessionId(
        officeSessionIdRef.current,
        loadStoredOfficeChatSessionId(),
        (id) => Boolean(useRootStore.getState().sessions[id]),
      );
      if (!sessionId) {
        try {
          const newSession = await sessionStore.createSession(
            t("office.sessionTitle", "办公文档"),
          );
          const createdId = newSession?.id;
          if (!createdId) {
            throw new Error(t("office.sessionCreateError", "创建办公会话失败"));
          }
          sessionId = createdId;
          saveStoredOfficeChatSessionId(sessionId);
          logger.debug("创建办公专用会话", { sessionId });
        } catch (err) {
          // CS04：不用伪造的会话 ID 继续发送；明确报错并结束本次请求
          handleClientError(err, {
            module: "views:office:OfficePage",
            action: "createOfficeSession",
          });
          const errMsg = err instanceof Error ? err.message : String(err);
          officeStore.addChatMessage({
            id: `err-${Date.now()}`,
            role: "assistant",
            content: t("office.sessionCreateError", { error: errMsg }),
            timestamp: Date.now(),
          });
          return;
        }
      }
      officeSessionIdRef.current = sessionId;
      setOfficeSessionId(sessionId);

      // 记录文件列表快照（name -> mtime:size，用于生成后对比：新文件或同名覆盖更新）
      const fileSignature = (f: { mtime: number; size: number }) =>
        `${f.mtime}:${f.size}`;
      const beforeFiles = new Map(
        officeStore.fileList.map((f) => [f.name, fileSignature(f)]),
      );
      logger.debug("发送前文件列表", {
        count: beforeFiles.size,
        files: [...beforeFiles.keys()],
      });

      // Phase 1A：消息携带可编辑 Office 文件时，确保存在共享草稿会话，
      // 使 AI 的 office:edit 写入草稿而不是直接覆盖/另存；失败不阻塞发送。
      const editableRefs = contextRefs.filter((ref) =>
        ["docx", "xlsx", "pptx", "pdf"].includes(ref.file.ext),
      );
      const draftCandidates = new Map<
        string,
        { id: string; name: string; path?: string }
      >();
      for (const ref of editableRefs) {
        const file = officeStore.fileList.find(
          (item) => item.id === ref.file.id || item.name === ref.file.name,
        );
        draftCandidates.set(ref.file.id, {
          id: ref.file.id,
          name: ref.file.name,
          path: ref.file.path ?? file?.path,
        });
      }
      const priorRevisions = new Map<string, number>();
      try {
        for (const candidate of draftCandidates.values()) {
          const session = await useOfficeStore
            .getState()
            .ensureEditSession(candidate);
          if (session) priorRevisions.set(candidate.id, session.revision);
        }
      } catch (err) {
        handleClientError(
          err,
          {
            module: "views:office:OfficePage",
            action: "ensureEditSession",
          },
          "warn",
        );
      }
      const sessionsAfterEnsure = useOfficeStore.getState().editSessions;
      const enrichedContextRefs = contextRefs.map((ref) => {
        const session =
          sessionsAfterEnsure[ref.file.id] ??
          sessionsAfterEnsure[ref.file.name];
        if (!session || session.status !== "active") return ref;
        const recentDraftOperations = session.operations.slice(-3).map(
          (operation) =>
            `#${operation.revision} ${operation.origin === "ai" ? "AI" : "人工"} ${operation.summary || operation.op}`,
        );
        return {
          ...ref,
          editSessionId: session.id,
          revision: session.revision,
          ...(recentDraftOperations.length > 0
            ? { recentDraftOperations }
            : {}),
        };
      });

      officeStore.setGenerationStatus({
        active: true,
        fileName: t("office.doc", "文档"),
        progress: t("office.generatingProgress", "AI 正在处理您的请求..."),
      });

      try {
        // 通过主 AI 管线发送消息（附加当前文件上下文；无引用时原样发送）
        const outgoing = buildMessageWithContext(message, enrichedContextRefs);
        logger.debug("调用 chatStore.sendMessage", { sessionId });
        await chatStore.sendMessage(outgoing, sessionId);
        logger.debug("sendMessage 完成");

        // AI 响应完成后，同步助手消息到办公面板
        const latestMessages = useChatStore.getState().messages;
        const lastAssistant = [...latestMessages]
          .reverse()
          .find((m) => m.role === "assistant" && m.session_id === sessionId);

        logger.debug("AI响应", {
          hasAssistant: !!lastAssistant,
          content: lastAssistant?.content?.slice(0, 100),
          totalMessages: latestMessages.length,
        });

        if (lastAssistant) {
          // 续跑同步可能已先追加同一条消息，避免重复
          if (
            !useOfficeStore
              .getState()
              .chatMessages.some((message) => message.id === lastAssistant.id)
          ) {
            const editCards = extractOfficeEditCards(lastAssistant);
            officeStore.addChatMessage({
              id: lastAssistant.id,
              role: "assistant",
              content: resolveAssistantContent(
                lastAssistant,
                t("office.docGeneratedPlaceholder", "(文档已生成)"),
              ),
              timestamp: lastAssistant.timestamp,
              ...(editCards.length > 0 ? { editCards } : {}),
            });
          }
        } else {
          const chatError = useChatStore.getState().error;
          if (chatError) {
            // 非流式发送把失败写入 chatStore.error（不抛异常），这里同步为可见反馈
            officeStore.addChatMessage({
              id: `err-${Date.now()}`,
              role: "assistant",
              content: t(
                "office.chatRequestError",
                "抱歉，AI 请求失败：{{error}}",
                { error: chatError },
              ),
              timestamp: Date.now(),
            });
          }
        }

        // 刷新共享草稿会话：AI 编辑草稿后原文件 mtime 不变，不能依赖 fileList 差异；
        // 优先按候选文件刷新 session，预览切换到最新草稿 revision。
        let changedDraftFile: { id: string; name: string; path?: string } | null =
          null;
        let changedFocusTarget: OfficeFocusTarget | null = null;
        for (const candidate of draftCandidates.values()) {
          const previousRevision = priorRevisions.get(candidate.id);
          const refreshed = await useOfficeStore
            .getState()
            .refreshEditSession(candidate.id);
          if (
            refreshed &&
            previousRevision !== undefined &&
            refreshed.revision > previousRevision
          ) {
            changedDraftFile = candidate;
            changedFocusTarget = focusTargetFromEditSession(
              refreshed,
              previousRevision,
            );
          }
        }
        if (changedDraftFile) {
          const selectedNow = useOfficeStore.getState().selectedFile;
          const draftFile =
            useOfficeStore
              .getState()
              .fileList.find((file) => file.id === changedDraftFile?.id) ??
            selectedNow;
          if (draftFile) {
            if (selectedNow?.id === draftFile.id) {
              useOfficeStore.setState({
                selectedFile: draftFile,
                ...(changedFocusTarget
                  ? {
                      pendingFocusAnchor: {
                        fileId: draftFile.id,
                        target: changedFocusTarget,
                      },
                    }
                  : {}),
              });
              officeStore.setPreviewState("loading");
            } else if (changedFocusTarget) {
              const focused = officeStore.requestPreviewFocus(
                draftFile.id,
                changedFocusTarget,
              );
              if (!focused) {
                officeStore.selectFile(draftFile);
                officeStore.setPreviewState("loading");
              }
            } else {
              officeStore.selectFile(draftFile);
              officeStore.setPreviewState("loading");
            }
            if (lastAssistant) {
              officeStore.markChatMessageUpdated(
                lastAssistant.id,
                draftFile.name,
              );
            }
          }
        }

        // 刷新文件列表，检测新生成的文件
        logger.debug("刷新文件列表");
        await officeStore.refreshFileList();

        // 自动选中新生成或同名覆盖更新的文件（对比前后文件列表差异）
        const afterFiles = useOfficeStore.getState().fileList;
        const newFile = afterFiles.find((f) => !beforeFiles.has(f.name));
        const changedFile = afterFiles.find(
          (f) =>
            beforeFiles.has(f.name) &&
            beforeFiles.get(f.name) !== fileSignature(f),
        );
        const targetFile = newFile ?? changedFile;

        logger.debug("文件对比结果", {
          beforeCount: beforeFiles.size,
          afterCount: afterFiles.length,
          targetFileName: targetFile?.name,
          isOverwrite: !newFile && !!changedFile,
          afterFileNames: afterFiles.map((f) => f.name),
        });

        if (targetFile) {
          const referencedIds = new Set(contextRefs.map((ref) => ref.file.id));
          const beforeSelectedId = officeStore.selectedFile?.id;
          const isReferencedFile =
            referencedIds.has(targetFile.name) ||
            (referencedIds.size === 0 && targetFile.name === beforeSelectedId);
          // 同名覆盖：清掉旧渲染缓存，强制重新解析最新内容；不改变 previewZoom
          officeStore.invalidatePreviewCache(targetFile.id);
          if (beforeSelectedId === targetFile.id) {
            // 同一文件被编辑/覆盖：保留 previewAnchor（不跳回顶部/首页）
            useOfficeStore.setState({ selectedFile: targetFile });
          } else {
            officeStore.selectFile(targetFile);
          }
          officeStore.setPreviewState("loading");
          if (lastAssistant && isReferencedFile) {
            officeStore.markChatMessageUpdated(
              lastAssistant.id,
              targetFile.name,
            );
          }
          officeStore.setGenerationStatus({
            active: false,
            fileName: targetFile.name,
          });
        } else {
          // 未检测到新文件，可能是 AI 以文本方式回复
          officeStore.setGenerationStatus({ active: false });
        }
      } catch (err) {
        // 错误处理：展示用户友好的提示
        logger.error("sendMessage 异常", err);
        const errMsg = err instanceof Error ? err.message : String(err);
        officeStore.addChatMessage({
          id: `err-${Date.now()}`,
          role: "assistant",
          content: t(
            "office.docGenerateError",
            "抱歉，文档生成遇到问题：{{error}}",
            { error: errMsg },
          ),
          timestamp: Date.now(),
        });
        officeStore.setGenerationStatus({ active: false });
      }
    },
    [t],
  );

  const handleSendMessage = useCallback(
    async (message: string, contextRefs: OfficeContextRef[] = []) => {
      const officeStore = useOfficeStore.getState();
      if (sendingRef.current) {
        // 生成中：入队并展示排队提示，待当前请求结束后按序发送
        pendingSendsRef.current.push({ message, contextRefs });
        officeStore.setPendingMessage(message);
        return;
      }
      sendingRef.current = true;
      let currentMessage = message;
      let currentContextRefs = contextRefs;
      try {
        while (true) {
          await processSendMessage(currentMessage, currentContextRefs);
          const next = pendingSendsRef.current.shift();
          if (!next) {
            officeStore.setPendingMessage(null);
            break;
          }
          officeStore.setPendingMessage(
            pendingSendsRef.current[0]?.message ?? null,
          );
          currentMessage = next.message;
          currentContextRefs = next.contextRefs;
        }
      } finally {
        sendingRef.current = false;
        officeStore.setPendingMessage(null);
      }
    },
    [processSendMessage],
  );

  // --- 审批/系统续跑完成后同步新助手消息到办公面板 ---
  useEffect(() => {
    if (!officeSessionId) return;
    let cancelled = false;
    let syncing = false;
    const syncContinuedMessages = async () => {
      if (syncing) return;
      syncing = true;
      try {
        const messages = await sessionService.getMessages(officeSessionId);
        if (cancelled) return;
        const officeStore = useOfficeStore.getState();
        const existingIds = new Set(
          officeStore.chatMessages.map((message) => message.id),
        );
        const lastTimestamp = officeStore.chatMessages.reduce(
          (max, message) => Math.max(max, message.timestamp ?? 0),
          0,
        );
        let appendedAssistantId: string | null = null;
        for (const message of messages) {
          if (message.role !== "assistant" || existingIds.has(message.id)) {
            continue;
          }
          if (
            typeof message.timestamp === "number" &&
            message.timestamp <= lastTimestamp
          ) {
            continue;
          }
          const editCards = extractOfficeEditCards(message);
          const content = resolveAssistantContent(message, "");
          if (!content && editCards.length === 0) continue;
          officeStore.addChatMessage({
            id: message.id,
            role: "assistant",
            content:
              content || t("office.docEditedPlaceholder", "(文档已更新)"),
            timestamp: message.timestamp ?? Date.now(),
            ...(editCards.length > 0 ? { editCards } : {}),
          });
          existingIds.add(message.id);
          appendedAssistantId = message.id;
        }
        if (!appendedAssistantId) return;
        const selectedForDraft = useOfficeStore.getState().selectedFile;
        const draftBeforeSync = selectedForDraft
          ? useOfficeStore.getState().editSessions[selectedForDraft.id]
          : undefined;
        if (selectedForDraft && draftBeforeSync) {
          const previousRevision = draftBeforeSync.revision;
          const refreshed = await officeStore.refreshEditSession(
            selectedForDraft.id,
          );
          if (refreshed && refreshed.revision > previousRevision) {
            const target = focusTargetFromEditSession(
              refreshed,
              previousRevision,
            );
            if (target) {
              useOfficeStore.setState({
                pendingFocusAnchor: {
                  fileId: selectedForDraft.id,
                  target,
                },
              });
            }
          }
          officeStore.setPreviewState("loading");
        }
        const beforeFiles = new Map(
          useOfficeStore
            .getState()
            .fileList.map((file) => [file.name, `${file.mtime}:${file.size}`]),
        );
        await officeStore.refreshFileList();
        if (cancelled) return;
        const changedFile = useOfficeStore
          .getState()
          .fileList.find(
            (file) =>
              !beforeFiles.has(file.name) ||
              beforeFiles.get(file.name) !== `${file.mtime}:${file.size}`,
          );
        if (changedFile) {
          const selectedId = useOfficeStore.getState().selectedFile?.id;
          officeStore.invalidatePreviewCache(changedFile.id);
          if (selectedId === changedFile.id) {
            // 同一文件被编辑/覆盖：保留 previewAnchor
            useOfficeStore.setState({ selectedFile: changedFile });
          } else {
            officeStore.selectFile(changedFile);
          }
          officeStore.setPreviewState("loading");
        }
      } catch (err) {
        handleClientError(
          err,
          {
            module: "views:office:OfficePage",
            action: "syncContinuedMessages",
          },
          "warn",
        );
      } finally {
        syncing = false;
      }
    };
    const handleSessionContinued = (data: unknown) => {
      const id = (data as { id?: string }).id;
      if (id === officeSessionId) void syncContinuedMessages();
    };
    const handleMessagesUpdated = (data: unknown) => {
      const sid = (data as { sessionId?: string }).sessionId;
      if (sid === officeSessionId) void syncContinuedMessages();
    };
    sseService.on("session:continued", handleSessionContinued);
    sseService.on("messages:updated", handleMessagesUpdated);
    return () => {
      cancelled = true;
      sseService.off("session:continued", handleSessionContinued);
      sseService.off("messages:updated", handleMessagesUpdated);
    };
  }, [officeSessionId]);

  // --- 右栏可拖拽宽度 ---
  const RIGHT_PANEL_MIN = 360; // 最小宽度 px
  const RIGHT_PANEL_DEFAULT = 360; // 默认宽度 px
  const [rightPanelW, setRightPanelW] = useState(RIGHT_PANEL_DEFAULT);
  const containerRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);

  /** 拖拽开始 */
  const handleResizeStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    draggingRef.current = true;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const onMove = (ev: MouseEvent) => {
      if (!draggingRef.current || !containerRef.current) return;
      const rect = containerRef.current.getBoundingClientRect();
      const maxW = rect.width * 0.5; // 最大 50%
      const newW = rect.right - ev.clientX;
      setRightPanelW(Math.max(RIGHT_PANEL_MIN, Math.min(maxW, newW)));
    };

    const onUp = () => {
      draggingRef.current = false;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
    };

    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  }, []);

  // --- 计算右栏显示 ---
  const rightPanelVisible = !userCollapsed && responsiveMode !== "hidden";
  const rightPanelMode: "inline" | "drawer" =
    responsiveMode === "drawer" ? "drawer" : "inline";

  // Grid 列布局（左栏 260px | 中栏自适应 | 右栏可拖拽）
  const rightCol = `${rightPanelW}px`;
  // 中栏必须用 minmax(0, 1fr)：默认 1fr 的最小宽度是 auto，预览长代码行/宽表格
  // 会把中栏撑出容器宽度，导致工具栏缩放/下载按钮跑到抽屉覆盖层或视口之外
  const gridColumns =
    rightPanelVisible && rightPanelMode === "inline"
      ? `260px minmax(0, 1fr) ${rightCol}`
      : "260px minmax(0, 1fr) 0px";

  /** 右栏渲染方式：始终嵌入 OfficePage 内部，drawer 模式用 absolute 覆盖 */
  const renderRightPanel = () => {
    if (!rightPanelVisible) return null;

    const isDrawer = rightPanelMode === "drawer";

    return (
      <div
        className={
          isDrawer
            ? "absolute right-0 top-0 bottom-0 z-[1000] shadow-lg"
            : "relative"
        }
        style={isDrawer ? { width: `${rightPanelW}px` } : undefined}
      >
        {/* 拖拽手柄 + 收缩按钮（内联模式） */}
        {!isDrawer && (
          <>
            <div
              className="absolute left-0 top-0 bottom-0 w-1.5 cursor-col-resize 
                hover:bg-blue-400/50 active:bg-blue-500/50 transition-colors z-10"
              style={{ marginLeft: -3 }}
              onMouseDown={handleResizeStart}
            />
            <button
              onClick={() => useOfficeStore.getState().toggleRightPanel()}
              className="absolute left-0 top-1/2 -translate-y-1/2 -translate-x-1/2 
                w-5 h-10 bg-gray-200 dark:bg-gray-700 border border-gray-300 
                dark:border-gray-600 rounded-l-md flex items-center justify-center
                hover:bg-gray-300 dark:hover:bg-gray-600 transition-colors z-20
                shadow-sm"
              style={{ marginLeft: -3 }}
              title={t("office.collapseAiPanel", "收起AI面板")}
            >
              <svg
                className="w-3 h-3 text-gray-500 dark:text-gray-400"
                viewBox="0 0 16 16"
                fill="currentColor"
              >
                <path
                  d="M10.5 3L5.5 8l5 5"
                  stroke="currentColor"
                  strokeWidth="2"
                  fill="none"
                />
              </svg>
            </button>
          </>
        )}
        {/* F-03（2026-10-28）：drawer 模式**不再铺全屏遮罩**。
            原 `fixed inset-0 z-[999]` 在窄宽（≤1069）下默认展开 AI 抽屉时会把整页盖住，
            主区「让 AI 写… / + 上传…」等按钮中心命中的是遮罩而非按钮（真机实测）。
            改为非模态抽屉：仍以 absolute 覆盖右侧、保留投影，主区可继续操作；
            关闭入口为抽屉内的「←」与「收起」按钮。 */}
        <div className="h-full">
          <ErrorBoundary message={t("office.aiPanelError", "AI助手加载失败")}>
            <OfficeChatPanel
              drawerMode={isDrawer}
              showBackdrop={false}
              onClose={handleCloseDrawer}
              onSendMessage={handleSendMessage}
              sessionId={officeSessionId}
            />
          </ErrorBoundary>
        </div>
      </div>
    );
  };

  // D5：日历并入办公——canonical /office?view=calendar 时整页承载日历（?date= 由日历页读取）
  if (searchParams.get("view") === "calendar") {
    // F-02（2026-10-28）：移除此处 `absolute top-2 left-3 z-50` 的「← 办公」浮层 ——
    // 日历页左栏自带返回入口，两者在同一坐标重叠（真机实测 40×16 与 76×20 相交 40×14），
    // 且 z-50 浮层还会盖住左栏首行。返回入口统一由 OfficeCalendarPage 提供。
    return (
      <div className="h-full w-full min-h-0 overflow-hidden bg-white dark:bg-gray-950 relative">
        <OfficeCalendarPage />
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className="h-full w-full min-h-0 overflow-hidden bg-white dark:bg-gray-950 relative"
    >
      <div
        className="h-full w-full grid"
        style={{
          gridTemplateColumns: gridColumns,
          gridTemplateRows: "100%",
          transition: "grid-template-columns 0.3s ease",
          // 2026-12-21：drawer 模式始终为抽屉预留右侧宽度（1024–1279px 窗口）——
          // 未选中文档时避免空态主按钮被遮住一半；选中文档时避免中栏预览工具栏的
          // 缩放/下载按钮被抽屉覆盖层挡住（无法点击）
          paddingRight:
            rightPanelVisible && rightPanelMode === "drawer"
              ? rightPanelW
              : undefined,
        }}
        role="application"
        aria-label={t("office.title", "办公")}
      >
        {/* 左栏：功能区 */}
        <ErrorBoundary message={t("office.leftPanelError", "功能区加载失败")}>
          <LeftPanel />
        </ErrorBoundary>

        {/* 中栏：预览区 */}
        <ErrorBoundary message={t("office.previewError", "预览区加载失败")}>
          <CenterPanel />
        </ErrorBoundary>

        {/* 右栏：AI 辅助（内联模式占据 Grid 第三列） */}
        {rightPanelVisible && rightPanelMode === "inline" && renderRightPanel()}
      </div>

      {/* 右栏：抽屉模式 — 覆盖在 OfficePage 上方，不脱离文档 */}
      {rightPanelVisible && rightPanelMode === "drawer" && renderRightPanel()}

      {/* 右栏已收缩：显示展开按钮（absolute 定位于容器右边缘） */}
      {userCollapsed && responsiveMode !== "hidden" && (
        <button
          onClick={() => useOfficeStore.getState().toggleRightPanel()}
          className="absolute right-0 top-1/2 -translate-y-1/2 
            w-5 h-10 bg-gray-200 dark:bg-gray-700 border border-gray-300 
            dark:border-gray-600 rounded-l-md flex items-center justify-center
            hover:bg-gray-300 dark:hover:bg-gray-600 transition-colors z-20
            shadow-sm"
          title={t("office.expandAiPanel", "展开AI面板")}
        >
          <svg
            className="w-3 h-3 text-gray-500 dark:text-gray-400"
            viewBox="0 0 16 16"
            fill="currentColor"
          >
            <path
              d="M5.5 3L10.5 8l-5 5"
              stroke="currentColor"
              strokeWidth="2"
              fill="none"
            />
          </svg>
        </button>
      )}
    </div>
  );
}
