import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { resolveTitleRefreshMaterial } from "../../utils/sessionTitleMaterial";
import { sessionService } from "../../services/sessionService";
import { sseService } from "../../services/sseService";
import { handleClientError } from "../../utils/handleError";
import { createLogger } from "../../utils/logger";
import { useSessionStore } from "../../stores/sessionStore";
import { useChatStore } from "../../stores/chat";
import { staleSessionCache } from "../../stores/chat/chat-history.slice";
import { useChatInspectorStore } from "../../stores/chatInspectorStore";
import { isSessionMetadataConflictError } from "../../utils/sessionMetadataConflict";
import {
  formatTurnMetadataSummary,
  type TurnMetadataSummary,
} from "../../utils/turnMetadata";
import { splitOccurrenceSnippet } from "../../utils/occurrenceSnippet";
import {
  sanitizeFilename,
  triggerBlobDownload,
} from "../../utils/exportMessage";

const logger = createLogger("SessionOrganizationPanel");

interface SessionOrganizationPanelProps {
  sessionId: string;
}

interface ReadState {
  lastReadSeq: number;
  lastReadAt?: number;
  lastSeq: number;
  hasUnread: boolean;
}

interface LineageChild {
  id: string;
  title?: string;
  sideChat?: boolean;
  archivedAt?: string;
  status?: string;
  updatedAt?: string | number;
  used?: boolean;
}

interface Lineage {
  parentSessionId?: string;
  seedLength?: number;
  ancestors: Array<{ id: string; title?: string }>;
  children: LineageChild[];
}

type SideChatActivityStatus = "running" | "attention" | "done";

function sideChatActivityStatus(status?: string): SideChatActivityStatus {
  if (status === "running") return "running";
  if (status === "requires_action") return "attention";
  return "done";
}

function sideChatUpdatedAt(value?: string | number): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return 0;
}

interface SessionStatsSummary {
  turns: number;
  steps: number;
  llmRequests: number;
  toolCalls: number;
  toolErrorCount: number;
  llmErrorCount: number;
  llmAbortedCount: number;
  llmWallMs: number;
  toolWallMs: number;
  firstTokenMs?: number;
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  compactionCount: number;
  eventCount: number;
  lastSeq: number;
  modelBreakdown?: Record<
    string,
    {
      llmRequests: number;
      llmWallMs: number;
      promptTokens: number;
      completionTokens: number;
      cacheReadTokens: number;
      cacheCreationTokens: number;
      totalTokens: number;
      llmErrorCount: number;
      llmAbortedCount: number;
    }
  >;
}

interface EventHit {
  seq: number;
  type: string;
  messageId?: string;
  snippet: string;
  score: number;
}

interface SessionAttachmentItem {
  type: string;
  identityKey: string;
  payload: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

interface SessionObservationPayload {
  observation?: {
    sessionId?: string;
    generation?: number;
    lastSeq?: number;
    eventCount?: number;
    eventRevision?: string;
    summary?: Record<string, unknown>;
    surface?: Record<string, unknown>;
  };
  liveTurnSnapshot?: unknown;
}

interface SessionProjectionMeta {
  key: string;
  stateVersion?: number;
}

interface SessionProjectionDetail {
  key: string;
  stateVersion?: number;
  eventRevision?: string;
  value: unknown;
}

interface SessionTimelineResult {
  sessionId: string;
  untilSeq: number | null;
  tailSeq: number;
  eventCount: number;
  isHistoricalSlice: boolean;
  messages: Array<{
    id?: string;
    role?: string;
    content?: unknown;
  }>;
}

function summarizeTimelineMessage(message: {
  role?: string;
  content?: unknown;
}): string {
  if (typeof message.content === "string") return message.content.slice(0, 160);
  try {
    return JSON.stringify(message.content ?? "").slice(0, 160);
  } catch {
    // @ignore-catch — 仅用于历史时点消息摘要降级展示
    return "";
  }
}

interface SessionMemoryItem {
  id?: string;
  type?: string;
  category?: string;
  content?: string;
  text?: string;
  summary?: string;
  memory?: string;
  createdAt?: number;
  timestamp?: number;
  [key: string]: unknown;
}

function summarizeMemoryItem(item: SessionMemoryItem): string {
  for (const key of ["content", "text", "summary", "memory"] as const) {
    const value = item[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  try {
    return JSON.stringify(item).slice(0, 200);
  } catch {
    // @ignore-catch — 仅用于记忆摘要降级展示
    return "";
  }
}

function summarizeAttachmentPayload(payload: Record<string, unknown>): string {
  for (const key of ["path", "filePath", "url", "name", "title"]) {
    const value = payload[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  try {
    return JSON.stringify(payload).slice(0, 120);
  } catch {
    // @ignore-catch — 仅用于附件摘要降级展示，失败返回空摘要
    return "";
  }
}

/**
 * 2026-12-25：会话详情内嵌的读状态 / 血缘 / 全日志事件搜索面板。
 * 仅消费服务端 API，不复制本地事实源。
 */
export default function SessionOrganizationPanel({
  sessionId,
}: SessionOrganizationPanelProps) {
  const { t } = useTranslation();
  const [readState, setReadState] = useState<ReadState | null>(null);
  const [readStateError, setReadStateError] = useState<string | null>(null);
  const [lineage, setLineage] = useState<Lineage | null>(null);
  const [stats, setStats] = useState<SessionStatsSummary | null>(null);
  const [turnOutline, setTurnOutline] = useState<Array<{
    turnIndex: number;
    startSeq: number;
    status: "open" | "settled";
    metadata?: TurnMetadataSummary;
  }> | null>(null);
  const [sectionInput, setSectionInput] = useState("");
  const [sectionSaving, setSectionSaving] = useState(false);
  const [sectionRevision, setSectionRevision] = useState(0);
  const [sectionError, setSectionError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<EventHit[]>([]);
  const [searchMode, setSearchMode] = useState<"events" | "occurrences">(
    "events",
  );
  const [occurrences, setOccurrences] = useState<
    Array<{
      seq: number;
      role: "user" | "assistant";
      messageId?: string;
      turnId?: string;
      occurrenceIndex: number;
      snippet: string;
      snippetMatchRange: { start: number; end: number };
    }>
  >([]);
  const [occurrenceTotal, setOccurrenceTotal] = useState(0);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sideChatCreating, setSideChatCreating] = useState(false);
  const [sideChatError, setSideChatError] = useState<string | null>(null);
  const [sideChatArchivingId, setSideChatArchivingId] = useState<
    string | null
  >(null);
  const [sideChatActionError, setSideChatActionError] = useState<string | null>(
    null,
  );
  const [sideChatRenamingId, setSideChatRenamingId] = useState<string | null>(
    null,
  );
  const [sideChatRenameDraft, setSideChatRenameDraft] = useState("");
  const [sideChatRenameSaving, setSideChatRenameSaving] = useState(false);
  const [titleRegenerating, setTitleRegenerating] = useState(false);
  const [titleFeedback, setTitleFeedback] = useState<string | null>(null);
  const [attachments, setAttachments] = useState<
    SessionAttachmentItem[] | null
  >(null);
  const [attachmentBusyKey, setAttachmentBusyKey] = useState<string | null>(
    null,
  );
  const [attachmentFormOpen, setAttachmentFormOpen] = useState(false);
  const [attachmentFormType, setAttachmentFormType] = useState("");
  const [attachmentFormKey, setAttachmentFormKey] = useState("");
  const [attachmentFormPayload, setAttachmentFormPayload] = useState("{}");
  const [attachmentFormError, setAttachmentFormError] = useState<string | null>(
    null,
  );
  const [attachmentSaving, setAttachmentSaving] = useState(false);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [attachmentOwners, setAttachmentOwners] = useState<
    Record<string, string[]>
  >({});
  const [memoryQuery, setMemoryQuery] = useState("");
  const [memoryItems, setMemoryItems] = useState<SessionMemoryItem[] | null>(
    null,
  );
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const memorySeqRef = useRef(0);
  const [observation, setObservation] =
    useState<SessionObservationPayload | null>(null);
  const [projections, setProjections] = useState<
    SessionProjectionMeta[] | null
  >(null);
  const [projectionDetail, setProjectionDetail] =
    useState<SessionProjectionDetail | null>(null);
  const [projectionLoadingKey, setProjectionLoadingKey] = useState<
    string | null
  >(null);
  const [diagnosticsError, setDiagnosticsError] = useState<string | null>(
    null,
  );
  const [autoResumeMode, setAutoResumeMode] = useState<
    "resume" | "ask" | "off"
  >("resume");
  const [autoResumeSaving, setAutoResumeSaving] = useState(false);
  const [autoResumeError, setAutoResumeError] = useState<string | null>(null);
  const [timelineSeqInput, setTimelineSeqInput] = useState("");
  const [timeline, setTimeline] = useState<SessionTimelineResult | null>(null);
  const [timelineLoading, setTimelineLoading] = useState(false);
  const [timelineError, setTimelineError] = useState<string | null>(null);
  const timelineSeqRef = useRef(0);
  const [revertBusyTurn, setRevertBusyTurn] = useState<number | null>(null);
  const [revertError, setRevertError] = useState<string | null>(null);
  const [exportingTelemetry, setExportingTelemetry] = useState(false);
  const [telemetryError, setTelemetryError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const lineageRef = useRef<Lineage | null>(null);
  useEffect(() => {
    lineageRef.current = lineage;
  }, [lineage]);

  // 2026-12-28 Issue #1762：订阅会话 SSE，侧边对话活动状态/归档/标题变化时刷新 lineage
  useEffect(() => {
    const onSessionEvent = (data: unknown): void => {
      const id = (data as { id?: unknown } | null)?.id;
      if (typeof id !== "string" || id.length === 0) return;
      if (
        id === sessionId ||
        (lineageRef.current?.children ?? []).some((child) => child.id === id)
      ) {
        setReloadKey((value) => value + 1);
      }
    };
    sseService.on("session:meta_updated", onSessionEvent);
    sseService.on("session:renamed", onSessionEvent);
    sseService.on("session:deleted", onSessionEvent);
    return () => {
      sseService.off("session:meta_updated", onSessionEvent);
      sseService.off("session:renamed", onSessionEvent);
      sseService.off("session:deleted", onSessionEvent);
    };
  }, [sessionId]);
  const currentSession = useSessionStore
    .getState()
    .sessions.find((s) => s.id === sessionId);
  const isSideChat = currentSession?.sideChat === true;

  useEffect(() => {
    const currentSession = useSessionStore
      .getState()
      .sessions.find((s) => s.id === sessionId);
    setSectionInput(currentSession?.section ?? "");
    setSectionRevision(currentSession?.metadataRevision ?? 0);
    setSectionError(null);
    setAutoResumeMode(currentSession?.autoResumeMode ?? "resume");
    setAutoResumeError(null);
    setLoadError(null);
    let cancelled = false;
    void (async () => {
      const [
        readOutcome,
        lineageOutcome,
        statsOutcome,
        outlineOutcome,
        attachmentsOutcome,
        observationOutcome,
        projectionsOutcome,
      ] = await Promise.allSettled([
        sessionService.getReadState(sessionId),
        sessionService.getLineage(sessionId),
        sessionService.getSessionStats(sessionId),
        sessionService.getTurnOutline(sessionId, 5),
        sessionService.listSessionAttachments(sessionId),
        sessionService.getObservation(sessionId),
        sessionService.listSessionProjections(sessionId),
      ]);
      if (cancelled) return;
      if (readOutcome.status === "fulfilled") {
        setReadState(readOutcome.value);
      } else {
        handleClientError(
          readOutcome.reason,
          { module: "ui:session-organization", action: "loadReadState" },
          "warn",
        );
      }
      if (lineageOutcome.status === "fulfilled") {
        setLineage(lineageOutcome.value);
      } else {
        handleClientError(
          lineageOutcome.reason,
          { module: "ui:session-organization", action: "loadLineage" },
          "warn",
        );
      }
      if (statsOutcome.status === "fulfilled") {
        setStats(statsOutcome.value);
      } else {
        handleClientError(
          statsOutcome.reason,
          { module: "ui:session-organization", action: "loadStats" },
          "warn",
        );
      }
      if (outlineOutcome.status === "fulfilled") {
        setTurnOutline(outlineOutcome.value.turns);
      } else {
        handleClientError(
          outlineOutcome.reason,
          { module: "ui:session-organization", action: "loadTurnOutline" },
          "warn",
        );
      }
      if (attachmentsOutcome.status === "fulfilled") {
        setAttachments(attachmentsOutcome.value.items);
      } else {
        setAttachments([]);
        handleClientError(
          attachmentsOutcome.reason,
          { module: "ui:session-organization", action: "loadAttachments" },
          "warn",
        );
      }
      if (observationOutcome.status === "fulfilled") {
        setObservation(
          (observationOutcome.value ?? null) as SessionObservationPayload | null,
        );
      } else {
        setObservation(null);
        handleClientError(
          observationOutcome.reason,
          { module: "ui:session-organization", action: "loadObservation" },
          "warn",
        );
      }
      if (projectionsOutcome.status === "fulfilled") {
        setProjections(projectionsOutcome.value.projections ?? []);
      } else {
        setProjections([]);
        handleClientError(
          projectionsOutcome.reason,
          { module: "ui:session-organization", action: "loadProjections" },
          "warn",
        );
      }
      const failed = [
        readOutcome,
        lineageOutcome,
        statsOutcome,
        outlineOutcome,
      ].find((outcome) => outcome.status === "rejected");
      if (failed && failed.status === "rejected") {
        setLoadError(
          failed.reason instanceof Error
            ? failed.reason.message
            : String(failed.reason),
        );
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionId, reloadKey]);

  const handleRevertTurn = async (turnIndex: number) => {
    if (!window.confirm("回退到此轮之前将隐藏此轮及后续内容（旧事件保留，可审计）。继续？")) {
      return;
    }
    setRevertBusyTurn(turnIndex);
    setRevertError(null);
    try {
      await sessionService.revertSessionToTurn(sessionId, {
        beforeTurnIndex: turnIndex,
      });
      staleSessionCache(sessionId);
      if (useSessionStore.getState().currentSession?.id === sessionId) {
        await useSessionStore.getState().switchSession(sessionId);
      }
      await useSessionStore.getState().loadSessions();
    } catch (err) {
      setRevertError(
        err instanceof Error && err.message.trim()
          ? err.message
          : "轮次回退失败",
      );
      handleClientError(
        err,
        { module: "ui:session-organization", action: "revertTurn" },
        "warn",
      );
    } finally {
      setRevertBusyTurn(null);
    }
  };

  const openAttachmentForm = (item?: SessionAttachmentItem) => {
    setAttachmentFormError(null);
    setAttachmentError(null);
    if (item) {
      setAttachmentFormType(item.type);
      setAttachmentFormKey(item.identityKey);
      setAttachmentFormPayload(JSON.stringify(item.payload ?? {}, null, 2));
    } else {
      setAttachmentFormType("");
      setAttachmentFormKey("");
      setAttachmentFormPayload("{}");
    }
    setAttachmentFormOpen(true);
  };

  const handleAutoResumeChange = async (value: "resume" | "ask" | "off") => {
    const previous = autoResumeMode;
    setAutoResumeMode(value);
    setAutoResumeSaving(true);
    setAutoResumeError(null);
    try {
      const ok = await sessionService.updateSessionMeta(sessionId, {
        autoResumeMode: value,
      });
      if (!ok) throw new Error("保存自动续跑设置失败");
      await useSessionStore.getState().loadSessions();
    } catch (err) {
      setAutoResumeMode(previous);
      setAutoResumeError(
        err instanceof Error && err.message.trim()
          ? err.message
          : "保存自动续跑设置失败",
      );
      handleClientError(
        err,
        { module: "ui:session-organization", action: "updateAutoResumeMode" },
        "warn",
      );
    } finally {
      setAutoResumeSaving(false);
    }
  };

  const handleLoadTimeline = async () => {
    const raw = timelineSeqInput.trim();
    let untilSeq: number | undefined;
    if (raw) {
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 0) {
        setTimelineError("untilSeq 必须是非负整数");
        return;
      }
      untilSeq = parsed;
    }
    const seq = ++timelineSeqRef.current;
    setTimelineLoading(true);
    setTimelineError(null);
    try {
      const result = await sessionService.getSessionTimeline(
        sessionId,
        untilSeq,
      );
      if (seq !== timelineSeqRef.current) return;
      setTimeline(result);
    } catch (err) {
      if (seq !== timelineSeqRef.current) return;
      setTimelineError(
        err instanceof Error && err.message.trim()
          ? err.message
          : "加载历史时点失败",
      );
      handleClientError(
        err,
        { module: "ui:session-organization", action: "loadTimeline" },
        "warn",
      );
    } finally {
      if (seq === timelineSeqRef.current) setTimelineLoading(false);
    }
  };

  const handleLoadProjection = async (key: string) => {
    setProjectionLoadingKey(key);
    setDiagnosticsError(null);
    try {
      const detail = await sessionService.getSessionProjection(sessionId, key);
      setProjectionDetail({
        key: detail.key,
        stateVersion: detail.stateVersion,
        eventRevision: detail.eventRevision,
        value: detail.value,
      });
    } catch (err) {
      setDiagnosticsError(
        err instanceof Error && err.message.trim()
          ? err.message
          : "加载会话投影失败",
      );
      handleClientError(
        err,
        { module: "ui:session-organization", action: "loadProjection" },
        "warn",
      );
    } finally {
      setProjectionLoadingKey(null);
    }
  };

  const handleLoadMemory = async () => {
    const seq = ++memorySeqRef.current;
    const q = memoryQuery.trim();
    setMemoryLoading(true);
    setMemoryError(null);
    try {
      const result = await sessionService.getMemory(
        sessionId,
        q || undefined,
        q ? 5 : undefined,
      );
      if (seq !== memorySeqRef.current) return;
      if (!result) {
        setMemoryError("加载会话记忆失败");
        setMemoryItems([]);
        return;
      }
      setMemoryItems((result.items ?? []) as SessionMemoryItem[]);
    } catch (err) {
      if (seq !== memorySeqRef.current) return;
      setMemoryError(
        err instanceof Error && err.message.trim()
          ? err.message
          : "加载会话记忆失败",
      );
      handleClientError(
        err,
        { module: "ui:session-organization", action: "loadMemory" },
        "warn",
      );
    } finally {
      if (seq === memorySeqRef.current) setMemoryLoading(false);
    }
  };

  const handleSaveAttachment = async () => {
    const type = attachmentFormType.trim();
    const identityKey = attachmentFormKey.trim();
    if (!type || !identityKey) {
      setAttachmentFormError("请填写附件类型与 identityKey");
      return;
    }
    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(attachmentFormPayload || "{}");
      if (
        parsed === null ||
        typeof parsed !== "object" ||
        Array.isArray(parsed)
      ) {
        setAttachmentFormError("payload 必须是 JSON 对象");
        return;
      }
      payload = parsed as Record<string, unknown>;
    } catch {
      // @ignore-catch — JSON 解析失败已转为可见表单错误提示
      setAttachmentFormError("payload 不是合法 JSON");
      return;
    }
    setAttachmentSaving(true);
    setAttachmentFormError(null);
    setAttachmentError(null);
    try {
      const result = await sessionService.upsertSessionAttachment(sessionId, {
        type,
        identityKey,
        payload,
      });
      setAttachments((prev) => {
        const list = prev ?? [];
        const index = list.findIndex(
          (att) => att.type === type && att.identityKey === identityKey,
        );
        if (index >= 0) {
          const next = [...list];
          next[index] = result.attachment;
          return next;
        }
        return [...list, result.attachment];
      });
      setAttachmentFormOpen(false);
      setAttachmentFormError(null);
    } catch (err) {
      setAttachmentFormError("保存附件失败");
      handleClientError(
        err,
        { module: "ui:session-organization", action: "upsertAttachment" },
        "warn",
      );
    } finally {
      setAttachmentSaving(false);
    }
  };

  const handleFindAttachmentOwners = async (item: SessionAttachmentItem) => {
    const key = `${item.type}:${item.identityKey}`;
    setAttachmentBusyKey(key);
    setAttachmentError(null);
    try {
      const result = await sessionService.findSessionAttachmentOwners(
        item.type,
        item.identityKey,
      );
      setAttachmentOwners((prev) => ({
        ...prev,
        [key]: result.sessionIds ?? [],
      }));
    } catch (err) {
      setAttachmentError("查询附件所属会话失败");
      handleClientError(
        err,
        { module: "ui:session-organization", action: "findAttachmentOwners" },
        "warn",
      );
    } finally {
      setAttachmentBusyKey(null);
    }
  };

  const handleRemoveAttachment = async (item: SessionAttachmentItem) => {
    const key = `${item.type}:${item.identityKey}`;
    setAttachmentError(null);
    setAttachmentBusyKey(key);
    try {
      await sessionService.removeSessionAttachment(
        sessionId,
        item.type,
        item.identityKey,
      );
      setAttachments((prev) =>
        prev
          ? prev.filter(
              (att) =>
                !(
                  att.type === item.type &&
                  att.identityKey === item.identityKey
                ),
            )
          : prev,
      );
    } catch (err) {
      setAttachmentError(
        err instanceof Error && err.message.trim()
          ? err.message
          : "移除附件失败",
      );
      handleClientError(
        err,
        { module: "ui:session-organization", action: "removeAttachment" },
        "warn",
      );
    } finally {
      setAttachmentBusyKey(null);
    }
  };

  const handleSaveSection = async () => {
    setSectionSaving(true);
    setSectionError(null);
    try {
      const next = sectionInput.trim() || null;
      await sessionService.updateSection(sessionId, next, sectionRevision);
      setSectionInput(next ?? "");
      await useSessionStore.getState().loadSessions();
      const refreshed = useSessionStore
        .getState()
        .sessions.find((s) => s.id === sessionId);
      if (refreshed?.metadataRevision !== undefined) {
        setSectionRevision(refreshed.metadataRevision);
      } else {
        setSectionRevision((prev) => prev + 1);
      }
    } catch (err) {
      if (isSessionMetadataConflictError(err)) {
        await useSessionStore.getState().loadSessions();
        const refreshed = useSessionStore
          .getState()
          .sessions.find((s) => s.id === sessionId);
        if (refreshed?.metadataRevision !== undefined) {
          setSectionRevision(refreshed.metadataRevision);
        }
        if (refreshed?.section !== undefined) {
          setSectionInput(refreshed.section);
        }
        setSectionError("会话元数据已被其他窗口修改，已刷新，请重试");
      } else {
        setSectionError(
          err instanceof Error && err.message.trim()
            ? err.message
            : "保存分区失败",
        );
        handleClientError(
          err,
          { module: "ui:session-organization", action: "updateSection" },
          "warn",
        );
      }
    } finally {
      setSectionSaving(false);
    }
  };

  const handleMarkRead = async () => {
    setBusy(true);
    setReadStateError(null);
    try {
      const next = await sessionService.markRead(sessionId);
      setReadState(next);
    } catch (err) {
      setReadStateError(
        err instanceof Error && err.message.trim()
          ? err.message
          : "标记已读失败",
      );
      handleClientError(
        err,
        { module: "ui:session-organization", action: "markRead" },
        "warn",
      );
    } finally {
      setBusy(false);
    }
  };

  const handleCreateSideChat = async () => {
    setSideChatCreating(true);
    setSideChatError(null);
    try {
      const result = await sessionService.createSideChatSession(
        sessionId,
        undefined,
        t("chat.sidechatDefaultTitle"),
      );
      await useSessionStore.getState().loadSessions();
      await useSessionStore.getState().switchSession(result.sessionId);
    } catch (err) {
      setSideChatError(
        err instanceof Error && err.message.trim()
          ? err.message
          : "创建侧会话失败",
      );
      handleClientError(
        err,
        { module: "ui:session-organization", action: "createSideChat" },
        "warn",
      );
    } finally {
      setSideChatCreating(false);
    }
  };

  // 2026-12-28 Issue #1703（对标 DSH sidechat 行操作）：复制侧会话 ID / 归档已用侧会话
  const handleCopySideChatId = (id: string) => {
    const writing = navigator.clipboard?.writeText?.(id);
    void writing?.catch((err: unknown) => {
      logger.warn("复制侧会话 ID 失败", { sessionId: id, error: String(err) });
    });
  };

  const handleArchiveSideChat = async (id: string) => {
    setSideChatArchivingId(id);
    setSideChatActionError(null);
    try {
      await sessionService.archive(id);
      await useSessionStore.getState().loadSessions();
      setReloadKey((value) => value + 1);
    } catch (err) {
      setSideChatActionError(
        err instanceof Error && err.message.trim()
          ? err.message
          : t("chat.archiveFailed"),
      );
      handleClientError(
        err,
        { module: "ui:session-organization", action: "archiveSideChat" },
        "warn",
      );
    } finally {
      setSideChatArchivingId(null);
    }
  };

  // 2026-12-28 Issue #1708（对标 DSH sidechat 行操作）：活动行内重命名
  const handleStartRenameSideChat = (id: string, title: string) => {
    setSideChatActionError(null);
    setSideChatRenamingId(id);
    setSideChatRenameDraft(title);
  };

  const handleCancelRenameSideChat = () => {
    setSideChatRenamingId(null);
    setSideChatRenameDraft("");
  };

  const handleSaveRenameSideChat = async () => {
    const id = sideChatRenamingId;
    if (!id) return;
    const title = sideChatRenameDraft.trim();
    if (!title) {
      setSideChatActionError(t("chat.sidechatRenameEmpty"));
      return;
    }
    setSideChatRenameSaving(true);
    setSideChatActionError(null);
    try {
      await sessionService.rename(id, title);
      await useSessionStore.getState().loadSessions();
      setReloadKey((value) => value + 1);
      setSideChatRenamingId(null);
      setSideChatRenameDraft("");
    } catch (err) {
      setSideChatActionError(
        err instanceof Error && err.message.trim()
          ? err.message
          : t("chat.sidechatRenameFailed"),
      );
      handleClientError(
        err,
        { module: "ui:session-organization", action: "renameSideChat" },
        "warn",
      );
    } finally {
      setSideChatRenameSaving(false);
    }
  };

  /** 2026-12-27 Issue #720：显式重新生成标题（DSH sessionTitle.refresh 对标） */
  const handleRegenerateTitle = async () => {
    if (titleRegenerating) return;
    setTitleRegenerating(true);
    setTitleFeedback(null);
    try {
      const material = await resolveTitleRefreshMaterial({
        sessionId,
        activeSessionId: useSessionStore.getState().currentSession?.id,
        activeHasOlder: useChatStore.getState().hasOlder === true,
        activeMessages: useChatStore.getState().messages,
        fetchMessages: sessionService.getMessages,
      });
      if (!material.userMessage) {
        setTitleFeedback(t("chat.titleRefreshNoMaterial"));
        return;
      }
      const title = await sessionService.generateTitle(
        sessionId,
        material.userMessage,
        material.assistantResponse,
      );
      if (!title) {
        setTitleFeedback(t("chat.titleRefreshFailed"));
        return;
      }
      await useSessionStore.getState().loadSessions();
      setTitleFeedback(t("chat.titleRefreshSuccess"));
    } catch (err) {
      setTitleFeedback(t("chat.titleRefreshFailed"));
      handleClientError(
        err,
        { module: "ui:session-organization", action: "regenerateTitle" },
        "warn",
      );
    } finally {
      setTitleRegenerating(false);
    }
  };

  const handleExportTelemetry = async () => {
    setExportingTelemetry(true);
    setTelemetryError(null);
    try {
      const telemetry = await sessionService.getSessionTelemetry(sessionId);
      const name = sanitizeFilename(
        `${currentSession?.title || sessionId}-telemetry.json`,
      );
      triggerBlobDownload(
        new Blob([JSON.stringify(telemetry, null, 2)], {
          type: "application/json",
        }),
        name,
      );
    } catch (err) {
      setTelemetryError(
        err instanceof Error && err.message.trim()
          ? err.message
          : "导出遥测失败",
      );
      handleClientError(
        err,
        { module: "ui:session-organization", action: "exportTelemetry" },
        "warn",
      );
    } finally {
      setExportingTelemetry(false);
    }
  };

  const handleSearchEvents = async () => {
    const q = query.trim();
    if (!q) return;
    setSearching(true);
    setSearchError(null);
    try {
      if (searchMode === "occurrences") {
        const result = await sessionService.searchSessionOccurrences(
          sessionId,
          { q, limit: 20 },
        );
        setOccurrences(result.occurrences);
        setOccurrenceTotal(result.total);
      } else {
        const result = await sessionService.searchEvents(sessionId, {
          q,
          limit: 10,
        });
        setHits(result.hits);
      }
    } catch (err) {
      setSearchError(
        err instanceof Error && err.message.trim()
          ? err.message
          : "搜索事件失败",
      );
      logger.warn("搜索会话事件失败", { sessionId, error: String(err) });
      handleClientError(
        err,
        {
          module: "ui:session-organization",
          action:
            searchMode === "occurrences" ? "searchOccurrences" : "searchEvents",
        },
        "warn",
      );
    } finally {
      setSearching(false);
    }
  };

  const handleJumpToMessage = async (hit: EventHit) => {
    setSearchError(null);
    try {
      if (useSessionStore.getState().currentSession?.id !== sessionId) {
        await useSessionStore.getState().switchSession(sessionId);
      }
      let targetId = hit.messageId;
      if (!targetId) {
        // 旧事件无 messageId：按消息 lastEventSeq 找最近锚点（回退定位）
        const messages = useChatStore.getState().messages as Array<{
          id: string;
          lastEventSeq?: number;
        }>;
        let best: { id: string; delta: number } | null = null;
        for (const m of messages) {
          if (typeof m.lastEventSeq !== "number") continue;
          const delta = Math.abs(m.lastEventSeq - hit.seq);
          if (!best || delta < best.delta) best = { id: m.id, delta };
        }
        targetId = best?.id;
      }
      if (!targetId) {
        setSearchError("未找到对应消息，可能尚未加载到当前页面");
        return;
      }
      const loadedMessages = useChatStore.getState().messages as Array<{
        id?: unknown;
      }>;
      if (!loadedMessages.some((m) => m.id === targetId)) {
        setSearchError(
          "目标消息不在当前加载范围，请先向上加载更多历史消息",
        );
        return;
      }
      useChatInspectorStore.getState().setHighlightedRoundId(targetId);
    } catch (err) {
      setSearchError(
        err instanceof Error && err.message.trim()
          ? err.message
          : "跳转消息失败",
      );
      handleClientError(
        err,
        { module: "ui:session-organization", action: "jumpToMessage" },
        "warn",
      );
    }
  };

  const lineageChildren = lineage?.children ?? [];
  const regularChildren = lineageChildren.filter(
    (item) => item.sideChat !== true,
  );
  const sideChatActivities = lineageChildren
    .filter(
      (item) =>
        item.sideChat === true && !item.archivedAt && item.used === true,
    )
    .sort((a, b) => {
      const aDone = sideChatActivityStatus(a.status) === "done" ? 1 : 0;
      const bDone = sideChatActivityStatus(b.status) === "done" ? 1 : 0;
      if (aDone !== bDone) return aDone - bDone;
      return sideChatUpdatedAt(b.updatedAt) - sideChatUpdatedAt(a.updatedAt);
    });

  return (
    <div className="mt-3 space-y-3 border-t border-gray-100 dark:border-gray-700 pt-3 text-xs">
      {loadError && (
        <div className="flex items-center justify-between gap-2 rounded border border-red-200 bg-red-50 px-2 py-1 text-[10px] text-red-600 dark:border-red-800 dark:bg-red-900/20 dark:text-red-400">
          <span className="min-w-0 break-all">{loadError}</span>
          <button
            type="button"
            onClick={() => setReloadKey((value) => value + 1)}
            className="shrink-0 underline"
          >
            重试
          </button>
        </div>
      )}
      <div>
        <div className="flex items-center justify-between mb-1">
          <span className="font-medium text-gray-700 dark:text-gray-300">
            读状态{isSideChat ? " · 侧会话（只读）" : ""}
          </span>
          {readState && (
            <button
              type="button"
              disabled={busy || !readState.hasUnread}
              onClick={() => void handleMarkRead()}
              className="px-2 py-0.5 rounded bg-blue-50 text-blue-600 disabled:opacity-40 dark:bg-blue-900/30 dark:text-blue-300"
            >
              {readState.hasUnread ? "标记已读" : "已读"}
            </button>
          )}
        </div>
        {readState ? (
          <div className="text-gray-500 dark:text-gray-400">
            已读至 {readState.lastReadSeq} / {readState.lastSeq}
            {readState.hasUnread ? "（有未读）" : "（无未读）"}
          </div>
        ) : (
          <div className="text-gray-400">
            {loadError ? "加载失败" : "加载中…"}
          </div>
        )}
        {readStateError && (
          <div className="mt-1 text-[10px] text-red-500">
            {readStateError}
          </div>
        )}
      </div>

      <div>
        <div className="font-medium text-gray-700 dark:text-gray-300 mb-1">
          分区
        </div>
        <div className="flex gap-1">
          <input
            value={sectionInput}
            maxLength={40}
            onChange={(e) => {
              setSectionInput(e.target.value);
              setSectionError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleSaveSection();
            }}
            placeholder="分区名称（留空清除）"
            className="flex-1 min-w-0 px-2 py-1 rounded border border-gray-200 dark:border-gray-600 bg-transparent text-gray-700 dark:text-gray-200"
          />
          <button
            type="button"
            disabled={sectionSaving}
            onClick={() => void handleSaveSection()}
            className="px-2 py-1 rounded bg-gray-100 dark:bg-gray-700 disabled:opacity-40"
          >
            {sectionSaving ? "保存中" : "保存"}
          </button>
        </div>
        {sectionError && (
          <div className="mt-1 text-[10px] text-amber-600 dark:text-amber-400">
            {sectionError}
          </div>
        )}
      </div>

      <div>
        <div className="font-medium text-gray-700 dark:text-gray-300 mb-1">
          遥测统计
        </div>
        <div className="mb-1 flex items-center gap-1">
          <button
            type="button"
            disabled={exportingTelemetry}
            onClick={() => void handleExportTelemetry()}
            className="px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-700 text-[10px] disabled:opacity-40"
            data-testid="export-telemetry-button"
          >
            {exportingTelemetry ? "导出中…" : "导出遥测"}
          </button>
          <span className="text-[10px] text-gray-400">默认脱敏 · 不含正文</span>
        </div>
        {telemetryError && (
          <div className="mb-1 text-[10px] text-red-500">
            {telemetryError}
          </div>
        )}
        {stats ? (
          <div className="space-y-0.5 text-gray-500 dark:text-gray-400">
            <div>
              轮次 {stats.turns} · 步骤 {stats.steps} · 工具 {stats.toolCalls} ·
              请求 {stats.llmRequests}
            </div>
            <div>
              Tokens {stats.totalTokens}（入 {stats.promptTokens} / 出{" "}
              {stats.completionTokens}）· 缓存读 {stats.cacheReadTokens} / 写{" "}
              {stats.cacheCreationTokens}
            </div>
            <div>
              LLM {stats.llmWallMs}ms · 工具 {stats.toolWallMs}ms
              {typeof stats.firstTokenMs === "number"
                ? ` · 首 token ${stats.firstTokenMs}ms`
                : ""}
            </div>
            <div>
              错误：LLM {stats.llmErrorCount} / 中止 {stats.llmAbortedCount} /
              工具 {stats.toolErrorCount}
            </div>
            {stats.modelBreakdown &&
              Object.keys(stats.modelBreakdown).length > 0 && (
                <div className="text-[10px] text-gray-400 truncate">
                  模型：
                  {Object.entries(stats.modelBreakdown)
                    .slice(0, 3)
                    .map(
                      ([model, entry]) =>
                        `${model} ${entry.llmRequests}次/${entry.totalTokens}t`,
                    )
                    .join(" · ")}
                </div>
              )}
            <div className="text-[10px] text-gray-400">
              事件 {stats.eventCount} · 压缩 {stats.compactionCount} · lastSeq{" "}
              {stats.lastSeq}
            </div>
          </div>
        ) : (
          <div className="text-gray-400">
            {loadError ? "加载失败" : "加载中…"}
          </div>
        )}
      </div>

      <div>
        <div className="font-medium text-gray-700 dark:text-gray-300 mb-1">
          {t("chat.titleRefreshSection")}
        </div>
        <button
          type="button"
          data-testid="regenerate-title-button"
          disabled={titleRegenerating}
          onClick={() => void handleRegenerateTitle()}
          className="px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-700 text-[10px] disabled:opacity-40"
        >
          {titleRegenerating
            ? t("chat.titleRefreshBusy")
            : t("chat.titleRefreshButton")}
        </button>
        {titleFeedback && (
          <span className="ml-1 text-[10px] text-gray-500 dark:text-gray-400">
            {titleFeedback}
          </span>
        )}
      </div>

      <div>
        <div className="font-medium text-gray-700 dark:text-gray-300 mb-1">
          血缘
        </div>
        {lineage ? (
          <div className="space-y-1 text-gray-500 dark:text-gray-400">
            {lineage.parentSessionId && (
              <button
                type="button"
                onClick={() =>
                  void useSessionStore
                    .getState()
                    .switchSession(lineage.parentSessionId as string)
                }
                className="block w-full text-left truncate hover:text-blue-600 dark:hover:text-blue-300"
              >
                父会话：{lineage.parentSessionId}
                {lineage.seedLength !== undefined
                  ? `（继承 ${lineage.seedLength} 事件）`
                  : ""}
              </button>
            )}
            <div>
              祖先 {lineage.ancestors.length} 个 / 子会话{" "}
              {regularChildren.length} 个
            </div>
            {lineage.ancestors.map((item) => (
              <button
                key={`a-${item.id}`}
                type="button"
                onClick={() =>
                  void useSessionStore.getState().switchSession(item.id)
                }
                className="block w-full text-left truncate hover:text-blue-600 dark:hover:text-blue-300"
              >
                ↑ {item.title || item.id}
              </button>
            ))}
            {regularChildren.map((item) => (
              <button
                key={`c-${item.id}`}
                type="button"
                onClick={() =>
                  void useSessionStore.getState().switchSession(item.id)
                }
                className="block w-full text-left truncate hover:text-blue-600 dark:hover:text-blue-300"
              >
                ↓ {item.title || item.id}
              </button>
            ))}
            <div className="pt-1">
              <button
                type="button"
                disabled={sideChatCreating}
                onClick={() => void handleCreateSideChat()}
                className="px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-700 text-[10px] disabled:opacity-40"
                data-testid="create-sidechat-button"
              >
                {sideChatCreating ? "创建中…" : "新建侧会话"}
              </button>
              {sideChatError && (
                <span className="ml-1 text-[10px] text-red-500">
                  {sideChatError}
                </span>
              )}
            </div>
          </div>
        ) : (
          <div className="text-gray-400">
            {loadError ? "加载失败" : "加载中…"}
          </div>
        )}
      </div>

      {sideChatActivities.length > 0 && (
        <div data-testid="sidechat-activity-section">
          <div className="font-medium text-gray-700 dark:text-gray-300 mb-1">
            {t("chat.sidechatActivityTitle")}
          </div>
          <div className="space-y-1">
            {sideChatActivities.map((item) => {
              const status = sideChatActivityStatus(item.status);
              const statusLabel =
                status === "running"
                  ? t("chat.sidechatStatusRunning")
                  : status === "attention"
                    ? t("chat.sidechatStatusAttention")
                    : t("chat.sidechatStatusDone");
              const archiveDisabled =
                sideChatArchivingId === item.id ||
                status === "running" ||
                status === "attention";
              return (
                <div key={item.id} className="flex items-center gap-1">
                  {sideChatRenamingId === item.id ? (
                    <div className="flex min-w-0 flex-1 items-center gap-1">
                      <span
                        data-testid={`sidechat-activity-status-${item.id}`}
                        className={`shrink-0 rounded px-1 text-[10px] ${
                          status === "running"
                            ? "bg-blue-100 text-blue-600 dark:bg-blue-900/40 dark:text-blue-300"
                            : status === "attention"
                              ? "bg-amber-100 text-amber-600 dark:bg-amber-900/40 dark:text-amber-300"
                              : "bg-gray-100 text-gray-500 dark:bg-gray-700 dark:text-gray-400"
                        }`}
                      >
                        {statusLabel}
                      </span>
                      <input
                        data-testid={`sidechat-activity-rename-input-${item.id}`}
                        value={sideChatRenameDraft}
                        onChange={(event) =>
                          setSideChatRenameDraft(event.target.value)
                        }
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            void handleSaveRenameSideChat();
                          } else if (event.key === "Escape") {
                            handleCancelRenameSideChat();
                          }
                        }}
                        aria-label={t("chat.sidechatRename")}
                        className="min-w-0 flex-1 rounded border border-gray-200 bg-transparent px-1 py-0.5 text-[11px] text-gray-700 dark:border-gray-600 dark:text-gray-200"
                      />
                      <button
                        type="button"
                        data-testid={`sidechat-activity-rename-save-${item.id}`}
                        disabled={sideChatRenameSaving}
                        onClick={() => void handleSaveRenameSideChat()}
                        className="shrink-0 rounded px-1 py-0.5 text-[10px] text-blue-500 hover:bg-blue-50 disabled:opacity-40 dark:hover:bg-blue-900/30"
                      >
                        {t("common.save")}
                      </button>
                      <button
                        type="button"
                        data-testid={`sidechat-activity-rename-cancel-${item.id}`}
                        disabled={sideChatRenameSaving}
                        onClick={handleCancelRenameSideChat}
                        className="shrink-0 rounded px-1 py-0.5 text-[10px] text-gray-400 hover:bg-gray-200 disabled:opacity-40 dark:hover:bg-gray-700"
                      >
                        {t("common.cancel")}
                      </button>
                    </div>
                  ) : (
                    <>
                      <button
                        type="button"
                        data-testid={`sidechat-activity-item-${item.id}`}
                        onClick={() =>
                          void useSessionStore
                            .getState()
                            .switchSession(item.id)
                        }
                        className="flex min-w-0 flex-1 items-center gap-1 text-left text-gray-500 dark:text-gray-400 hover:text-blue-600 dark:hover:text-blue-300"
                        title={item.title || item.id}
                      >
                        <span
                          data-testid={`sidechat-activity-status-${item.id}`}
                          className={`shrink-0 rounded px-1 text-[10px] ${
                            status === "running"
                              ? "bg-blue-100 text-blue-600 dark:bg-blue-900/40 dark:text-blue-300"
                              : status === "attention"
                                ? "bg-amber-100 text-amber-600 dark:bg-amber-900/40 dark:text-amber-300"
                                : "bg-gray-100 text-gray-500 dark:bg-gray-700 dark:text-gray-400"
                          }`}
                        >
                          {statusLabel}
                        </span>
                        <span className="truncate">
                          {item.title || item.id}
                        </span>
                      </button>
                      <button
                        type="button"
                        data-testid={`sidechat-activity-rename-${item.id}`}
                        onClick={() =>
                          handleStartRenameSideChat(
                            item.id,
                            item.title || item.id,
                          )
                        }
                        className="shrink-0 rounded px-1 py-0.5 text-[10px] text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-700"
                        title={t("chat.sidechatRename")}
                      >
                        {t("chat.sidechatRename")}
                      </button>
                      <button
                        type="button"
                        data-testid={`sidechat-activity-copy-${item.id}`}
                        onClick={() => handleCopySideChatId(item.id)}
                        className="shrink-0 rounded px-1 py-0.5 text-[10px] text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-700"
                        title={t("chat.sidechatCopyId")}
                      >
                        {t("chat.sidechatCopyId")}
                      </button>
                      <button
                        type="button"
                        data-testid={`sidechat-activity-archive-${item.id}`}
                        disabled={archiveDisabled}
                        onClick={() => void handleArchiveSideChat(item.id)}
                        className="shrink-0 rounded px-1 py-0.5 text-[10px] text-gray-400 hover:bg-gray-200 disabled:opacity-40 dark:hover:bg-gray-700"
                        title={t("chat.sidechatArchive")}
                      >
                        {sideChatArchivingId === item.id
                          ? "…"
                          : t("chat.sidechatArchive")}
                      </button>
                    </>
                  )}
                </div>
              );
            })}
          </div>
          {sideChatActionError && (
            <div className="mt-1 text-[10px] text-red-500">
              {sideChatActionError}
            </div>
          )}
        </div>
      )}

      <div>
        <div className="font-medium text-gray-700 dark:text-gray-300 mb-1">
          自动续跑
        </div>
        <select
          value={autoResumeMode}
          disabled={autoResumeSaving}
          onChange={(e) =>
            void handleAutoResumeChange(
              e.target.value as "resume" | "ask" | "off",
            )
          }
          className="w-full px-2 py-1 rounded border border-gray-200 dark:border-gray-600 bg-transparent text-gray-700 dark:text-gray-200 disabled:opacity-40"
          data-testid="auto-resume-select"
        >
          <option value="resume">自动恢复（默认）</option>
          <option value="ask">询问后恢复</option>
          <option value="off">关闭自动恢复</option>
        </select>
        {autoResumeError && (
          <div className="mt-1 text-[10px] text-red-500">{autoResumeError}</div>
        )}
      </div>

      <div>
        <div className="font-medium text-gray-700 dark:text-gray-300 mb-1">
          历史时点
        </div>
        <div className="flex gap-1">
          <input
            value={timelineSeqInput}
            onChange={(e) => setTimelineSeqInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleLoadTimeline();
            }}
            placeholder="untilSeq（留空=当前尾部）"
            className="flex-1 min-w-0 px-2 py-1 rounded border border-gray-200 dark:border-gray-600 bg-transparent text-gray-700 dark:text-gray-200"
            data-testid="timeline-seq-input"
          />
          <button
            type="button"
            disabled={timelineLoading}
            onClick={() => void handleLoadTimeline()}
            className="px-2 py-1 rounded bg-gray-100 dark:bg-gray-700 disabled:opacity-40"
            data-testid="timeline-load-button"
          >
            {timelineLoading ? "加载中" : "加载时点"}
          </button>
        </div>
        {timelineError && (
          <div className="mt-1 text-[10px] text-red-500">{timelineError}</div>
        )}
        {timeline && (
          <div className="mt-1 space-y-1">
            <div
              className="text-[10px] text-gray-400"
              data-testid="timeline-summary"
            >
              untilSeq {timeline.untilSeq ?? "—"} / tailSeq {timeline.tailSeq} ·
              events {timeline.eventCount} · 历史切片{" "}
              {timeline.isHistoricalSlice ? "是" : "否"}
            </div>
            <div className="max-h-40 overflow-auto space-y-1">
              {timeline.messages.slice(0, 10).map((msg, index) => (
                <div
                  key={msg.id || `${index}-${msg.role ?? "msg"}`}
                  className="p-1.5 rounded bg-gray-50 dark:bg-gray-700/40 text-[10px] text-gray-600 dark:text-gray-300"
                >
                  <span className="text-gray-400">{msg.role ?? "message"}：</span>
                  {summarizeTimelineMessage(msg)}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      <div>
        <div className="font-medium text-gray-700 dark:text-gray-300 mb-1">
          观测与投影
        </div>
        {observation ? (
          <div className="space-y-0.5 text-[10px] text-gray-500 dark:text-gray-400">
            <div>
              generation {observation.observation?.generation ?? "—"} · lastSeq{" "}
              {observation.observation?.lastSeq ?? "—"} · events{" "}
              {observation.observation?.eventCount ?? "—"}
            </div>
            <div className="truncate">
              revision {observation.observation?.eventRevision ?? "—"} · 在途回合快照{" "}
              {observation.liveTurnSnapshot ? "有" : "无"}
            </div>
          </div>
        ) : (
          <div className="text-gray-400">加载中…</div>
        )}
        {diagnosticsError && (
          <div className="mt-1 text-[10px] text-red-500">{diagnosticsError}</div>
        )}
        {projections === null ? null : projections.length === 0 ? (
          <div className="mt-1 text-[10px] text-gray-400">暂无已注册投影</div>
        ) : (
          <div className="mt-1 flex flex-wrap gap-1">
            {projections.map((projection) => (
              <button
                key={projection.key}
                type="button"
                disabled={projectionLoadingKey !== null}
                onClick={() => void handleLoadProjection(projection.key)}
                className="px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-700 text-[10px] disabled:opacity-40"
                data-testid={`projection-${projection.key}`}
              >
                {projectionLoadingKey === projection.key
                  ? `${projection.key}…`
                  : projection.key}
              </button>
            ))}
          </div>
        )}
        {projectionDetail && (
          <div className="mt-1 p-1.5 rounded bg-gray-50 dark:bg-gray-700/40">
            <div className="text-[10px] text-gray-400">
              {projectionDetail.key} · eventRevision{" "}
              {projectionDetail.eventRevision ?? "—"}
            </div>
            <pre
              className="mt-1 max-h-40 overflow-auto text-[10px] text-gray-600 dark:text-gray-300 whitespace-pre-wrap break-all"
              data-testid="projection-detail"
            >
              {JSON.stringify(projectionDetail.value, null, 2)}
            </pre>
          </div>
        )}
      </div>

      <div>
        <div className="font-medium text-gray-700 dark:text-gray-300 mb-1">
          会话记忆
        </div>
        <div className="flex gap-1">
          <input
            value={memoryQuery}
            onChange={(e) => setMemoryQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleLoadMemory();
            }}
            placeholder="搜索会话记忆（留空加载全部）"
            className="flex-1 min-w-0 px-2 py-1 rounded border border-gray-200 dark:border-gray-600 bg-transparent text-gray-700 dark:text-gray-200"
            data-testid="memory-query-input"
          />
          <button
            type="button"
            disabled={memoryLoading}
            onClick={() => void handleLoadMemory()}
            className="px-2 py-1 rounded bg-gray-100 dark:bg-gray-700 disabled:opacity-40"
            data-testid="memory-load-button"
          >
            {memoryLoading
              ? "加载中"
              : memoryQuery.trim()
                ? "搜索记忆"
                : "加载记忆"}
          </button>
        </div>
        {memoryError && (
          <div className="mt-1 text-[10px] text-red-500">{memoryError}</div>
        )}
        {memoryItems === null ? (
          <div className="mt-1 text-gray-400">
            点击“加载记忆”查看当前会话记忆
          </div>
        ) : memoryItems.length === 0 ? (
          <div className="mt-1 text-gray-400">暂无匹配的记忆条目</div>
        ) : (
          <div className="mt-1 space-y-1 max-h-40 overflow-auto">
            {memoryItems.slice(0, 20).map((item, index) => {
              const label = item.type || item.category || "memory";
              const ts =
                typeof item.timestamp === "number"
                  ? item.timestamp
                  : typeof item.createdAt === "number"
                    ? item.createdAt
                    : undefined;
              return (
                <div
                  key={item.id || `${index}-${label}`}
                  className="p-1.5 rounded bg-gray-50 dark:bg-gray-700/40 text-[10px] text-gray-600 dark:text-gray-300"
                >
                  <div className="text-gray-400">
                    {label}
                    {ts !== undefined
                      ? ` · ${new Date(ts).toLocaleString()}`
                      : ""}
                  </div>
                  <div className="break-words">
                    {summarizeMemoryItem(item)}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div>
        <div className="flex items-center justify-between mb-1">
          <span className="font-medium text-gray-700 dark:text-gray-300">
            线程附件
          </span>
          <button
            type="button"
            disabled={isSideChat}
            onClick={() => openAttachmentForm()}
            className="px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-700 text-[10px] disabled:opacity-40"
            data-testid="add-attachment-button"
          >
            {attachmentFormOpen ? "取消编辑" : "添加/更新"}
          </button>
        </div>
        {attachmentFormOpen && !isSideChat && (
          <div className="mb-2 p-2 rounded border border-gray-100 dark:border-gray-700 space-y-1">
            <input
              value={attachmentFormType}
              onChange={(e) => setAttachmentFormType(e.target.value)}
              placeholder="类型（如 component）"
              className="w-full px-2 py-1 rounded border border-gray-200 dark:border-gray-600 bg-transparent text-gray-700 dark:text-gray-200"
              data-testid="attachment-form-type"
            />
            <input
              value={attachmentFormKey}
              onChange={(e) => setAttachmentFormKey(e.target.value)}
              placeholder="identityKey"
              className="w-full px-2 py-1 rounded border border-gray-200 dark:border-gray-600 bg-transparent text-gray-700 dark:text-gray-200"
              data-testid="attachment-form-key"
            />
            <textarea
              value={attachmentFormPayload}
              onChange={(e) => setAttachmentFormPayload(e.target.value)}
              rows={3}
              placeholder="payload JSON 对象"
              className="w-full px-2 py-1 rounded border border-gray-200 dark:border-gray-600 bg-transparent text-gray-700 dark:text-gray-200 font-mono"
              data-testid="attachment-form-payload"
            />
            {attachmentFormError && (
              <div className="text-[10px] text-red-500">
                {attachmentFormError}
              </div>
            )}
            <div className="flex gap-1">
              <button
                type="button"
                disabled={attachmentSaving}
                onClick={() => void handleSaveAttachment()}
                className="px-2 py-0.5 rounded bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-300 disabled:opacity-40"
                data-testid="attachment-form-save"
              >
                {attachmentSaving ? "保存中…" : "保存附件"}
              </button>
              <button
                type="button"
                disabled={attachmentSaving}
                onClick={() => {
                  setAttachmentFormOpen(false);
                  setAttachmentFormError(null);
                }}
                className="px-2 py-0.5 rounded bg-gray-100 dark:bg-gray-700"
              >
                取消
              </button>
            </div>
          </div>
        )}
        {attachmentError && (
          <div className="mb-1 text-[10px] text-red-500">{attachmentError}</div>
        )}
        {attachments === null ? (
          <div className="text-gray-400">加载中…</div>
        ) : attachments.length === 0 ? (
          <div className="text-gray-400">暂无附件</div>
        ) : (
          <div className="space-y-1">
            {attachments.map((item) => {
              const key = `${item.type}:${item.identityKey}`;
              const summary = summarizeAttachmentPayload(item.payload);
              const owners = attachmentOwners[key];
              return (
                <div
                  key={key}
                  className="text-gray-500 dark:text-gray-400"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="truncate">
                        <span className="font-mono text-[10px] text-gray-400">
                          {item.type}
                        </span>{" "}
                        {item.identityKey}
                      </div>
                      {summary && (
                        <div className="truncate text-[10px] text-gray-400">
                          {summary}
                        </div>
                      )}
                      {owners && (
                        <div
                          className="truncate text-[10px] text-gray-400"
                          data-testid={`attachment-owners-${item.type}-${item.identityKey}`}
                        >
                          所属会话：
                          {owners.length > 0 ? owners.join(", ") : "无"}
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-1 flex-shrink-0">
                      <button
                        type="button"
                        disabled={isSideChat || attachmentBusyKey === key}
                        onClick={() => openAttachmentForm(item)}
                        className="px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-700 disabled:opacity-40"
                        data-testid={`edit-attachment-${item.type}-${item.identityKey}`}
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        disabled={attachmentBusyKey === key}
                        onClick={() => void handleFindAttachmentOwners(item)}
                        className="px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-700 disabled:opacity-40"
                        data-testid={`owners-attachment-${item.type}-${item.identityKey}`}
                      >
                        {attachmentBusyKey === key ? "查询中" : "所属会话"}
                      </button>
                      <button
                        type="button"
                        disabled={isSideChat || attachmentBusyKey === key}
                        onClick={() => void handleRemoveAttachment(item)}
                        className="px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-700 text-red-500 disabled:opacity-40"
                        data-testid={`remove-attachment-${item.type}-${item.identityKey}`}
                      >
                        {attachmentBusyKey === key ? "移除中" : "移除"}
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {turnOutline && turnOutline.length > 0 && (
        <div>
          <div className="font-medium text-gray-700 dark:text-gray-300 mb-1">
            最近轮次
          </div>
          <div className="space-y-1">
            {turnOutline.map((turn) => {
              const parts = formatTurnMetadataSummary(turn.metadata);
              return (
                <div
                  key={turn.startSeq}
                  className="text-[10px] text-gray-500 dark:text-gray-400 flex items-center gap-2"
                >
                  <span>
                    #{turn.turnIndex}{" "}
                    {turn.status === "open" ? "进行中" : "已结算"}
                  </span>
                  {parts.length > 0 && <span>{parts.join(" · ")}</span>}
                  <button
                    type="button"
                    disabled={
                      revertBusyTurn !== null || turn.turnIndex < 1
                    }
                    onClick={() => void handleRevertTurn(turn.turnIndex)}
                    className="ml-auto px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-700 text-red-500 disabled:opacity-40"
                    data-testid={`revert-turn-${turn.turnIndex}`}
                  >
                    {revertBusyTurn === turn.turnIndex ? "回退中…" : "回退到此轮之前"}
                  </button>
                </div>
              );
            })}
          </div>
          {revertError && (
            <div className="mt-1 text-[10px] text-red-500">{revertError}</div>
          )}
        </div>
      )}

      <div>
        <div className="flex items-center justify-between mb-1">
          <span className="font-medium text-gray-700 dark:text-gray-300">
            搜索事件
          </span>
          <div className="flex gap-1 text-[10px]">
            <button
              type="button"
              onClick={() => setSearchMode("events")}
              className={`px-1.5 py-0.5 rounded ${
                searchMode === "events"
                  ? "bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300"
                  : "text-gray-500 dark:text-gray-400"
              }`}
            >
              事件
            </button>
            <button
              type="button"
              onClick={() => setSearchMode("occurrences")}
              className={`px-1.5 py-0.5 rounded ${
                searchMode === "occurrences"
                  ? "bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300"
                  : "text-gray-500 dark:text-gray-400"
              }`}
            >
              出现查找
            </button>
          </div>
        </div>
        <div className="flex gap-1">
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleSearchEvents();
            }}
            placeholder={
              searchMode === "occurrences"
                ? "查找所有出现（含匹配高亮）"
                : "搜索消息/工具调用/结果"
            }
            className="flex-1 min-w-0 px-2 py-1 rounded border border-gray-200 dark:border-gray-600 bg-transparent text-gray-700 dark:text-gray-200"
          />
          <button
            type="button"
            disabled={searching || !query.trim()}
            onClick={() => void handleSearchEvents()}
            className="px-2 py-1 rounded bg-gray-100 dark:bg-gray-700 disabled:opacity-40"
          >
            {searching ? "搜索中" : "搜索"}
          </button>
        </div>
        {searchError && (
          <div className="mt-1 text-[10px] text-red-500">{searchError}</div>
        )}
        {searchMode === "events" && hits.length > 0 && (
          <div className="mt-2 max-h-40 overflow-auto space-y-1">
            {hits.map((hit) => (
              <button
                key={`${hit.seq}-${hit.type}`}
                type="button"
                onClick={() => void handleJumpToMessage(hit)}
                title={
                  hit.messageId
                    ? "点击跳转到对应消息"
                    : "旧事件无 messageId，点击按最近消息定位"
                }
                className="w-full text-left p-1.5 rounded bg-gray-50 dark:bg-gray-700/40 hover:bg-blue-50 dark:hover:bg-blue-900/30"
              >
                <div className="text-[10px] text-gray-400">
                  #{hit.seq} · {hit.type}
                </div>
                <div className="text-gray-600 dark:text-gray-300 break-words">
                  {hit.snippet}
                </div>
              </button>
            ))}
          </div>
        )}
        {searchMode === "occurrences" && occurrences.length > 0 && (
          <div className="mt-2 max-h-48 overflow-auto space-y-1">
            <div className="text-[10px] text-gray-400">
              共 {occurrenceTotal} 处，显示 {occurrences.length} 处
            </div>
            {occurrences.map((occ) => {
              const parts = splitOccurrenceSnippet(
                occ.snippet,
                occ.snippetMatchRange,
              );
              return (
                <button
                  key={`${occ.seq}-${occ.occurrenceIndex}`}
                  type="button"
                  onClick={() =>
                    void handleJumpToMessage({
                      seq: occ.seq,
                      type:
                        occ.role === "user" ? "user/message" : "assistant/text",
                      messageId: occ.messageId,
                      snippet: occ.snippet,
                      score: 0,
                    })
                  }
                  title={
                    occ.messageId ? "点击跳转到对应消息" : "点击定位最近消息"
                  }
                  className="w-full text-left p-1.5 rounded bg-gray-50 dark:bg-gray-700/40 hover:bg-blue-50 dark:hover:bg-blue-900/30"
                >
                  <div className="text-[10px] text-gray-400">
                    #{occ.seq} · {occ.role} · 第 {occ.occurrenceIndex + 1} 处
                  </div>
                  <div className="text-gray-600 dark:text-gray-300 break-words">
                    {parts.before}
                    <mark className="bg-yellow-200 text-gray-900 dark:bg-yellow-700 dark:text-gray-100">
                      {parts.match}
                    </mark>
                    {parts.after}
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
