/**
 * Transcript 查询内核兜底：内核承载会话没有旧 transcript 文件时，由内核派生消息
 * 构造统计/搜索结果，保证记忆检索等消费者拿到最新会话内容。
 */
import type { UnifiedMessage } from "../types/UnifiedMessage.js";
import type {
  TranscriptSearchResult,
  TranscriptStats,
} from "../types/Transcript.js";
import type { UnifiedSession } from "../types/UnifiedSession.js";
import type { Transcript } from "../types/Transcript.js";
import { getLogger } from "@openliri/infra/monitoring";

const logger = getLogger("session:gateway:transcriptFallback");

export interface TranscriptKernelReadLike {
  isKernelSession?: (sessionId: string) => Promise<boolean>;
}

export async function getSessionTranscriptCompat(params: {
  sessionId: string;
  transcriptManager: {
    loadTranscript: (id: string) => Promise<Transcript | null>;
  };
  getKernelRead: () => TranscriptKernelReadLike | null;
  getMessages: (id: string) => Promise<UnifiedMessage[]>;
  getSession: (id: string) => Promise<UnifiedSession | null>;
}): Promise<Transcript | null> {
  try {
    const transcript = await params.transcriptManager.loadTranscript(
      params.sessionId,
    );
    if (transcript) return transcript;
    const kernelRead = params.getKernelRead();
    if (!kernelRead?.isKernelSession) return null;
    if (!(await kernelRead.isKernelSession(params.sessionId))) return null;
    const messages = await params.getMessages(params.sessionId);
    const session = await params.getSession(params.sessionId);
    const now = Date.now();
    return {
      sessionId: params.sessionId,
      entries: [...messages],
      createdAt: session?.createdAt ?? now,
      updatedAt: session?.lastActivityAt ?? now,
      version: "1.0",
    };
  } catch (err) {
    logger.warn("SessionGateway: 内核 transcript 读取失败，回退旧存储", {
      sessionId: params.sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export async function getSessionTranscriptStatsCompat(params: {
  sessionId: string;
  transcriptManager: {
    getTranscriptStats: (id: string) => Promise<TranscriptStats | null>;
  };
  getKernelRead: () => TranscriptKernelReadLike | null;
  getMessages: (id: string) => Promise<UnifiedMessage[]>;
  getSession: (id: string) => Promise<UnifiedSession | null>;
}): Promise<TranscriptStats | null> {
  try {
    const stats = await params.transcriptManager.getTranscriptStats(
      params.sessionId,
    );
    if (stats) return stats;
    const kernelRead = params.getKernelRead();
    if (!kernelRead?.isKernelSession) return null;
    const result = await resolveTranscriptStatsWithKernelFallback({
      sessionId: params.sessionId,
      transcriptStats: null,
      isKernelSession: kernelRead.isKernelSession,
      getMessages: params.getMessages,
      getLastActivityAt: async (id) =>
        (await params.getSession(id))?.lastActivityAt,
    });
    return result;
  } catch (err) {
    logger.warn("SessionGateway: 内核 transcript 统计读取失败，回退旧存储", {
      sessionId: params.sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export async function getSessionTranscriptSearchCompat(params: {
  sessionId: string;
  query: string;
  transcriptManager: {
    searchTranscript: (
      id: string,
      query: string,
    ) => Promise<TranscriptSearchResult[]>;
  };
  getKernelRead: () => TranscriptKernelReadLike | null;
  getMessages: (id: string) => Promise<UnifiedMessage[]>;
}): Promise<TranscriptSearchResult[]> {
  try {
    const results = await params.transcriptManager.searchTranscript(
      params.sessionId,
      params.query,
    );
    const kernelRead = params.getKernelRead();
    return await resolveTranscriptSearchWithKernelFallback({
      sessionId: params.sessionId,
      query: params.query,
      transcriptResults: results,
      isKernelSession: kernelRead?.isKernelSession,
      getMessages: params.getMessages,
    });
  } catch (err) {
    logger.warn("SessionGateway: 内核 transcript 搜索失败，回退旧存储", {
      sessionId: params.sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

export function buildKernelTranscriptStats(
  messages: readonly UnifiedMessage[],
  lastUpdated: number,
): TranscriptStats {
  return {
    totalEntries: messages.length,
    totalMessages: messages.length,
    totalAnnotations: 0,
    fileSize: 0,
    lastUpdated,
  };
}

export function searchTranscriptFromMessages(
  messages: readonly UnifiedMessage[],
  sessionId: string,
  query: string,
): TranscriptSearchResult[] {
  const lowerQuery = query.toLowerCase();
  const entries = messages.filter((message) => {
    const content =
      typeof message.content === "string"
        ? message.content
        : JSON.stringify(message.content ?? "");
    return content.toLowerCase().includes(lowerQuery);
  });
  return [
    {
      sessionId,
      entries: [...entries],
      matchedQuery: query,
      score: entries.length,
    },
  ];
}

export async function resolveTranscriptStatsWithKernelFallback(params: {
  sessionId: string;
  transcriptStats: TranscriptStats | null;
  isKernelSession?: (sessionId: string) => Promise<boolean>;
  getMessages: (sessionId: string) => Promise<UnifiedMessage[]>;
  getLastActivityAt: (sessionId: string) => Promise<number | undefined>;
}): Promise<TranscriptStats | null> {
  if (params.transcriptStats) return params.transcriptStats;
  if (!params.isKernelSession) return null;
  if (!(await params.isKernelSession(params.sessionId))) return null;
  const messages = await params.getMessages(params.sessionId);
  return buildKernelTranscriptStats(
    messages,
    (await params.getLastActivityAt(params.sessionId)) ?? Date.now(),
  );
}

export async function resolveTranscriptSearchWithKernelFallback(params: {
  sessionId: string;
  query: string;
  transcriptResults: TranscriptSearchResult[];
  isKernelSession?: (sessionId: string) => Promise<boolean>;
  getMessages: (sessionId: string) => Promise<UnifiedMessage[]>;
}): Promise<TranscriptSearchResult[]> {
  if (params.transcriptResults.some((r) => r.entries.length > 0)) {
    return params.transcriptResults;
  }
  if (!params.isKernelSession) return params.transcriptResults;
  if (!(await params.isKernelSession(params.sessionId))) {
    return params.transcriptResults;
  }
  const messages = await params.getMessages(params.sessionId);
  return searchTranscriptFromMessages(messages, params.sessionId, params.query);
}
