/**
 * SessionSuspensionRegistry —— 审批「调用级挂起」的进程内快照表（INV-EC-C3 / S2-b-1，2026-11-30）
 *
 * **职责（单一：存一份"暂停时的模型可见输入"）**：
 * 审批收尾时保存 `SuspendedCallContext`；批准后的续跑优先取回它，**不再从 session.messages
 * 重建 apiMessages**（现状见 `manager/streamResume.ts`）。
 *
 * **边界（如实）**：
 * - 仅**进程内**（E2=A：本期不落检查点）⇒ 重启/未命中走既有重建路径（降级）。
 * - 单会话只保留 1 份（新覆盖旧），全局上限 20 份 LRU，TTL 35 分钟（比审批卡 TTL 30 分钟多 5 分钟）。
 * - 本模块**不产事件**：命中/未命中/过期由调用方落 `session/suspension`（可观测，且便于单测）。
 */
import type { ChatMessage } from '@modules/ai';
import {
  APPROVAL_SUSPENSION_MAX_ENTRIES,
  APPROVAL_SUSPENSION_TTL_MS,
} from '@openliri/infra/constants';

/** 快照存活上限（毫秒）：审批卡 TTL 30 分钟 + 5 分钟缓冲（事实源见 `@openliri/infra/constants`） */
export const SUSPENSION_TTL_MS = APPROVAL_SUSPENSION_TTL_MS;

/** 全局条目上限（LRU 淘汰） */
export const SUSPENSION_MAX_ENTRIES = APPROVAL_SUSPENSION_MAX_ENTRIES;

/** 一次审批挂起的完整上下文 */
export interface SuspendedCallContext {
  sessionId: string;
  /** 暂停时所在回合（可选：写入侧拿不到权威 turn 时留空，禁止用工具轮次冒充） */
  turn?: number;
  /** 挂起点：审批调用的 `assistant/tool_call` 事件 seq（0 = 未知） */
  suspendedAtCallSeq: number;
  /** 仍待执行的调用 id（与 Inbox 卡一一对应；命中前必须与此集合一致） */
  pendingCallIds: string[];
  /** P0-4 / B16（2026-12-15）：待审批卡 id（与 pendingCallIds 对齐，供挂起事件绑定） */
  pendingInboxIds?: string[];
  /** ★ 唯一复用对象：暂停时模型可见输入 */
  apiMessages: ChatMessage[];
  /**
   * 输入内容稳定哈希（`hashContent(canonicalJson(apiMessages))`，S2-b-1 步骤3b）。
   *
   * 只用于 `session/suspension` 事件的可观测（不落输入全文）；命中判定仍以逐字节比较为准。
   */
  apiMessagesHash: string;
  /** 已消耗的工具轮次（续跑续用预算，不从头计） */
  toolTurnCount: number;
  createdAt: number;
}

/** 一次 `save` 的副作用（供调用方落事件，不在此处 emit） */
export interface SaveSuspensionOutcome {
  /** 同会话已有快照被替换 */
  replaced: boolean;
  /** 因超过全局上限被淘汰的会话 id（LRU，最旧优先） */
  evicted: string[];
  /** 因 TTL 过期被清理的会话 id */
  expired: string[];
}

export class SessionSuspensionRegistry {
  /** key = sessionId；Map 的插入顺序即 LRU 顺序（命中不重排，保存时重排） */
  private readonly entries = new Map<string, SuspendedCallContext>();

  /**
   * 挂起点 seq 的**轻量旁路**（`sessionId → assistant/tool_call seq`）。
   *
   * 为什么与快照分开：`turn/end.suspendedAtCallSeq` 属事件契约，应与开关无关地可观测；
   * 而快照数组只在开关开启时保存。这里只记一个数字，`_writeTurnEnd` 取走后即删。
   */
  private readonly suspendSeqHints = new Map<string, number>();

  /**
   * P0-4 / B16（2026-12-15）：挂起调用绑定旁路（`sessionId → {toolCallId, inboxId}`）。
   *
   * 与快照分开：即使 `APPROVAL_CALL_SUSPEND` 关闭，`session/suspension{suspended}` 也要
   * 写出 `toolCallId/inboxId`，供批准后续跑按 `(turn, toolCallId, inboxId)` 绑定恢复。
   */
  private readonly suspendBindingHints = new Map<
    string,
    { toolCallId?: string; inboxId?: string }
  >();

  constructor(private readonly now: () => number = () => Date.now()) {}

  /**
   * 保存/覆盖一次挂起快照。
   *
   * 顺序：先清过期 → 同会话覆盖（移到 LRU 末尾）→ 超上限时淘汰最旧。
   */
  save(ctx: SuspendedCallContext): SaveSuspensionOutcome {
    const expired = this.sweepExpired();
    const replaced = this.entries.has(ctx.sessionId);
    if (replaced) this.entries.delete(ctx.sessionId);
    this.entries.set(ctx.sessionId, ctx);

    const evicted: string[] = [];
    while (this.entries.size > SUSPENSION_MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
      evicted.push(oldest);
    }
    return { replaced, evicted, expired };
  }

  /**
   * **原子取走**快照（并发/多卡只允许一次命中）。
   *
   * @returns 未命中（无快照 / 已过期）⇒ `undefined`
   */
  take(sessionId: string): SuspendedCallContext | undefined {
    this.sweepExpired();
    const ctx = this.entries.get(sessionId);
    if (!ctx) return undefined;
    this.entries.delete(sessionId);
    return ctx;
  }

  /** 只读探测（不取走）：供诊断/单测 */
  peek(sessionId: string): SuspendedCallContext | undefined {
    this.sweepExpired();
    return this.entries.get(sessionId);
  }

  /**
   * 记录本回合的挂起点 seq（与开关无关；`0` = 未知，不记）。
   *
   * 写入侧在判定「本轮在等审批」时调用一次；`_writeTurnEnd` 取走后即删（同一 turn 只消费一次）。
   */
  recordSuspendSeq(sessionId: string, suspendedAtCallSeq: number): void {
    if (suspendedAtCallSeq > 0) {
      this.suspendSeqHints.set(sessionId, suspendedAtCallSeq);
    }
  }

  /** **原子取走**挂起点 seq（`turn/end` 写事件字段；未记录 ⇒ `undefined`） */
  takeSuspendSeq(sessionId: string): number | undefined {
    const seq = this.suspendSeqHints.get(sessionId);
    if (seq !== undefined) this.suspendSeqHints.delete(sessionId);
    return seq;
  }

  /** 记录本次审批挂起的调用绑定（`session/suspension` 写入 `toolCallId/inboxId` 用） */
  recordSuspendBinding(
    sessionId: string,
    binding: { toolCallId?: string; inboxId?: string }
  ): void {
    if (!binding.toolCallId && !binding.inboxId) return;
    this.suspendBindingHints.set(sessionId, { ...binding });
  }

  /** 只读探测挂起绑定 */
  peekSuspendBinding(
    sessionId: string
  ): { toolCallId?: string; inboxId?: string } | undefined {
    return this.suspendBindingHints.get(sessionId);
  }

  /** **原子取走**挂起绑定（回合挂起事件写入时消费一次） */
  takeSuspendBinding(
    sessionId: string
  ): { toolCallId?: string; inboxId?: string } | undefined {
    const binding = this.suspendBindingHints.get(sessionId);
    if (binding) this.suspendBindingHints.delete(sessionId);
    return binding;
  }

  /** 主动清理（会话删除 / 用户放弃） */
  clear(sessionId: string): boolean {
    this.suspendSeqHints.delete(sessionId);
    this.suspendBindingHints.delete(sessionId);
    return this.entries.delete(sessionId);
  }

  /** 当前有效条目数（sweep 后） */
  size(): number {
    this.sweepExpired();
    return this.entries.size;
  }

  /** 清理全部（仅测试/进程收尾） */
  clearAll(): void {
    this.entries.clear();
    this.suspendSeqHints.clear();
    this.suspendBindingHints.clear();
  }

  /** 删除过期条目，返回被删的会话 id */
  private sweepExpired(): string[] {
    const deadline = this.now() - SUSPENSION_TTL_MS;
    const expired: string[] = [];
    for (const [sessionId, ctx] of this.entries) {
      if (ctx.createdAt < deadline) {
        this.entries.delete(sessionId);
        expired.push(sessionId);
      }
    }
    return expired;
  }
}

let singleton: SessionSuspensionRegistry | undefined;

/** 唯一实例（生产用；测试请自行 `new SessionSuspensionRegistry(fakeNow)`） */
export function getSessionSuspensionRegistry(): SessionSuspensionRegistry {
  if (!singleton) singleton = new SessionSuspensionRegistry();
  return singleton;
}
