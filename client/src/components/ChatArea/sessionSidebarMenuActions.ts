/**
 * 会话历史侧栏右键菜单操作（P2 切片 4 / issue #1350）
 *
 * 自 SessionHistorySidebar.tsx 抽出，减少组件行数；行为逐字不变。
 */
import type { Dispatch, SetStateAction } from "react";
import type { TFunction } from "i18next";
import type { Session } from "../../types";
import { sessionService } from "../../services/sessionService";
import { handleClientError } from "../../utils/handleError";
import {
  sanitizeFilename,
  triggerBlobDownload,
} from "../../utils/exportMessage";
import { formatSessionReferenceMention } from "../../utils/sessionReference";

export interface SidebarContextMenuState {
  x: number;
  y: number;
  sessionId: string;
}

export function createSessionSidebarMenuActions(params: {
  sessions: Session[];
  t: TFunction;
  setContextMenu: Dispatch<SetStateAction<SidebarContextMenuState | null>>;
  setEditingId: (id: string | null) => void;
  setEditTitle: (title: string) => void;
}): {
  handleRenameFromMenu: (sessionId: string) => void;
  handleCopyIdFromMenu: (sessionId: string) => void;
  handleExportTranscriptMarkdown: (sessionId: string) => Promise<void>;
  handleCopyReferenceFromMenu: (sessionId: string) => Promise<void>;
  handleExportSession: (
    sessionId: string,
    format: "json" | "md",
  ) => Promise<void>;
  handleExportTranscript: (sessionId: string) => Promise<void>;
} {
  const { sessions, t, setContextMenu, setEditingId, setEditTitle } = params;
  // 右键菜单操作
  const handleRenameFromMenu = (sessionId: string) => {
    const session = sessions.find((s) => s.id === sessionId);
    if (session) {
      setEditTitle(session.title);
      setEditingId(sessionId);
    }
    setContextMenu(null);
  };

  const handleCopyIdFromMenu = (sessionId: string) => {
    navigator.clipboard.writeText(sessionId);
    setContextMenu(null);
  };

  /** 2026-12-25：服务端脱敏转录 Markdown 下载 */
  const handleExportTranscriptMarkdown = async (sessionId: string) => {
    try {
      const session = sessions.find((s) => s.id === sessionId);
      const title = sanitizeFilename(session?.title || "session");
      const blob = await sessionService.exportTranscriptMarkdown(sessionId, {
        redact: true,
      });
      triggerBlobDownload(blob, `${title}.transcript.md`);
    } catch (e) {
      handleClientError(e, {
        module: "ui:session-sidebar",
        action: "exportTranscriptMarkdown",
      });
    } finally {
      setContextMenu(null);
    }
  };

  /** 2026-12-25：复制 canonical 会话引用 mention（可粘贴到输入框/其他会话） */
  const handleCopyReferenceFromMenu = async (sessionId: string) => {
    try {
      const session = sessions.find((s) => s.id === sessionId);
      const mention = formatSessionReferenceMention({
        sessionId,
        label: session?.title || sessionId,
      });
      await navigator.clipboard.writeText(mention);
    } catch (e) {
      handleClientError(e, {
        module: "ui:session-sidebar",
        action: "copySessionReference",
      });
    } finally {
      setContextMenu(null);
    }
  };

  const handleExportSession = async (
    sessionId: string,
    format: "json" | "md",
  ) => {
    try {
      const session = sessions.find((s) => s.id === sessionId);
      if (!session) return;
      // P3: 仅导出会话元数据（非完整消息）。完整对话导出请使用 SessionHeader 的导出功能。
      const exportedTitle = sanitizeFilename(session.title || "session");
      if (format === "md") {
        const md = `# ${session.title || "session"}\n\n- ID: ${session.id}\n- ${t("chat.exportMetaCreatedAt", { time: session.createdAt })}\n- ${t("chat.exportMetaUpdatedAt", { time: session.updatedAt })}\n- ${t("chat.exportMetaMessageCountPlain", { count: session.messageCount ?? "N/A" })}\n`;
        triggerBlobDownload(
          new Blob([md], { type: "text/markdown" }),
          `${exportedTitle}.md`,
        );
      } else {
        const data = JSON.stringify(session, null, 2);
        triggerBlobDownload(
          new Blob([data], { type: "application/json" }),
          `${exportedTitle}.json`,
        );
      }
    } catch (e) {
      // P2-6（2026-09-27）：原实现只有 try/finally、**无 catch** ⇒ 导出失败静默无感（违背 §1.9）
      handleClientError(e, {
        module: "ui:session-sidebar",
        action: "exportSessionMeta",
      });
    } finally {
      setContextMenu(null);
    }
  };

  /** 2026-12-25：服务端脱敏转录导出（默认脱敏，排除 system/thinking） */
  const handleExportTranscript = async (sessionId: string) => {
    try {
      const session = sessions.find((s) => s.id === sessionId);
      const title = sanitizeFilename(session?.title || "session");
      const transcript = await sessionService.exportTranscriptJson(sessionId, {
        redact: true,
      });
      triggerBlobDownload(
        new Blob([JSON.stringify(transcript, null, 2)], {
          type: "application/json;charset=utf-8",
        }),
        `${title}.transcript.json`,
      );
    } catch (e) {
      handleClientError(e, {
        module: "ui:session-sidebar",
        action: "exportTranscript",
      });
    } finally {
      setContextMenu(null);
    }
  };
  return {
    handleRenameFromMenu,
    handleCopyIdFromMenu,
    handleExportTranscriptMarkdown,
    handleCopyReferenceFromMenu,
    handleExportSession,
    handleExportTranscript,
  };
}
