/**
 * 服务端当前轮 live 投影（T10）：有界、幂等、可按 in-progress-only 模式裁剪，
 * 用于重连 opening snapshot 的当前 turn 快照；不落盘、不替代事件事实源。
 */
import type { LiriEvent } from "../types/events";

export const LIVE_TURN_STATUS = {
  running: 0,
  completed: 1,
  failed: 2,
  interrupted: 3,
} as const;

export type LiveTurnStatus =
  (typeof LIVE_TURN_STATUS)[keyof typeof LIVE_TURN_STATUS];

export const LIVE_ITEM_RETENTION = {
  all: 0,
  inProgressOnly: 1,
} as const;

export type LiveItemRetention =
  (typeof LIVE_ITEM_RETENTION)[keyof typeof LIVE_ITEM_RETENTION];

export interface LiveProjectionItem {
  id: string;
  role: string;
  content: string;
  toolCallId?: string;
  toolName?: string;
  result?: string;
  completed: boolean;
}

export interface LiveTurnSnapshot {
  turnId: number;
  status: LiveTurnStatus;
  items: LiveProjectionItem[];
}

export interface ServerLiveTurnProjectionOptions {
  retention?: LiveItemRetention;
  maxItems?: number;
  maxToolOutputChars?: number;
  maxTextChars?: number;
}

const DEFAULT_MAX_ITEMS = 200;
const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 20_000;
const DEFAULT_MAX_TEXT_CHARS = 20_000;

export class ServerLiveTurnProjection {
  private readonly retention: LiveItemRetention;
  private readonly maxItems: number;
  private readonly maxToolOutputChars: number;
  private readonly maxTextChars: number;
  private currentTurnId: number | null = null;
  private status: LiveTurnStatus = LIVE_TURN_STATUS.running;
  private items = new Map<string, LiveProjectionItem>();
  private lastSeq = 0;

  constructor(options: ServerLiveTurnProjectionOptions = {}) {
    this.retention = options.retention ?? LIVE_ITEM_RETENTION.all;
    this.maxItems = Math.max(1, options.maxItems ?? DEFAULT_MAX_ITEMS);
    this.maxToolOutputChars = Math.max(
      1,
      options.maxToolOutputChars ?? DEFAULT_MAX_TOOL_OUTPUT_CHARS,
    );
    this.maxTextChars = Math.max(
      1,
      options.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS,
    );
  }

  reset(): void {
    this.currentTurnId = null;
    this.status = LIVE_TURN_STATUS.running;
    this.items.clear();
  }

  private trim(): void {
    if (this.retention === LIVE_ITEM_RETENTION.inProgressOnly) {
      for (const [id, item] of this.items) {
        if (item.completed) this.items.delete(id);
      }
    }
    while (this.items.size > this.maxItems) {
      const firstKey = this.items.keys().next().value as string | undefined;
      if (firstKey === undefined) break;
      this.items.delete(firstKey);
    }
  }

  private upsertItem(
    id: string,
    role: string,
    mutate?: (item: LiveProjectionItem) => void,
  ): void {
    let item = this.items.get(id);
    if (!item) {
      item = { id, role, content: "", completed: false };
      this.items.set(id, item);
    }
    mutate?.(item);
    this.trim();
  }

  observeEvent(event: LiriEvent): void {
    if (
      typeof event.seq === "number" &&
      event.seq > 0 &&
      event.seq <= this.lastSeq
    ) {
      return;
    }
    if (typeof event.seq === "number" && event.seq > 0) {
      this.lastSeq = event.seq;
    }
    const data = (event.data ?? {}) as Record<string, unknown>;
    if (event.type === "turn/start") {
      const turn = typeof data.turn === "number" ? data.turn : 0;
      this.currentTurnId = turn;
      this.status = LIVE_TURN_STATUS.running;
      this.items.clear();
      return;
    }
    if (event.type === "turn/end") {
      const turn = typeof data.turn === "number" ? data.turn : 0;
      if (this.currentTurnId === null || this.currentTurnId === turn) {
        this.reset();
      }
      return;
    }
    if (this.currentTurnId === null) return;
    if (event.type === "user/message") {
      const messageId =
        typeof data.messageId === "string" ? data.messageId : undefined;
      if (!messageId) return;
      this.upsertItem(messageId, "user", (item) => {
        item.content =
          typeof data.content === "string"
            ? data.content.slice(0, this.maxTextChars)
            : item.content;
        item.completed = true;
      });
      return;
    }
    if (
      event.type === "assistant/text" ||
      event.type === "assistant/text-batch"
    ) {
      const messageId =
        typeof data.messageId === "string" ? data.messageId : undefined;
      if (!messageId) return;
      const replace = data.replace === true;
      this.upsertItem(messageId, "assistant", (item) => {
        if (replace) item.content = "";
        if (typeof data.content === "string") {
          item.content = (item.content + data.content).slice(
            0,
            this.maxTextChars,
          );
        }
      });
      return;
    }
    if ((event.type as string) === "tool/canceled") {
      const toolCallId =
        typeof data.toolCallId === "string" ? data.toolCallId : undefined;
      if (!toolCallId) return;
      const item = this.items.get(`tool:${toolCallId}`);
      if (item) {
        item.completed = true;
        this.trim();
      }
      return;
    }
    if (event.type === "assistant/tool_call") {
      const toolCallId =
        typeof data.toolCallId === "string" ? data.toolCallId : undefined;
      if (!toolCallId) return;
      const itemId = `tool:${toolCallId}`;
      this.upsertItem(itemId, "assistant", (item) => {
        item.toolCallId = toolCallId;
        if (typeof data.name === "string") item.toolName = data.name;
        if (typeof data.messageId === "string" && !item.content) {
          item.content = "";
        }
      });
      return;
    }
    if (event.type === "tool/result") {
      const toolCallId =
        typeof data.toolCallId === "string" ? data.toolCallId : undefined;
      if (!toolCallId) return;
      const itemId = `tool:${toolCallId}`;
      this.upsertItem(itemId, "tool", (item) => {
        item.toolCallId = toolCallId;
        let resultText = "";
        if (typeof data.result === "string") resultText = data.result;
        else if (data.result !== undefined) {
          try {
            resultText = JSON.stringify(data.result);
          } catch {
            // @ignore-catch — 循环引用等不可序列化结果降级为 String，不阻断投影
            resultText = String(data.result);
          }
        }
        item.result = resultText.slice(0, this.maxToolOutputChars);
        item.completed = true;
      });
    }
  }

  snapshot(): LiveTurnSnapshot | null {
    if (this.currentTurnId === null) return null;
    const items: LiveProjectionItem[] = [];
    for (const item of this.items.values()) {
      if (
        this.retention === LIVE_ITEM_RETENTION.inProgressOnly &&
        item.completed
      ) {
        continue;
      }
      items.push({
        ...item,
        ...(item.toolCallId !== undefined
          ? { toolCallId: item.toolCallId }
          : {}),
      });
    }
    return {
      turnId: this.currentTurnId,
      status: this.status,
      items,
    };
  }
}
