/**
 * 前端会话/消息 store 内存归因（Phase P2）。
 *
 * 仅统计近似 JSON 字节大小并经 /v1/client-memory/report 上报；
 * 服务端写入 /v1/health/report 的 clientMemory 字段，便于与后端内存归因一起观测。
 */
import { getApiSecret, getBackendBaseUrl } from "../services/backendUrl";
import { createLogger } from "./logger";

const logger = createLogger("store:memory-attribution");
const REPORT_INTERVAL_MS = 60_000;
let timer: ReturnType<typeof setInterval> | null = null;

export interface ClientMemorySample {
  sessionCount: number;
  messageCount: number;
  sessionStoreBytes: number;
  messageStoreBytes: number;
  totalBytes: number;
}

export function estimateJsonBytes(value: unknown): number {
  if (value == null) return 0;
  try {
    return new TextEncoder().encode(JSON.stringify(value)).length;
  } catch {
    // @ignore-catch — 不可序列化内存样本按 0 字节计入，不阻塞上报
    return 0;
  }
}

export function buildClientMemorySample(input: {
  sessions: unknown;
  messages: unknown;
  sessionCount?: number;
  messageCount?: number;
}): ClientMemorySample {
  const sessionStoreBytes = estimateJsonBytes(input.sessions);
  const messageStoreBytes = estimateJsonBytes(input.messages);
  return {
    sessionCount:
      input.sessionCount ??
      (Array.isArray(input.sessions) ? input.sessions.length : 0),
    messageCount:
      input.messageCount ??
      (Array.isArray(input.messages) ? input.messages.length : 0),
    sessionStoreBytes,
    messageStoreBytes,
    totalBytes: sessionStoreBytes + messageStoreBytes,
  };
}

export async function collectStoreMemorySample(): Promise<ClientMemorySample> {
  const [{ useChatStore }, { useSessionStore }] = await Promise.all([
    import("../stores/chat"),
    import("../stores/sessionStore"),
  ]);
  const chatState = useChatStore.getState();
  const sessionState = useSessionStore.getState();
  return buildClientMemorySample({
    sessions: sessionState.sessions,
    messages: chatState.messages,
  });
}

export async function reportStoreMemory(): Promise<ClientMemorySample | null> {
  try {
    const sample = await collectStoreMemorySample();
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    const secret = getApiSecret();
    if (secret) headers["X-API-Key"] = secret;
    await fetch(`${getBackendBaseUrl()}/v1/client-memory/report`, {
      method: "POST",
      headers,
      body: JSON.stringify(sample),
    }).catch(() => {});
    return sample;
  } catch (err) {
    logger.debug("store memory report skipped", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export function startStoreMemoryAttribution(): void {
  if (typeof window === "undefined" || timer) return;
  void reportStoreMemory();
  timer = setInterval(() => {
    void reportStoreMemory();
  }, REPORT_INTERVAL_MS);
}
