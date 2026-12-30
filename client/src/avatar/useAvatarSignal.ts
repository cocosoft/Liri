/**
 * 只读 AvatarSignal Hook（状态驱动虚拟人 2026-12-31）
 *
 * 所有信号来自现有权威源：
 * - 会话运行态：useWaitState（后端 /streaming，含 paused/requires_action）
 * - 流式/工具/错误：chat store
 * - 待审批：pendingApprovalsStore（SSE 驱动，只取是否/数量，不取文案）
 * - 耳朵/嘴巴：voiceStore（真实录音/唤醒监听、真实播放）
 * - 离线：backendStore
 *
 * 不复制状态、不写入 store、不创建后端接口；卸载由 React/Zustand 自动清理。
 */
import { useMemo } from "react";
import type { Message } from "../types";
import type { PendingApprovalItem } from "../stores/pendingApprovalsStore";
import { useSessionStore } from "../stores/sessionStore";
import { useChatStore } from "../stores/chat";
import { selectIsSessionStreaming } from "../stores/chat/sessionScopedState";
import { usePendingApprovalsStore } from "../stores/pendingApprovalsStore";
import { useVoiceStore } from "../stores/voiceStore";
import { useBackendStore } from "../stores/backendStore";
import { useWaitState } from "../components/ChatArea/useWaitState";
import {
  deriveAvatarState,
  type AvatarSignal,
  type AvatarState,
} from "./avatarContract";

export interface AvatarSignalSnapshot {
  signal: AvatarSignal;
  state: AvatarState;
}

/** 当前会话是否有真实运行中的工具调用（pendingApproval 交给审批态） */
export function selectHasRunningTool(
  messages: ReadonlyArray<Message>,
  sessionId?: string,
): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (sessionId && message.session_id && message.session_id !== sessionId) {
      continue;
    }
    for (const block of message.blocks ?? []) {
      if (
        block.type === "tool_call" &&
        block.toolCall?.status === "running" &&
        block.toolCall?.pendingApproval !== true
      ) {
        return true;
      }
    }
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

export function useAvatarSignal(sessionId?: string): AvatarSignalSnapshot {
  const storeSessionId = useSessionStore((s) => s.currentSession?.id);
  const activeSessionId = sessionId ?? storeSessionId;
  const sessionStoreStatus = useSessionStore(
    (s) => s.currentSession?.status,
  );

  const streaming = useChatStore((s) =>
    selectIsSessionStreaming(s, activeSessionId),
  );
  const runtimeProbeNonce = useChatStore((s) => s.runtimeProbeNonce);
  const toolRunning = useChatStore((s) =>
    selectHasRunningTool(s.messages, activeSessionId),
  );
  const chatError = useChatStore((s) => s.error);
  const pendingApproval = usePendingApprovalsStore((s) =>
    selectHasPendingApproval(s.items, activeSessionId),
  );
  const voiceListening = useVoiceStore(
    (s) => s.isRecording || s.wakeWordListening,
  );
  const ttsSpeaking = useVoiceStore((s) => s.isPlaying);
  const connected = useBackendStore((s) => s.status.running);

  const wait = useWaitState(activeSessionId, streaming, runtimeProbeNonce);
  const sessionStatus = wait.sessionStatus ?? sessionStoreStatus;
  const paused = typeof sessionStatus === "string" && sessionStatus.trim() === "paused";

  const signal = useMemo<AvatarSignal>(
    () => ({
      ...(sessionStatus ? { sessionStatus } : {}),
      streaming: streaming || wait.remoteStreaming,
      toolRunning,
      pendingApproval,
      waitingExternal: wait.waiting && !paused,
      voiceListening,
      ttsSpeaking,
      error: chatError,
      connected,
    }),
    [
      sessionStatus,
      streaming,
      wait.remoteStreaming,
      toolRunning,
      pendingApproval,
      wait.waiting,
      paused,
      voiceListening,
      ttsSpeaking,
      chatError,
      connected,
    ],
  );

  const state = useMemo(() => deriveAvatarState(signal), [signal]);
  return { signal, state };
}
