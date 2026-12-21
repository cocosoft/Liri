/**
 * 「回答模式」契约（P0，2026-12-02）
 *
 * ## 为什么放在 shared
 *
 * 同一组档位此前在两端**各写一份**：
 * - 前端 `client/src/components/ChatArea/replyModeOptions.ts` 只列 `key / labelKey / chatMode`；
 * - 后端 `app/src/chat/chatModePolicy.ts` 另列 `routeKey / toolset / turnMultiplier / thinkingFloor`。
 *
 * 两份表各自演进 ⇒ 新增档位只改一端时，另一端静默漏渲染或落到默认档（双轨漂移）。
 * 本文件是**唯一事实源**：前端菜单顺序与后端策略都从这里派生，公开 API 不变。
 *
 * 口径：
 * - `quick` 是**纯 UI 档**，协议上等同 `auto`（差异由全局 `fastMode` 承担）；
 * - `research` 不在普通聊天流内执行，必须走独立端点 `/v1/research/start`
 *   （`route: 'research'` 即该边界的机器可读标记）。
 */

/** 前端选择器的 6 档 */
export type ReplyMode =
  | 'auto'
  | 'quick'
  | 'deep'
  | 'code'
  | 'creative'
  | 'research';

/** 下发给后端的 `chat_mode` 取值（不含 UI 专属的 `quick`） */
export type ReplyChatMode = Exclude<ReplyMode, 'quick'>;

/** 执行链路：普通聊天流 / 独立研究端点 */
export type ReplyRoute = 'chat' | 'research';

/** 模型档位（复用任务分工的路由键） */
export type ReplyModelTier = 'chat' | 'coding';

/** 工具集档位（`no-shell` 只做减法：去掉终端/代码执行类工具） */
export type ReplyToolset = 'all' | 'no-shell';

/**
 * 成本提示（给 UI 的语义标签；不参与后端判定）。
 * - `baseline`：默认档；
 * - `cheaper-model`：快速档（更便宜的模型）；
 * - `slower-pricier`：需要更强推理 / 更长轮次；
 * - `slow-independent`：独立链路、耗时与计费独立。
 */
export type ReplyCostHint =
  | 'baseline'
  | 'cheaper-model'
  | 'slower-pricier'
  | 'slow-independent';

export interface ReplyModeSpec {
  key: ReplyMode;
  /** 下发给后端的 `chat_mode`（`quick` ⇒ `auto`） */
  chatMode: ReplyChatMode;
  /** 执行链路；`research` 必须走 `/v1/research/start` */
  route: ReplyRoute;
  /** 模型档位（后端映射为任务分工的 `routeKey`） */
  modelTier: ReplyModelTier;
  toolset: ReplyToolset;
  /** 轮次预算乘子（≥1；`deep` / `code` 允许更长的 ReAct 循环） */
  turnMultiplier: number;
  /**
   * 思考预算**下限**（token；缺省 ⇒ 不设下限）。
   * `deep` 取 `EFFORT_TO_BUDGET.medium`（16000），由后端测试锁定二者一致。
   */
  thinkingFloorBudget?: number;
  costHint: ReplyCostHint;
  /** i18n key（`chat.modeAuto` 等）；前端只负责 `t(labelKey)` */
  labelKey: string;
  /** 档位说明 i18n key（菜单中直接显示在选项下方，与权限档位一致） */
  descKey: string;
}

/** 6 档顺序即菜单顺序（唯一事实源） */
export const REPLY_MODE_SPECS: readonly ReplyModeSpec[] = [
  {
    key: 'auto',
    chatMode: 'auto',
    route: 'chat',
    modelTier: 'chat',
    toolset: 'all',
    turnMultiplier: 1,
    costHint: 'baseline',
    labelKey: 'chat.modeAuto',
    descKey: 'chat.modeAutoDesc',
  },
  {
    key: 'quick',
    chatMode: 'auto',
    route: 'chat',
    modelTier: 'chat',
    toolset: 'all',
    turnMultiplier: 1,
    costHint: 'cheaper-model',
    labelKey: 'chat.modeQuick',
    descKey: 'chat.modeQuickDesc',
  },
  {
    key: 'deep',
    chatMode: 'deep',
    route: 'chat',
    modelTier: 'coding',
    toolset: 'all',
    turnMultiplier: 2,
    thinkingFloorBudget: 16000,
    costHint: 'slower-pricier',
    labelKey: 'chat.modeDeep',
    descKey: 'chat.modeDeepDesc',
  },
  {
    key: 'code',
    chatMode: 'code',
    route: 'chat',
    modelTier: 'coding',
    toolset: 'all',
    turnMultiplier: 2,
    costHint: 'slower-pricier',
    labelKey: 'chat.modeCode',
    descKey: 'chat.modeCodeDesc',
  },
  {
    key: 'creative',
    chatMode: 'creative',
    route: 'chat',
    modelTier: 'chat',
    toolset: 'no-shell',
    turnMultiplier: 1,
    costHint: 'baseline',
    labelKey: 'chat.modeCreative',
    descKey: 'chat.modeCreativeDesc',
  },
  {
    key: 'research',
    chatMode: 'research',
    route: 'research',
    modelTier: 'chat',
    toolset: 'all',
    turnMultiplier: 1,
    costHint: 'slow-independent',
    labelKey: 'chat.modeResearch',
    descKey: 'chat.modeResearchDesc',
  },
];
