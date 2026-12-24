/**
 * 新内核会话 fork（对齐 DSH `buildForkSeed` 的精确前缀复制语义）：
 * - 边界：显式 boundary 或默认 tailSeq，或按 truncateBeforeMessageId 解析到该消息前最后一个 turn/end；
 * - 校验前缀内不存在未闭合 turn；
 * - 复制 [1..boundary] 前缀事件到子会话（保留内容，seq 重新从 1 连续分配，sessionId 重写为子会话）；
 * - 复制失败/已有内容时 fail-closed，由调用方回滚子会话。
 */
import type { LiriEvent } from "../types/events";
import type {
  SessionEventInput,
  SessionHandle,
  SessionPersistencePort,
} from "../contracts/sessionPersistenceContract";
import { SessionNotFoundError } from "../contracts/sessionPersistenceContract";

export interface KernelForkOptions {
  boundary?: number;
  truncateBeforeMessageId?: string;
}

export type KernelForkPlan =
  | {
      ok: true;
      boundary: number;
      tailSeq: number;
      prefixEvents: LiriEvent[];
    }
  | { ok: false; error: string };

function resolveBoundaryBeforeMessage(
  events: readonly LiriEvent[],
  messageId: string,
): number | null {
  let boundary = 0;
  for (const event of events) {
    const mid = (event.data as { messageId?: unknown } | undefined)?.messageId;
    if (typeof mid === "string" && mid === messageId) {
      return boundary;
    }
    if (event.type === "turn/end") boundary = event.seq;
  }
  return null;
}

function findOpenTurnInPrefix(
  events: readonly LiriEvent[],
  boundary: number,
): { seq: number; turn?: unknown } | null {
  const stack: Array<{ seq: number; turn?: unknown }> = [];
  for (const event of events) {
    if (event.seq > boundary) break;
    if (event.type === "turn/start") {
      const data = event.data as { turn?: unknown } | undefined;
      stack.push({ seq: event.seq, turn: data?.turn });
    } else if (event.type === "turn/end") {
      stack.pop();
    }
  }
  return stack.length > 0 ? stack[stack.length - 1] : null;
}

export function planKernelFork(
  events: readonly LiriEvent[],
  options: KernelForkOptions = {},
): KernelForkPlan {
  const tailSeq = events.length > 0 ? events[events.length - 1].seq : 0;
  let boundary: number;
  if (options.truncateBeforeMessageId) {
    const resolved = resolveBoundaryBeforeMessage(
      events,
      options.truncateBeforeMessageId,
    );
    if (resolved === null) {
      return {
        ok: false,
        error: `truncate-before message not in event log: ${options.truncateBeforeMessageId}`,
      };
    }
    boundary = resolved;
  } else {
    boundary = options.boundary ?? tailSeq;
    if (!Number.isInteger(boundary) || boundary <= 0 || boundary > tailSeq) {
      return {
        ok: false,
        error: `invalid boundary: ${boundary} (tailSeq=${tailSeq})`,
      };
    }
  }

  const openTurn = boundary > 0 ? findOpenTurnInPrefix(events, boundary) : null;
  if (openTurn) {
    return {
      ok: false,
      error: `open turn at seq ${openTurn.seq} blocks fork boundary ${boundary}`,
    };
  }

  const prefixEvents = events.filter(
    (event) => event.seq >= 1 && event.seq <= boundary,
  );
  if (
    boundary > 0 &&
    (prefixEvents.length !== boundary ||
      prefixEvents.some((event, index) => event.seq !== index + 1))
  ) {
    return {
      ok: false,
      error: `fork boundary mismatch: non-contiguous prefix up to ${boundary}`,
    };
  }
  return { ok: true, boundary, tailSeq, prefixEvents };
}

export interface KernelForkSeedResult {
  ok: boolean;
  copied: number;
  error?: string;
}

/**
 * 把源前缀事件写入子会话内核日志。子会话已有非空日志时拒绝（不覆盖）。
 */
export async function seedKernelFork(
  port: SessionPersistencePort,
  childId: string,
  prefixEvents: readonly LiriEvent[],
): Promise<KernelForkSeedResult> {
  try {
    const reader = await port.openReadOnly(childId);
    let hasExisting = false;
    try {
      for await (const _event of reader.readAll()) {
        hasExisting = true;
        break;
      }
    } finally {
      await reader.close();
    }
    if (hasExisting) {
      return {
        ok: false,
        copied: 0,
        error: "child session already has kernel events",
      };
    }
  } catch (err) {
    if (!(err instanceof SessionNotFoundError)) {
      return {
        ok: false,
        copied: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  let writer: SessionHandle;
  try {
    writer = await port.openForWrite(childId);
  } catch (err) {
    return {
      ok: false,
      copied: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  let copied = 0;
  try {
    for (const event of prefixEvents) {
      const input: Record<string, unknown> = { ...event };
      delete input.seq;
      delete input.sessionId;
      const result = await writer.append(input as unknown as SessionEventInput);
      if (!result.ok) {
        return {
          ok: false,
          copied,
          error: `${result.code}: ${result.message}`,
        };
      }
      copied += 1;
    }
    await writer.flush();
    return { ok: true, copied };
  } catch (err) {
    return {
      ok: false,
      copied,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    try {
      await writer.close();
    } catch (err) {
      // @ignore-catch — close 失败不覆盖主错误（失败已由返回结果表达）
      void err;
    }
  }
}
