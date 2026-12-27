import React, {
  useState,
  useRef,
  useEffect,
  useMemo,
  Suspense,
  useCallback,
} from "react";
import { useTranslation } from "react-i18next";
import { useChatStore, inferFileType } from "../../stores/chat";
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
import { fileService } from "../../services/fileService";
import { imageService } from "../../services/imageService";
import { chatService } from "../../services/chatService";
import { sessionService } from "../../services/sessionService";
import { researchService } from "../../services/planService";
import {
  fetchArtifacts,
  fetchProjectContext,
} from "../../services/projectArtifactService";
import { APP_EVENTS } from "../../constants/events";
import { registerComposerInsert } from "../../lib/composerBridge";
import VoiceInputButton, { type VoiceInputHandle } from "../VoiceInputButton";
import CameraCaptureModal from "./CameraCaptureModal";
import FileAttachmentBar from "./FileAttachmentBar";
import type { FileAttachmentBarHandle } from "./FileAttachmentBar";
import SlashCommandMenu, { SLASH_COMMANDS } from "./SlashCommandMenu";
import { executeSideChatSlashCommand } from "../../utils/sideChatCommand";
import MentionMenu, { type MentionItem } from "./MentionMenu";
import { useChatDraft } from "./useChatDraft";
import {
  parseSessionReferencesFromText,
  removeSessionReferenceFromText,
} from "../../utils/sessionReference";
// 2026-11-05（前端控制面简化 A′ v2）：输入框底栏只留「回答模式 + 权限胶囊 + ＋」，
// 语音/发送在右；计划/执行、自动执行、详略、临时对话的入口已收敛。
// 2026-11-10（A′ v3）：权限 × 自主度两个正交旋钮合并为**一个**「协作方式」三档胶囊。
import ReplyModeMenu from "./ReplyModeMenu";
import SecurityTierPill from "./SecurityTierPill";
import ConfirmDialog from "../common/ConfirmDialog";
import { toChatMode, type ReplyMode } from "./replyModeOptions";
import { resolveReplyModeFromSession } from "./replyModeSession";
import { readFileAsBase64 } from "../../utils/format";
import { handleClientError } from "../../utils/handleError";
import { toastError, toastWarning } from "../../stores/toastStore";
import type { Message, AttachedImage } from "../../types";

const EmojiPicker = React.lazy(() => import("./EmojiPicker"));

interface FileAttachment {
  name: string;
  size: number;
  data: string;
}

/** 图片上传状态 */
interface ImageItem {
  /** #14 修复：唯一 id（缩略图 key/上传状态定位用），原用数组索引 key={idx}，
   *  删除中间项后状态错位 */
  id: string;
  /** 本地 File 对象 */
  file: File;
  /** 本地 blob URL（缩略图） */
  previewUrl: string;
  /** 上传状态 */
  status: "pending" | "uploading" | "done" | "error";
  /** 上传进度 0-100 */
  progress: number;
  /** 上传完成后的结果 */
  result?: AttachedImage;
}

const MAX_IMAGE_SIZE = 10 * 1024 * 1024; // 10MB
const MAX_IMAGES_PER_MESSAGE = 20;
const MAX_CONCURRENT_UPLOADS = 3;
const MAX_VISIBLE_THUMBNAILS = 5;

/** 判断是否为图片文件 */
function isImageFile(file: File): boolean {
  return file.type.startsWith("image/");
}

function ChatInput({ fluid = false }: { fluid?: boolean }) {
  const { t } = useTranslation();
  const [showCommands, setShowCommands] = useState(false);
  const [commandIndex, setCommandIndex] = useState(0);
  const [attachments, setAttachments] = useState<FileAttachment[]>([]);
  const [imageItems, setImageItems] = useState<ImageItem[]>([]);
  /** D7：识图翻译——正在 OCR 的图片 id（单并发，按钮转 loading） */
  const [translatingId, setTranslatingId] = useState<string | null>(null);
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
  const [isImageDragOver, setIsImageDragOver] = useState(false);
  // R1 修复：超过 MAX_VISIBLE_THUMBNAILS 时点击 +N 展开全部缩略图（隐藏图片才有移除入口）
  const [showAllThumbnails, setShowAllThumbnails] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  /** L1 修复：进行中的图片上传 Promise（key=图片 id），发送时等待其完成 */
  const inflightUploadsRef = useRef<Map<string, Promise<AttachedImage | null>>>(
    new Map(),
  );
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

  /**
   * 插入 emoji 到输入框
   */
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
   * 上传指定图片列表（并发上限 MAX_CONCURRENT_UPLOADS），状态按 item.id 更新。
   * 相同 id 已在途时复用既有 Promise，避免重复上传（L1 修复配套）。
   */
  const uploadImageItems = useCallback(
    async (items: ImageItem[]): Promise<AttachedImage[]> => {
      const pending = items.filter((item) => item.status === "pending");
      if (pending.length === 0) return [];

      const uploaded: AttachedImage[] = [];
      const total = pending.length;

      for (let i = 0; i < total; i += MAX_CONCURRENT_UPLOADS) {
        const batch = pending.slice(i, i + MAX_CONCURRENT_UPLOADS);
        const results = await Promise.allSettled(
          batch.map((item) => {
            // 已在途：复用既有 promise
            const inflight = inflightUploadsRef.current.get(item.id);
            if (inflight) return inflight;

            const p = (async (): Promise<AttachedImage | null> => {
              // #14 修复：用 item.id 定位（原 p.file === item.file，同一 File 重复
              // 添加时两个条目互相覆盖状态）
              setImageItems((prev) =>
                prev.map((p) =>
                  p.id === item.id
                    ? { ...p, status: "uploading" as const, progress: 0 }
                    : p,
                ),
              );
              try {
                const result = await imageService.upload(item.file, (pct) => {
                  setImageItems((prev) =>
                    prev.map((p) =>
                      p.id === item.id ? { ...p, progress: pct } : p,
                    ),
                  );
                });
                setImageItems((prev) =>
                  prev.map((p) =>
                    p.id === item.id
                      ? {
                          ...p,
                          status: "done" as const,
                          progress: 100,
                          result: {
                            ...result,
                            filename: item.file.name,
                            size: item.file.size,
                          },
                        }
                      : p,
                  ),
                );
                return {
                  ...result,
                  filename: item.file.name,
                  size: item.file.size,
                };
              } catch (e) {
                handleClientError(e, {
                  module: "components:chat:ChatInput",
                  action: "uploadImages",
                });
                setImageItems((prev) =>
                  prev.map((p) =>
                    p.id === item.id ? { ...p, status: "error" as const } : p,
                  ),
                );
                return null;
              }
            })();
            inflightUploadsRef.current.set(item.id, p);
            void p.finally(() => inflightUploadsRef.current.delete(item.id));
            return p;
          }),
        );
        for (const r of results) {
          if (r.status === "fulfilled" && r.value) {
            uploaded.push(r.value);
          }
        }
      }
      return uploaded;
    },
    [],
  );

  /**
   * 处理图片文件选择：过滤非图片文件，检查大小和数量限制
   */
  const handleImageFiles = useCallback(
    (files: FileList | File[]) => {
      const imageFiles = Array.from(files).filter(isImageFile);
      if (imageFiles.length === 0) return;

      const oversized = imageFiles.find((f) => f.size > MAX_IMAGE_SIZE);
      if (oversized) {
        toastWarning(
          t("chat.imageTooLarge", { name: oversized.name, max: "10MB" }),
        );
        return;
      }

      const available = MAX_IMAGES_PER_MESSAGE - imageItems.length;
      if (available <= 0) return;

      const toAdd: ImageItem[] = imageFiles.slice(0, available).map((file) => ({
        // #14 修复：唯一 id（file.name+size+时间戳），避免同 File 重复添加 key 冲突
        id: `${file.name}-${file.size}-${Date.now()}-${Math.random()
          .toString(36)
          .slice(2)}`,
        file,
        previewUrl: URL.createObjectURL(file),
        status: "pending" as const,
        progress: 0,
      }));

      setImageItems((prev) => [...prev, ...toAdd]);
      // L1 修复：选中图片后立即上传（status → done），使"译"按钮（识图翻译）在正常流程可达
      void uploadImageItems(toAdd);
    },
    [t, imageItems, uploadImageItems],
  );

  /** #14 修复：移除单张图片（按唯一 id 定位，原按数组索引删除中间项后错位） */
  const handleRemoveImage = useCallback((id: string) => {
    setImageItems((prev) => {
      const item = prev.find((p) => p.id === id);
      if (item) URL.revokeObjectURL(item.previewUrl);
      return prev.filter((p) => p.id !== id);
    });
  }, []);

  /**
   * 识图翻译（D7）：对已上传图片做 OCR 提取文字，再填入翻译提示词。
   * 用户确认后按普通消息发送；图片附件保留，模型可对照原图。
   */
  const handleTranslateImage = useCallback(
    async (item: ImageItem) => {
      if (item.status !== "done" || !item.result?.path) return;
      setTranslatingId(item.id);
      try {
        const res = await imageService.analyze(item.result.path, "ocr");
        const ocrText = res.text?.trim();
        if (!ocrText) {
          toastWarning(t("translate.ocrFailed"));
          return;
        }
        setInput(`${t("translate.slashPrompt")}${ocrText}`);
      } catch (e) {
        handleClientError(e, {
          module: "components:chat:ChatInput",
          action: "ocr-translate-image",
        });
      } finally {
        setTranslatingId(null);
      }
    },
    // N-31（2026-09-20）：补 `setInput` —— 函数体内使用了它（`:439`），
    // 原依赖数组只有 `[t]`（预存告警）。
    [t, setInput],
  );

  /**
   * 处理非图片文件：读取为 base64 后加入附件列表
   */
  const handleFileAttachments = useCallback(
    async (files: File[]) => {
      const CHAT_INPUT_ATTACHMENT_MAX_FILE_SIZE = 20 * 1024 * 1024;
      const newAttachments: FileAttachment[] = [];

      for (const file of files) {
        if (file.size > CHAT_INPUT_ATTACHMENT_MAX_FILE_SIZE) {
          toastWarning(
            t("chat.fileTooLarge", { name: file.name, max: "20MB" }),
          );
          continue;
        }
        try {
          const data = await readFileAsBase64(file);
          newAttachments.push({ name: file.name, size: file.size, data });
        } catch (e) {
          handleClientError(e, {
            module: "components:chat:ChatInput",
            action: "handleFileAttachments",
          });
          toastWarning(t("chat.fileReadFailed", { name: file.name }));
        }
      }

      if (newAttachments.length > 0) {
        setAttachments((prev) => [...prev, ...newAttachments]);
      }
    },
    [t],
  );

  /** 粘贴图片+文件处理 */
  const handlePaste = useCallback(
    (e: React.ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;

      const imageFiles: File[] = [];
      const otherFiles: File[] = [];

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.kind !== "file") continue;

        try {
          const file = item.getAsFile();
          if (!file) continue;

          if (isImageFile(file)) {
            imageFiles.push(file);
          } else {
            otherFiles.push(file);
          }
        } catch (e) {
          handleClientError(e, {
            module: "components:chat:ChatInput",
            action: "handlePaste",
          });
          // NotAllowedError: 非 HTTPS 环境剪贴板权限不足，弹出文件选择作为回退
          (e as Event).preventDefault();
          fileBarRef.current?.triggerFileInput();
          return;
        }
      }

      if (imageFiles.length > 0) {
        e.preventDefault();
        handleImageFiles(imageFiles);
      }
      if (otherFiles.length > 0) {
        e.preventDefault();
        handleFileAttachments(otherFiles);
      }
    },
    [handleImageFiles, handleFileAttachments],
  );

  /** 拖入文件（图片+文件）统一处理 */
  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsImageDragOver(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsImageDragOver(false);
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setIsImageDragOver(false);
      if (e.dataTransfer?.files) {
        const allFiles = Array.from(e.dataTransfer.files);
        const imgFiles = allFiles.filter(isImageFile);
        const otherFiles = allFiles.filter((f) => !isImageFile(f));

        if (imgFiles.length > 0) handleImageFiles(imgFiles);
        if (otherFiles.length > 0) handleFileAttachments(otherFiles);
      }
    },
    [handleImageFiles, handleFileAttachments],
  );

  /**
   * 发送前收集所有图片附件（L1 修复：图片选中即已上传 done，此处只收集与兜底）：
   * 1) 已 done 的取 result；2) 在途（uploading）等待完成；3) 仍 pending 的补齐上传。
   */
  const uploadImages = useCallback(async (): Promise<AttachedImage[]> => {
    const doneResults: AttachedImage[] = [];

    for (const item of imageItems) {
      if (item.status === "done" && item.result) {
        doneResults.push(item.result);
      }
    }

    const inflight = Array.from(inflightUploadsRef.current.values());
    for (const p of inflight) {
      const r = await p.catch(() => null);
      if (r) doneResults.push(r);
    }

    const pendingItems = imageItems.filter((item) => item.status === "pending");
    if (pendingItems.length > 0) {
      const newly = await uploadImageItems(pendingItems);
      doneResults.push(...newly);
    }

    return doneResults;
  }, [imageItems, uploadImageItems]);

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

  /**
   * 键盘松开事件处理 — 检测 PTT 松手停止录音
   */
  const handleKeyUp = (e: React.KeyboardEvent) => {
    // PTT 松手：Ctrl+Space 松开时停止录音
    if (e.key === " " || e.key === "Control") {
      if (voiceBtnRef.current && voiceIsRecording) {
        voiceBtnRef.current.stop();
      }
    }
  };

  /**
   * 键盘事件处理
   */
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
          {/* 图片缩略图预览条 */}
          {imageItems.length > 0 && (
            <div className="mb-2 flex items-center gap-2 flex-wrap">
              {/* R1 修复：showAllThumbnails 展开时显示全部（隐藏图片也可移除） */}
              {imageItems
                .slice(
                  0,
                  showAllThumbnails
                    ? imageItems.length
                    : MAX_VISIBLE_THUMBNAILS,
                )
                .map((item) => (
                  <div
                    // #14 修复：key 用唯一 id（原 key={idx}，删除中间项后状态错位）
                    key={item.id}
                    className="relative group w-16 h-16 rounded-lg overflow-hidden border border-gray-200 dark:border-gray-600 flex-shrink-0"
                  >
                    <img
                      src={item.previewUrl}
                      alt={item.file.name}
                      className="w-full h-full object-cover"
                    />
                    {item.status === "uploading" && (
                      <div className="absolute inset-0 bg-black/40 flex items-center justify-center">
                        <div className="w-8 h-8 border-2 border-white border-t-transparent rounded-full animate-spin" />
                      </div>
                    )}
                    {item.status === "error" && (
                      <div className="absolute inset-0 bg-red-500/40 flex items-center justify-center text-white text-xs">
                        !
                      </div>
                    )}
                    {/* D7：识图翻译——已上传图片悬停时出现，OCR 后填入翻译提示词 */}
                    {item.status === "done" && (
                      <button
                        type="button"
                        onClick={() => void handleTranslateImage(item)}
                        disabled={translatingId === item.id}
                        className="absolute bottom-0.5 left-0.5 h-5 px-1.5 bg-black/60 text-white rounded text-[10px] leading-none opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity hover:bg-black/80 disabled:opacity-100"
                        title={t("translate.title")}
                        aria-label={t("translate.title")}
                      >
                        {translatingId === item.id
                          ? "..."
                          : t("translate.title")}
                      </button>
                    )}
                    <button
                      onClick={() => handleRemoveImage(item.id)}
                      className="absolute top-0.5 right-0.5 w-5 h-5 bg-black/60 text-white rounded-full flex items-center justify-center opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity text-xs hover:bg-black/80"
                      title={t("chat.removeImage")}
                      aria-label={t("chat.removeImage")}
                    >
                      ×
                    </button>
                  </div>
                ))}
              {/* R1 修复：+N 由纯 div 改为按钮，点击展开/收起全部缩略图 */}
              {imageItems.length > MAX_VISIBLE_THUMBNAILS && (
                <button
                  type="button"
                  onClick={() => setShowAllThumbnails((v) => !v)}
                  className="w-16 h-16 rounded-lg border border-gray-200 dark:border-gray-600 flex items-center justify-center text-sm text-gray-500 dark:text-gray-400 flex-shrink-0 hover:border-blue-400 hover:text-blue-500 transition-colors cursor-pointer"
                  title={
                    showAllThumbnails
                      ? t("chat.collapse")
                      : t("chat.expandAllImages")
                  }
                >
                  {showAllThumbnails
                    ? t("chat.collapse")
                    : `+${imageItems.length - MAX_VISIBLE_THUMBNAILS}`}
                </button>
              )}
            </div>
          )}

          {/* 拖入覆盖层 */}
          {isImageDragOver && (
            <div className="mb-2 p-4 border-2 border-dashed border-blue-400 dark:border-blue-500 rounded-lg bg-blue-50 dark:bg-blue-900/20 text-center text-sm text-blue-600 dark:text-blue-400">
              {t("chat.dropImageHere")}
            </div>
          )}

          {/* 文件附件栏 */}
          <FileAttachmentBar
            ref={fileBarRef}
            attachments={attachments}
            onAttachmentsChange={setAttachments}
            disabled={
              !currentSession ||
              (!messageQueueEnabled && isSending) ||
              isUploading
            }
          />

          {/* 输入框区域 */}
          <div className="relative">
            {/* 快捷命令菜单 */}
            <SlashCommandMenu
              input={input}
              show={showCommands}
              commandIndex={commandIndex}
              onSelect={(cmd) => {
                setInput(cmd.key + " ");
                setShowCommands(false);
              }}
              onHover={setCommandIndex}
            />

            {/* @ 引用自动补全菜单 */}
            <MentionMenu
              query={mentionQuery}
              show={showMentions}
              selectedIndex={mentionIndex}
              sessionFiles={sessionFiles}
              projectItems={projectMentionItems}
              onSelect={handleMentionSelect}
              onHover={setMentionIndex}
            />

            {/* Emoji 选择器 */}
            {showEmojiPicker && (
              <Suspense fallback={<div className="h-64 w-72" />}>
                <EmojiPicker
                  onSelect={handleEmojiSelect}
                  onClose={() => setShowEmojiPicker(false)}
                />
              </Suspense>
            )}

            {/* 2026-12-25：会话引用提示 Chip（来源输入文本 canonical mention） */}
            {parsedSessionRefs.length > 0 && (
              <div className="mb-2 flex flex-wrap items-center gap-1">
                <span className="text-[10px] text-gray-400">
                  {t("chat.sessionReferences", "引用会话")}
                </span>
                {Array.from(
                  new Map(
                    parsedSessionRefs.map((ref) => [ref.sessionId, ref]),
                  ).values(),
                ).map((ref) => {
                  const info = sessionRefInfo[ref.sessionId];
                  const canOpen = Boolean(info?.exists && !info.archived);
                  return (
                    <span
                      key={ref.sessionId}
                      title={
                        !info
                          ? ref.sessionId
                          : !info.exists
                            ? t("chat.sessionReferenceMissing", {
                                id: ref.sessionId,
                              })
                            : info.archived
                              ? t("chat.sessionReferenceArchived", {
                                  id: ref.sessionId,
                                })
                              : t("chat.sessionReferenceOpen", {
                                  label: info.label,
                                })
                      }
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300"
                    >
                      <button
                        type="button"
                        disabled={!canOpen}
                        onClick={() => {
                          if (!canOpen) return;
                          void useSessionStore
                            .getState()
                            .switchSession(ref.sessionId);
                        }}
                        className="inline-flex items-center gap-1 disabled:cursor-not-allowed disabled:opacity-70"
                      >
                        🔗 {info?.label ?? ref.label}
                        {info && !info.exists
                          ? t("chat.sessionReferenceMissingShort")
                          : ""}
                        {info?.archived
                          ? t("chat.sessionReferenceArchivedShort")
                          : ""}
                      </button>
                      <button
                        type="button"
                        aria-label={t("chat.sessionReferenceRemoveAria", {
                          label: ref.label,
                        })}
                        title={t("chat.sessionReferenceRemoveTitle")}
                        onClick={() => {
                          setInput(
                            removeSessionReferenceFromText(
                              input,
                              ref.sessionId,
                            ),
                          );
                        }}
                        className="ml-0.5 opacity-70 hover:opacity-100"
                      >
                        ×
                      </button>
                    </span>
                  );
                })}
              </div>
            )}
            {/* 回复消息预览 */}
            {replyMessage && (
              <div className="mb-2 flex items-center gap-2 p-2 bg-blue-50 dark:bg-blue-900/20 rounded-lg border border-blue-200 dark:border-blue-800">
                <span className="text-xs text-blue-600 dark:text-blue-400 font-medium">
                  {replyMessage.role === "user"
                    ? `${t("chat.replyTo")}${t("chat.user")}`
                    : `${t("chat.replyTo")}${t("chat.assistant")}`}
                  :
                </span>
                <span className="text-xs text-gray-600 dark:text-gray-400 truncate max-w-xs">
                  {typeof replyMessage.content === "string"
                    ? replyMessage.content.length > 50
                      ? replyMessage.content.slice(0, 50) + "..."
                      : replyMessage.content
                    : t("chat.complexContent")}
                </span>
                <button
                  onClick={() => {
                    setReplyMessage(null);
                    useChatStore.getState().setReplyMessage(null);
                  }}
                  className="ml-auto p-1 text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 rounded transition-colors"
                  title={t("chat.cancelReply")}
                >
                  ✕
                </button>
              </div>
            )}
            {/* 编辑消息预览 */}
            {editTarget && (
              <div className="mb-2 p-2 bg-amber-50 dark:bg-amber-900/20 rounded-lg border border-amber-200 dark:border-amber-800">
                <div className="flex items-center gap-2">
                  <span className="text-xs text-amber-600 dark:text-amber-400 font-medium">
                    {t("chat.editMessage")}:
                  </span>
                  <span className="text-xs text-gray-600 dark:text-gray-400 truncate max-w-xs">
                    {typeof editTarget.content === "string"
                      ? editTarget.content.length > 50
                        ? editTarget.content.slice(0, 50) + "..."
                        : editTarget.content
                      : t("chat.complexContent")}
                  </span>
                  <button
                    onClick={() => {
                      setEditTarget(null);
                      useChatStore.getState().setEditTarget(null);
                      setInput("");
                    }}
                    className="ml-auto p-1 text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 rounded transition-colors"
                    title={t("chat.cancelEdit")}
                  >
                    ✕
                  </button>
                </div>
                {/* 另存为分支勾选框 */}
                <label className="flex items-center gap-2 mt-1.5 text-xs text-gray-500 dark:text-gray-400 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    id="branch-on-edit"
                    checked={branchOnEdit}
                    onChange={(e) => setBranchOnEdit(e.target.checked)}
                    className="w-3.5 h-3.5 rounded border-gray-300 dark:border-gray-600 text-amber-500 focus:ring-amber-500"
                  />
                  {t("chat.branchOnEdit")}
                </label>
              </div>
            )}
            {/* R3 修复：流式（非排队模式）阻止发送时的可见提示 */}
            {streamBlockedHint && (
              <div className="mb-1.5 px-2 py-1 text-xs text-amber-600 dark:text-amber-400 bg-amber-50 dark:bg-amber-900/20 rounded-lg border border-amber-200 dark:border-amber-800 animate-pulse">
                ⏳ {t("chat.streamBlockedHint")}
              </div>
            )}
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
              <div
                className="flex items-center justify-between gap-1"
                title={t("chat.controlGroupHint")}
              >
                <div className="flex min-w-0 items-center gap-1">
                  <ReplyModeMenu
                    value={chatMode}
                    onChange={setChatMode}
                    sessionId={currentSession?.id}
                    effortLevel={currentSession?.effortLevel}
                    onEffortReset={() => {
                      // 档位承载思考预算 ⇒ 详略归零；事实来源仍是后端，广播回填为准
                      const changedId = currentSession?.id;
                      if (!changedId) return;
                      useRootStore.setState((s) => ({
                        chatSessions: s.chatSessions.map((item) =>
                          item.id === changedId
                            ? { ...item, effortLevel: "auto" }
                            : item,
                        ),
                      }));
                    }}
                    disabled={!currentSession}
                  />
                  {/* P3（2026-11-07）：两个旋钮语义不同，用分隔线 + 分组提示区分：
                      左＝回答模式（模型档位/工具集），右＝默认安全档位（P0 三档 + 许愿式 / 高级） */}
                  <span
                    aria-hidden="true"
                    className="mx-0.5 h-3 w-px shrink-0 bg-gray-300 dark:bg-gray-600"
                  />
                  {/* 2026-12-20 合并为单一胶囊：原 CollaborationPill 与三档安全胶囊重复
                      （同写 permission_mode）→ 安全三档为主轴，许愿式/高级 9 档折叠进同一菜单 */}
                  <SecurityTierPill
                    sessionId={currentSession?.id}
                    permissionMode={currentSession?.permissionMode}
                    approvalMode={currentSession?.approvalMode}
                    autonomy={currentSession?.autonomy}
                    sessionType={currentSession?.sessionType}
                    onChanged={(preset) => {
                      const changedId = currentSession?.id;
                      if (!changedId) return;
                      useRootStore.setState((s) => ({
                        chatSessions: s.chatSessions.map((item) =>
                          item.id === changedId
                            ? {
                                ...item,
                                approvalMode: preset.approvalMode,
                                permissionMode: preset.permissionMode,
                                sandboxPermissionLevel: preset.permissionLevel,
                                ...(item.autonomy === "demand"
                                  ? { autonomy: "interactive" as const }
                                  : {}),
                              }
                            : item,
                        ),
                      }));
                    }}
                    onMetaChanged={({ autonomy, permissionMode }) => {
                      const changedId = currentSession?.id;
                      if (!changedId) return;
                      useRootStore.setState((s) => ({
                        chatSessions: s.chatSessions.map((item) =>
                          item.id === changedId
                            ? { ...item, autonomy, permissionMode }
                            : item,
                        ),
                      }));
                    }}
                    disabled={isStreaming}
                  />
                  {/* ＋：图片 / 文件 / 表情（一个入口收纳三类附件动作） */}
                  <div className="relative" ref={uploadMenuRef}>
                    <input
                      ref={imageInputRef}
                      id="image-upload-input"
                      type="file"
                      accept="image/*"
                      multiple
                      className="hidden"
                      onChange={(e) => {
                        if (e.target.files) handleImageFiles(e.target.files);
                        e.target.value = "";
                      }}
                    />
                    <button
                      onClick={() => setShowUploadMenu(!showUploadMenu)}
                      aria-label={t("chat.moreActions")}
                      disabled={!currentSession || isUploading}
                      className="rounded p-1 text-gray-400 transition-colors hover:text-gray-600 disabled:cursor-not-allowed disabled:opacity-50 dark:hover:text-gray-300"
                      title={t("chat.moreActions")}
                    >
                      <svg
                        className="h-4 w-4"
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2}
                          d="M12 4v16m8-8H4"
                        />
                      </svg>
                    </button>
                    {showUploadMenu && (
                      <div className="absolute bottom-full left-0 z-20 mb-1 w-36 rounded-lg border border-gray-200 bg-white py-1 shadow-lg dark:border-gray-700 dark:bg-gray-800">
                        <button
                          onClick={() => {
                            imageInputRef.current?.click();
                            setShowUploadMenu(false);
                          }}
                          className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-gray-700 transition-colors hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700"
                        >
                          <svg
                            className="h-4 w-4"
                            fill="none"
                            stroke="currentColor"
                            viewBox="0 0 24 24"
                          >
                            <path
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              strokeWidth={2}
                              d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z"
                            />
                          </svg>
                          {t("chat.uploadImage")}
                        </button>
                        <button
                          onClick={() => {
                            setShowCameraCapture(true);
                            setShowUploadMenu(false);
                          }}
                          className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-gray-700 transition-colors hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700"
                        >
                          <svg
                            className="h-4 w-4"
                            fill="none"
                            stroke="currentColor"
                            viewBox="0 0 24 24"
                          >
                            <path
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              strokeWidth={2}
                              d="M3 9a2 2 0 012-2h.93a2 2 0 001.664-.89l.812-1.22A2 2 0 0110.07 4h3.86a2 2 0 011.664.89l.812 1.22A2 2 0 0018.07 7H19a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V9z"
                            />
                            <path
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              strokeWidth={2}
                              d="M15 13a3 3 0 11-6 0 3 3 0 016 0z"
                            />
                          </svg>
                          {t("chat.cameraCapture")}
                        </button>
                        <button
                          onClick={() => {
                            fileBarRef.current?.triggerFileInput();
                            setShowUploadMenu(false);
                          }}
                          className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-gray-700 transition-colors hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700"
                        >
                          <svg
                            className="h-4 w-4"
                            fill="none"
                            stroke="currentColor"
                            viewBox="0 0 24 24"
                          >
                            <path
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              strokeWidth={2}
                              d="M15.172 7l-6.586 6.586a2 2 0 102.828 2.828l6.414-6.586a4 4 0 00-5.656-5.656l-6.415 6.585a6 6 0 108.486 8.486L20.5 13"
                            />
                          </svg>
                          {t("chat.uploadFile")}
                        </button>
                        <button
                          onClick={() => {
                            setShowEmojiPicker(true);
                            setShowUploadMenu(false);
                          }}
                          className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-gray-700 transition-colors hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700"
                        >
                          <svg
                            className="h-4 w-4"
                            fill="none"
                            stroke="currentColor"
                            viewBox="0 0 24 24"
                          >
                            <path
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              strokeWidth={2}
                              d="M14.828 14.828a4 4 0 01-5.656 0M9 10h.01M15 10h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                            />
                          </svg>
                          {t("chat.emoji")}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  <VoiceInputButton
                    ref={voiceBtnRef}
                    isDark={config.theme === "dark"}
                    autoSubmit
                    onShouldSubmit={handleVoiceSubmit}
                    onTranscribed={(text) => {
                      setInput(text);
                      // 填入文字后自动聚焦到输入框
                      textareaRef.current?.focus();
                    }}
                  />
                  {/* CG3: Steering 注入 — 流式执行中可发送指令 */}
                  {isStreaming && currentSession && (
                    <div className="flex items-center gap-1">
                      {showSteering ? (
                        <div className="flex items-center gap-1">
                          <input
                            ref={steeringInputRef}
                            type="text"
                            value={steeringText}
                            onChange={(e) => setSteeringText(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") handleSteering();
                              if (e.key === "Escape") {
                                setShowSteering(false);
                                setSteeringText("");
                              }
                            }}
                            placeholder={t("chat.steeringPlaceholder")}
                            className="w-36 px-2 py-1.5 text-xs bg-amber-50 dark:bg-amber-900/30 border border-amber-300 dark:border-amber-700 rounded-lg text-gray-900 dark:text-gray-100 placeholder-gray-400 focus:outline-none focus:ring-1 focus:ring-amber-400"
                            autoFocus
                          />
                          <button
                            onClick={handleSteering}
                            disabled={!steeringText.trim()}
                            className="px-2 py-1.5 text-xs bg-amber-500 text-white rounded-lg hover:bg-amber-600 disabled:opacity-50 transition-colors"
                          >
                            {t("chat.steeringSend")}
                          </button>
                        </div>
                      ) : (
                        <button
                          onClick={() => {
                            setShowSteering(true);
                            setTimeout(
                              () => steeringInputRef.current?.focus(),
                              50,
                            );
                          }}
                          className="p-1.5 text-amber-500 hover:text-amber-600 dark:hover:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-900/20 rounded-lg transition-colors"
                          title={t("chat.steeringTitle")}
                        >
                          <svg
                            className="w-4 h-4"
                            fill="none"
                            stroke="currentColor"
                            viewBox="0 0 24 24"
                          >
                            <path
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              strokeWidth={2}
                              d="M15 15l-2 5L9 9l11 4-5 2zm0 0l5 5M7.188 2.239l.777 2.897M5.136 7.965l-2.898-.777M13.95 4.05l-2.122 2.122m-5.657 5.656l-2.12 2.122"
                            />
                          </svg>
                        </button>
                      )}
                    </div>
                  )}
                  {isStreaming && !messageQueueEnabled ? (
                    <button
                      onClick={() => stopMessage()}
                      aria-label={t("chat.stopGeneration")}
                      title={t("chat.stopGeneration")}
                      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-gradient-to-r from-red-500 to-red-600 text-white shadow-md transition-all hover:from-red-600 hover:to-red-700 hover:shadow-lg"
                    >
                      <svg
                        className="h-4 w-4"
                        fill="currentColor"
                        viewBox="0 0 24 24"
                      >
                        <rect x="4" y="4" width="16" height="16" rx="2" />
                      </svg>
                    </button>
                  ) : (
                    <button
                      onClick={handleSubmit}
                      aria-label={
                        isStreaming && messageQueueEnabled
                          ? t("chat.queueSend")
                          : t("chat.send")
                      }
                      title={
                        isStreaming && messageQueueEnabled
                          ? t("chat.queueSend")
                          : t("chat.send")
                      }
                      disabled={
                        !currentSession ||
                        (!messageQueueEnabled && isSending) ||
                        isUploading ||
                        (!input.trim() &&
                          attachments.length === 0 &&
                          imageItems.length === 0)
                      }
                      className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-gradient-to-r from-blue-500 to-blue-600 text-white shadow-md transition-all hover:from-blue-600 hover:to-blue-700 hover:shadow-lg disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {isUploading || isSending ? (
                        <svg
                          className="h-4 w-4 animate-spin"
                          fill="none"
                          viewBox="0 0 24 24"
                        >
                          <circle
                            className="opacity-25"
                            cx="12"
                            cy="12"
                            r="10"
                            stroke="currentColor"
                            strokeWidth="4"
                          />
                          <path
                            className="opacity-75"
                            fill="currentColor"
                            d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
                          />
                        </svg>
                      ) : (
                        <svg
                          className="h-4 w-4"
                          fill="none"
                          stroke="currentColor"
                          viewBox="0 0 24 24"
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            strokeWidth={2}
                            d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8"
                          />
                        </svg>
                      )}
                      {/* 排队数量用小徽标，不再撑宽按钮 */}
                      {!isUploading &&
                        !isSending &&
                        messageQueueEnabled &&
                        messageQueue.length > 0 && (
                          <span className="absolute -top-1 -right-1 min-w-[16px] rounded-full bg-blue-700 px-1 text-center text-[10px] leading-4 text-white">
                            {messageQueue.length + 1}
                          </span>
                        )}
                    </button>
                  )}
                </div>
              </div>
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
