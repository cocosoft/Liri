import React, { Suspense } from "react";
import { useTranslation } from "react-i18next";
import { useSessionStore } from "../../stores/sessionStore";
import { removeSessionReferenceFromText } from "../../utils/sessionReference";
import SlashCommandMenu from "./SlashCommandMenu";
import MentionMenu, { type MentionItem } from "./MentionMenu";
import type { Message } from "../../types";

const EmojiPicker = React.lazy(() => import("./EmojiPicker"));

interface ChatInputOverlaysProps {
  input: string;
  setInput: (value: string) => void;
  showCommands: boolean;
  commandIndex: number;
  onCommandSelect: (key: string) => void;
  onCommandHover: (index: number) => void;
  showMentions: boolean;
  mentionQuery: string;
  mentionIndex: number;
  sessionFiles: React.ComponentProps<typeof MentionMenu>["sessionFiles"];
  projectMentionItems: React.ComponentProps<typeof MentionMenu>["projectItems"];
  onMentionSelect: (item: MentionItem) => void;
  onMentionHover: (index: number) => void;
  showEmojiPicker: boolean;
  setShowEmojiPicker: (show: boolean) => void;
  onEmojiSelect: (emoji: string) => void;
  parsedSessionRefs: ReadonlyArray<{ sessionId: string; label: string }>;
  sessionRefInfo: Record<
    string,
    { exists: boolean; label: string; archived: boolean }
  >;
  replyMessage: Message | null;
  onCancelReply: () => void;
  editTarget: Message | null;
  branchOnEdit: boolean;
  setBranchOnEdit: (value: boolean) => void;
  onCancelEdit: () => void;
  streamBlockedHint: boolean;
}

/** 输入框上方的菜单、会话引用、回复/编辑预览与流式阻止提示 */
export default function ChatInputOverlays({
  input,
  setInput,
  showCommands,
  commandIndex,
  onCommandSelect,
  onCommandHover,
  showMentions,
  mentionQuery,
  mentionIndex,
  sessionFiles,
  projectMentionItems,
  onMentionSelect,
  onMentionHover,
  showEmojiPicker,
  setShowEmojiPicker,
  onEmojiSelect,
  parsedSessionRefs,
  sessionRefInfo,
  replyMessage,
  onCancelReply,
  editTarget,
  branchOnEdit,
  setBranchOnEdit,
  onCancelEdit,
  streamBlockedHint,
}: ChatInputOverlaysProps) {
  const { t } = useTranslation();

  return (
    <>
      {/* 快捷命令菜单 */}
      <SlashCommandMenu
        input={input}
        show={showCommands}
        commandIndex={commandIndex}
        onSelect={(cmd) => onCommandSelect(cmd.key)}
        onHover={onCommandHover}
      />

      {/* @ 引用自动补全菜单 */}
      <MentionMenu
        query={mentionQuery}
        show={showMentions}
        selectedIndex={mentionIndex}
        sessionFiles={sessionFiles}
        projectItems={projectMentionItems}
        onSelect={onMentionSelect}
        onHover={onMentionHover}
      />

      {/* Emoji 选择器 */}
      {showEmojiPicker && (
        <Suspense fallback={<div className="h-64 w-72" />}>
          <EmojiPicker
            onSelect={onEmojiSelect}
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
                      removeSessionReferenceFromText(input, ref.sessionId),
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
            onClick={onCancelReply}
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
              onClick={onCancelEdit}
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
    </>
  );
}
