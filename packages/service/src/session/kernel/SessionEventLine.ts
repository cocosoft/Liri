/**
 * 内核事件行解析/序列化纯函数（从 JsonlSessionPersistence 拆出，控制文件行数）。
 *
 * 未知事件/损坏行/不支持 schema 仍 fail-closed，并携带方向化 error kind。
 */
import type { LiriEvent } from "../types/events";
import {
  KNOWN_SESSION_EVENT_TYPES,
  eventFormatVersionRefusal,
} from "../types/knownEventTypes";
import {
  SESSION_FORMAT_ERROR_KIND,
  SessionFormatUnsupportedError,
} from "../contracts/sessionPersistenceContract";

export function toEventLine(event: LiriEvent): string {
  return `${JSON.stringify(event)}\n`;
}

export function parseEventLine(
  raw: string,
  expectedSessionId: string,
): LiriEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new SessionFormatUnsupportedError(
      `malformed event JSON: ${err instanceof Error ? err.message : String(err)}`,
      SESSION_FORMAT_ERROR_KIND.corruptEvent,
    );
  }
  if (!parsed || typeof parsed !== "object") {
    throw new SessionFormatUnsupportedError(
      "event line is not an object",
      SESSION_FORMAT_ERROR_KIND.corruptEvent,
    );
  }
  const event = parsed as Partial<LiriEvent>;
  if (
    typeof event.type !== "string" ||
    !KNOWN_SESSION_EVENT_TYPES.has(event.type)
  ) {
    throw new SessionFormatUnsupportedError(
      `unknown event type: ${String(event.type)}`,
      SESSION_FORMAT_ERROR_KIND.unknownEvent,
    );
  }
  const refusal = eventFormatVersionRefusal(event.schemaVersion);
  if (refusal) {
    throw new SessionFormatUnsupportedError(
      refusal,
      SESSION_FORMAT_ERROR_KIND.unsupportedSchema,
    );
  }
  if (
    typeof event.seq !== "number" ||
    !Number.isFinite(event.seq) ||
    event.seq <= 0
  ) {
    throw new SessionFormatUnsupportedError(
      "invalid event seq",
      SESSION_FORMAT_ERROR_KIND.corruptEvent,
    );
  }
  if (typeof event.sessionId !== "string" || event.sessionId.length === 0) {
    throw new SessionFormatUnsupportedError(
      "invalid event sessionId",
      SESSION_FORMAT_ERROR_KIND.corruptEvent,
    );
  }
  if (event.sessionId !== expectedSessionId) {
    throw new SessionFormatUnsupportedError(
      `event sessionId mismatch: ${event.sessionId} != ${expectedSessionId}`,
      SESSION_FORMAT_ERROR_KIND.corruptEvent,
    );
  }
  return event as LiriEvent;
}
