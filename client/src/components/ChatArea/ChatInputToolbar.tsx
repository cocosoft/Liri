import React from "react";
import { useTranslation } from "react-i18next";
import { useRootStore } from "../../stores/root-store";
import type { Session } from "../../types";
import VoiceInputButton, { type VoiceInputHandle } from "../VoiceInputButton";
import ReplyModeMenu from "./ReplyModeMenu";
import SecurityTierPill from "./SecurityTierPill";
import type { ReplyMode } from "./replyModeOptions";
import type { FileAttachmentBarHandle } from "./FileAttachmentBar";
import type { FileAttachment, ImageItem } from "./useChatInputAttachments";

interface ChatInputToolbarProps {
  chatMode: ReplyMode;
  onChatModeChange: (mode: ReplyMode) => void;
  currentSession: Session | null;
  isStreaming: boolean;
  isUploading: boolean;
  isSending: boolean;
  messageQueueEnabled: boolean;
  messageQueue: readonly unknown[];
  input: string;
  attachments: FileAttachment[];
  imageItems: ImageItem[];
  isDark: boolean;
  showUploadMenu: boolean;
  setShowUploadMenu: React.Dispatch<React.SetStateAction<boolean>>;
  uploadMenuRef: React.RefObject<HTMLDivElement | null>;
  imageInputRef: React.RefObject<HTMLInputElement | null>;
  handleImageFiles: (files: FileList | File[]) => void;
  setShowCameraCapture: React.Dispatch<React.SetStateAction<boolean>>;
  fileBarRef: React.RefObject<FileAttachmentBarHandle | null>;
  setShowEmojiPicker: React.Dispatch<React.SetStateAction<boolean>>;
  voiceBtnRef: React.RefObject<VoiceInputHandle | null>;
  handleVoiceSubmit: (text: string) => void | Promise<void>;
  onVoiceTranscribed: (text: string) => void;
  showSteering: boolean;
  setShowSteering: React.Dispatch<React.SetStateAction<boolean>>;
  steeringText: string;
  setSteeringText: React.Dispatch<React.SetStateAction<string>>;
  steeringInputRef: React.RefObject<HTMLInputElement | null>;
  handleSteering: () => void | Promise<void>;
  handleSubmit: () => void | Promise<void>;
  stopMessage: () => void;
}

/** 输入框底栏：回答模式 / 安全档位 / 附件菜单 / 语音 / Steering / 发送与停止 */
export default function ChatInputToolbar({
  chatMode,
  onChatModeChange,
  currentSession,
  isStreaming,
  isUploading,
  isSending,
  messageQueueEnabled,
  messageQueue,
  input,
  attachments,
  imageItems,
  isDark,
  showUploadMenu,
  setShowUploadMenu,
  uploadMenuRef,
  imageInputRef,
  handleImageFiles,
  setShowCameraCapture,
  fileBarRef,
  setShowEmojiPicker,
  voiceBtnRef,
  handleVoiceSubmit,
  onVoiceTranscribed,
  showSteering,
  setShowSteering,
  steeringText,
  setSteeringText,
  steeringInputRef,
  handleSteering,
  handleSubmit,
  stopMessage,
}: ChatInputToolbarProps) {
  const { t } = useTranslation();

  return (
    <div
      className="flex items-center justify-between gap-1"
      title={t("chat.controlGroupHint")}
    >
      <div className="flex min-w-0 items-center gap-1">
        <ReplyModeMenu
          value={chatMode}
          onChange={onChatModeChange}
          sessionId={currentSession?.id}
          effortLevel={currentSession?.effortLevel}
          onEffortReset={() => {
            // 档位承载思考预算 ⇒ 详略归零；事实来源仍是后端，广播回填为准
            const changedId = currentSession?.id;
            if (!changedId) return;
            useRootStore.setState((s) => ({
              chatSessions: s.chatSessions.map((item) =>
                item.id === changedId ? { ...item, effortLevel: "auto" } : item,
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
          isDark={isDark}
          autoSubmit
          onShouldSubmit={handleVoiceSubmit}
          onTranscribed={(text) => {
            onVoiceTranscribed(text);
            // 填入文字后自动聚焦到输入框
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
                  setTimeout(() => steeringInputRef.current?.focus(), 50);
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
            <svg className="h-4 w-4" fill="currentColor" viewBox="0 0 24 24">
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
  );
}
