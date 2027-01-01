/**
 * 结构化 Attention（P37，2026-11-02）
 *
 * 方案：`dev_docs/20261102/Liri常驻自主执行升级方案-20261102.md` §5 P37。
 * 参考：`dsh:docs/001-domain.md:101`（Attention 是结构化事实）、
 * `dsh:docs/002-domain.md:155`（面板只在四个条件同时满足时提示人）、
 * `dsh:docs/000:12`（只在"人必须行动 / 有可用结果"时开口）。
 *
 * 三条纪律：
 * 1. **禁止从自由文本判定"在等人"** —— 只看 `AttentionFacts`（CS02）；
 * 2. 三档语义：`speak`（现在就该让人看到）/ `queue`（重要但不紧急，进收件箱）/
 *    `silent`（过程性进展，只写日志）；
 * 3. 每工作项打扰次数**有上限**（默认 2），计数可从 DB 复算（见
 *    `InboxManager.countByTicket()`），不维护第二份内存台账。
 *
 * 本文件是纯函数 + 类型：无 IO、不 import 上层。
 * 位置说明（2026-11-02）：由 `app/src/proactive/attention.ts` 下沉至 infra ——
 * `runtime/InboxManager`（service 层）需要写同一份元数据键，而 service 不得 import app；
 * 原路径保留为薄 re-export，既有调用方零改动。
 */

/** 打扰档位 */
export type AttentionTier = 'speak' | 'queue' | 'silent';

/** Inbox 条目类别（与 `InboxItemType` 同源；在 infra 侧独立声明以避免反向依赖） */
export const ATTENTION_KINDS = [
  'approval',
  'question',
  'authorization',
] as const;
export type AttentionKind = (typeof ATTENTION_KINDS)[number];

/**
 * 结构化注意力事实（**唯一判据**）。
 *
 * 三个字段对应参考实现的三种"值得打断人"的情形；全为 `false` ⇒ 过程性进展。
 */
export interface AttentionFacts {
  /** 人在等这个结果（阻塞了人的下一步） */
  humanWaiting: boolean;
  /** 需要人做决定（审批 / 提问 / 授权） */
  needsDecision: boolean;
  /** 产出了人可直接使用的结果（报告 / 补丁 / 文件） */
  usableOutput: boolean;
}

/** 每工作项允许的打扰次数上限（超过即静默，避免"同一件事反复叫人"） */
export const MAX_TICKET_INTERRUPTIONS = 2;

/** 是否"值得打断人"（三情形任一成立） */
export function isActionableAttention(facts: AttentionFacts): boolean {
  return facts.humanWaiting || facts.needsDecision || facts.usableOutput;
}

/**
 * 由「事实 + 门禁动作」推导档位（**纯函数**）。
 *
 * - 门禁 `drop` ⇒ `silent`（被去重/关闭/过期/预算拦下，本就不该出现）；
 * - 门禁 `queue` ⇒ `queue`（DND/冷却/限流；**DND 内不得升级为 speak**）；
 * - 门禁 `deliver` ⇒ 有行动价值 `speak`，否则 `silent`（过程性进展只写日志）。
 *
 * `facts` 缺省 ⇒ 兼容既有生产者：按 `deliver ⇒ speak` 处理（行为不变）。
 */
export function resolveAttentionTier(
  facts: AttentionFacts | undefined,
  gateAction: 'deliver' | 'queue' | 'drop'
): AttentionTier {
  if (gateAction === 'drop') return 'silent';
  if (gateAction === 'queue') return 'queue';
  if (!facts) return 'speak';
  return isActionableAttention(facts) ? 'speak' : 'silent';
}

/** 该工作项的打扰预算是否已用尽（`notices` 由 DB 计数提供） */
export function isTicketBudgetExhausted(
  notices: number,
  max: number = MAX_TICKET_INTERRUPTIONS
): boolean {
  if (!Number.isFinite(max) || max <= 0) return false; // 0/非法 ⇒ 不设限
  return Number.isFinite(notices) && notices >= max;
}

/**
 * 面板提示的四条件（P37，2026-11-02）。
 *
 * 参考实现 `docs/002:155`：「只在四个条件**同时**满足时提示人」。
 * 本结构只承载**事实**，状态词映射由调用方负责（避免把 Inbox 状态词汇下沉到 infra）。
 */
export interface AttentionPanelFacts {
  /** 未解决（调用方按 Inbox 状态映射：pending / processing ⇒ true） */
  unresolved: boolean;
  /** 未 dismiss（dismissed ⇒ false） */
  notDismissed: boolean;
  /** 仍是最新（该工作项/线程的最新一条） */
  latest: boolean;
  /** Thread 不在排队 / 评估中（有 pending/running 派工 ⇒ false） */
  threadIdle: boolean;
}

/** 四条件**同时**满足 ⇒ 面板才提示人 */
export function isPanelActionable(facts: AttentionPanelFacts): boolean {
  return (
    facts.unresolved && facts.notDismissed && facts.latest && facts.threadIdle
  );
}

/**
 * Inbox 条目的**结构化**注意力载荷（P37 第 1 条）。
 *
 * 写入 `inbox_items.metadata` 后，面板/审计可直接读 `kind / question / ticketId /
 * triggerId`，**不再**从 `title` / `message` 里做关键词判断。
 */
export interface InboxAttentionPayload {
  /** 与 `InboxItemType` 同源（不另立第二套枚举） */
  kind: AttentionKind;
  /** 需要人回答的问题（结构化字段，不要求调用方把它拼进 title） */
  question: string;
  /** 所属工作项（可空：与工单无关的审批） */
  ticketId?: string;
  /** 触发该工单的 Trigger id（P35；可空） */
  triggerId?: string;
  /** P3：触发这次人工交接的来源消息 id（可空，避免从标题/正文反推） */
  sourceMessageId?: string;
  /** P3：当前等待对象（如 human；结构化声明，不从自由文本推断） */
  waitingOn?: string;
  /** P3：可执行动作（id 与 options/reply 词汇同源；label 仅展示） */
  actions?: HumanActionOption[];
  /** 可选项（与 `InboxItem.options` 同义） */
  options?: string[];
  createdAt: number;
}

/** P3 结构化人工交接的可行动作（id 必须是后端可受理的 reply 值） */
export interface HumanActionOption {
  id: string;
  label?: string;
}

/** 转成 `inbox_items.metadata`（键名固定，供 SQL/面板消费） */
export function toInboxMetadata(
  payload: InboxAttentionPayload
): Record<string, unknown> {
  return {
    attentionKind: payload.kind,
    attentionQuestion: payload.question,
    ...(payload.ticketId ? { ticketId: payload.ticketId } : {}),
    ...(payload.triggerId ? { triggerId: payload.triggerId } : {}),
    ...(payload.sourceMessageId
      ? { attentionSourceMessageId: payload.sourceMessageId }
      : {}),
    ...(payload.waitingOn ? { attentionWaitingOn: payload.waitingOn } : {}),
    ...(payload.actions && payload.actions.length > 0
      ? { attentionActions: payload.actions.map((a) => ({ ...a })) }
      : {}),
    ...(payload.options ? { options: [...payload.options] } : {}),
    attentionAt: payload.createdAt,
  };
}

/**
 * 从 `inbox_items.metadata` 还原结构化事实（读侧；缺失字段 ⇒ 不猜）。
 *
 * 目前只有 `kind` / `question` 是必填；`ticketId` 缺失 ⇒ 该条不参与工作项打扰计数。
 */
export function readInboxAttention(
  metadata: Record<string, unknown> | undefined
):
  | {
      kind: AttentionKind;
      question: string;
      ticketId?: string;
      triggerId?: string;
      sourceMessageId?: string;
      waitingOn?: string;
      actions?: HumanActionOption[];
    }
  | undefined {
  if (!metadata) return undefined;
  const kind = metadata.attentionKind;
  const question = metadata.attentionQuestion;
  if (typeof kind !== 'string' || typeof question !== 'string')
    return undefined;
  if (!(ATTENTION_KINDS as readonly string[]).includes(kind)) return undefined;
  const rawActions = metadata.attentionActions;
  const actions = Array.isArray(rawActions)
    ? rawActions
        .filter(
          (a): a is Record<string, unknown> =>
            typeof a === 'object' && a !== null && typeof a.id === 'string'
        )
        .map((a) => ({
          id: a.id as string,
          ...(typeof a.label === 'string' ? { label: a.label } : {}),
        }))
    : undefined;
  return {
    kind: kind as AttentionKind,
    question,
    ...(typeof metadata.ticketId === 'string'
      ? { ticketId: metadata.ticketId }
      : {}),
    ...(typeof metadata.triggerId === 'string'
      ? { triggerId: metadata.triggerId }
      : {}),
    ...(typeof metadata.attentionSourceMessageId === 'string'
      ? { sourceMessageId: metadata.attentionSourceMessageId }
      : {}),
    ...(typeof metadata.attentionWaitingOn === 'string'
      ? { waitingOn: metadata.attentionWaitingOn }
      : {}),
    ...(actions && actions.length > 0 ? { actions } : {}),
  };
}
