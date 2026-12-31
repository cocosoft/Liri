/**
 * 只读 AvatarSignal Hook（状态驱动虚拟人 2026-12-31）
 *
 * 所有信号来自现有权威源：
 * - 会话运行态：ChatArea 的 useWaitState 单点拉取后经 runtime 传入（不重复轮询）
 * - 流式/工具/错误：chat store；工具运行态复用 deriveToolOutcome
 * - 待审批：pendingApprovalsStore（SSE 驱动，只取是否/数量，不取文案）
 * - 耳朵/嘴巴：voiceStore（真实录音/唤醒监听、真实播放）
 * - 离线：backendStore + connectionMonitor（订阅连接态实时变化）
 *
 * 不复制状态、不写入 store、不创建后端接口；卸载由 React/Zustand 自动清理。
 */
import { useMemo, useSyncExternalStore } from "react";
import { SESSION_STATUS } from "@shared/types/status-types";
import type { Message } from "../types";
import type { PendingApprovalItem } from "../stores/pendingApprovalsStore";
import { useSessionStore } from "../stores/sessionStore";
import { useChatStore } from "../stores/chat";
import { selectIsSessionStreaming } from "../stores/chat/sessionScopedState";
import {
  deriveToolOutcome,
  TOOL_OUTCOME_RUNNING,
} from "../stores/chat/toolOutcome";
import { usePendingApprovalsStore } from "../stores/pendingApprovalsStore";
import { useVoiceStore } from "../stores/voiceStore";
import { useBackendStore } from "../stores/backendStore";
import {
  ConnectionState,
  connectionMonitor,
} from "../services/connectionMonitor";
import {
  AVATAR_STATE,
  deriveAvatarState,
  type AvatarSignal,
  type AvatarState,
} from "./avatarContract";

export interface AvatarSignalSnapshot {
  signal: AvatarSignal;
  state: AvatarState;
}

/** ChatArea 已计算的等待态切片（单一拉取点；Avatar 不另起轮询） */
export interface AvatarRuntimeSlice {
  sessionStatus?: string | null;
  remoteStreaming?: boolean;
  waiting?: boolean;
}

function toShortErrorCode(
  error: string | null,
  errorCode: string | null,
): string | null {
  if (!error) return null;
  const code = typeof errorCode === "string" ? errorCode.trim() : "";
  return code.length > 0 && code.length <= 64 ? code : AVATAR_STATE.ERROR;
}

function subscribeConnection(onChange: () => void): () => void {
  return connectionMonitor.subscribe(() => onChange());
}

function getConnectionConnectedSnapshot(): boolean {
  return connectionMonitor.getState() === ConnectionState.CONNECTED;
}

/** 视觉输入/分析相关工具（工具名为协议标识，不参与状态语义判断） */
const VISION_TOOL_NAMES = new Set([
  "image_analysis",
  "browser_vision",
  "document_render",
  "video_analysis",
  "camera",
]);

function hasVisionContextInAssistant(message: Message): boolean {
  for (const block of message.blocks ?? []) {
    if (block.type !== "tool_call" || !block.toolCall) continue;
    if ((block.toolCall.resultImages?.length ?? 0) > 0) return true;
    if (VISION_TOOL_NAMES.has(block.toolCall.name)) return true;
  }
  return false;
}

/**
 * 只读派生视觉聚焦：仅在实时流式回合中，当前会话最新上下文为本轮用户附图，
 * 或最新 assistant 含视觉工具/结果图片时聚焦眼睛；回合结束即回落。
 * 不读取图像内容、不启动摄像头。
 */
export function selectVisionFocused(
  messages: ReadonlyArray<Message>,
  sessionId?: string,
  isStreaming = false,
): boolean {
  if (!isStreaming) return false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (sessionId && message.session_id && message.session_id !== sessionId) {
      continue;
    }
    if (message.role === "user") {
      return (message.attachedImages?.length ?? 0) > 0;
    }
    if (message.role === "assistant") {
      return hasVisionContextInAssistant(message);
    }
  }
  return false;
}

/**
 * 当前会话最新一轮是否有真实运行中的工具调用。
 *
 * 复用 `deriveToolOutcome`（单一事实源）：流已结束仍残留 `running` 判为
 * interrupted，不再让 Avatar 卡在 tool_running；pendingApproval 交给审批态。
 */
export function selectHasRunningTool(
  messages: ReadonlyArray<Message>,
  sessionId?: string,
  isStreaming = false,
): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (sessionId && message.session_id && message.session_id !== sessionId) {
      continue;
    }
    if (message.role === "user") return false;
    if (message.role !== "assistant") continue;
    for (const block of message.blocks ?? []) {
      if (block.type !== "tool_call" || !block.toolCall) continue;
      if (
        deriveToolOutcome(block.toolCall, { isStreaming }) ===
        TOOL_OUTCOME_RUNNING
      ) {
        return true;
      }
    }
    return false;
  }
  return false;
}

/** 当前会话是否有待审批项（不读取 title/message 等正文） */
export function selectHasPendingApproval(
  items: ReadonlyArray<PendingApprovalItem>,
  sessionId?: string,
): boolean {
  if (!sessionId) return false;
  return items.some((item) => item.sessionId === sessionId);
}

export function useAvatarSignal(
  sessionId?: string,
  runtime?: AvatarRuntimeSlice,
): AvatarSignalSnapshot {
  const storeSessionId = useSessionStore((s) => s.currentSession?.id);
  const activeSessionId = sessionId ?? storeSessionId;
  const sessionStoreStatus = useSessionStore((s) => s.currentSession?.status);

  const localStreaming = useChatStore((s) =>
    selectIsSessionStreaming(s, activeSessionId),
  );
  const remoteStreaming = runtime?.remoteStreaming === true;
  const streaming = localStreaming || remoteStreaming;
  const toolRunning = useChatStore((s) =>
    selectHasRunningTool(s.messages, activeSessionId, streaming),
  );
  const visionFocused = useChatStore((s) =>
    selectVisionFocused(s.messages, activeSessionId, streaming),
  );
  const chatError = useChatStore((s) => s.error);
  const chatErrorCode = useChatStore((s) => s.errorCode);
  const errorSignal = toShortErrorCode(chatError, chatErrorCode);
  const pendingApproval = usePendingApprovalsStore((s) =>
    selectHasPendingApproval(s.items, activeSessionId),
  );
  const voiceListening = useVoiceStore(
    (s) => s.isRecording || s.wakeWordListening,
  );
  const ttsSpeaking = useVoiceStore((s) => s.isPlaying);
  const backendRunning = useBackendStore((s) => s.status.running);
  const connectionConnected = useSyncExternalStore(
    subscribeConnection,
    getConnectionConnectedSnapshot,
    getConnectionConnectedSnapshot,
  );
  const connected = backendRunning && connectionConnected;

  const sessionStatus = runtime?.sessionStatus ?? sessionStoreStatus;
  const paused =
    typeof sessionStatus === "string" &&
    sessionStatus.trim() === SESSION_STATUS.PAUSED;
  const waitingExternal = runtime?.waiting === true && !paused;

  const signal = useMemo<AvatarSignal>(
    () => ({
      ...(sessionStatus ? { sessionStatus } : {}),
      streaming,
      toolRunning,
      pendingApproval,
      waitingExternal,
      voiceListening,
      ttsSpeaking,
      error: errorSignal,
      connected,
      visionFocused,
    }),
    [
      sessionStatus,
      streaming,
      toolRunning,
      pendingApproval,
      waitingExternal,
      voiceListening,
      ttsSpeaking,
      errorSignal,
      connected,
      visionFocused,
    ],
  );

  const state = useMemo(() => deriveAvatarState(signal), [signal]);
  return { signal, state };
}
