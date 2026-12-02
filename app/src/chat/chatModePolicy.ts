// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * chatMode → 模型档位 / 工具集 的**唯一映射表**（P1，2026-11-04）。
 *
 * 背景（方案 §1.4）：前端「智能问答 / 深度思考 / 代码 / 创意 / 研究」五个选项里，
 * 只有 `research` 有后端行为（走 `researchService`），其余四个**只改图标与文案**——
 * `chatMode` 一直活在组件 state 里，后端从未读取。
 *
 * 本模块把"某个模式意味着什么"收敛成**纯函数**，供聊天入口按会话 `metadata.chatMode`
 * 取用；任何调用方都不得再各写一张映射表（CS01 / 双轨制禁止）。
 *
 * 边界（方案 §3.4）：
 * - 模式**只影响** 模型档位 / 工具集 / 轮次预算 / 提示词分层；
 * - **不得**放宽权限判定（硬安全 / 路径 / deny 规则恒在模式之上）。
 *
 * 未接线时（`chatMode` 缺失或脏值）一律按 `auto` 处理 ⇒ 与改造前行为一致（零行为变更）。
 */

import {
  REPLY_MODE_SPECS,
  type ReplyChatMode,
  type ReplyModelTier,
  type ReplyToolset,
} from '@shared/types/reply-mode';

/**
 * 后端 `chat_mode` 的取值（与前端选择器同集合：6 档中 `quick` 在协议上等同 `auto`）。
 *
 * 2026-12-02（P0）：类型与取值集合改为**从共享契约派生**
 * （`shared/types/reply-mode.ts`），不再在此另写一份字面量并集。
 */
export type ChatMode = ReplyChatMode;

/** 合法取值（校验用唯一真源；顺序 = 共享契约里 `key === chatMode` 的档位顺序） */
export const CHAT_MODES: readonly ChatMode[] = REPLY_MODE_SPECS.filter(
  (spec) => spec.key === spec.chatMode
).map((spec) => spec.chatMode);

/**
 * 模型档位：复用既有任务分工的路由键（定义见共享契约的 `modelTier`）。
 *
 * - `deep` / `code` ⇒ `coding`（需要强推理 / 代码能力，走任务分工里的编程档）；
 * - `auto` / `creative` / `research` ⇒ `chat`（默认对话档）。
 */
export type ChatModeRouteKey = ReplyModelTier;

/**
 * 工具集档位：
 * - `all`：全部工具；
 * - `no-shell`：去掉终端类工具（创意模式是低副作用写文案，不需要执行命令）。
 */
export type ChatModeToolset = ReplyToolset;

export interface ChatModePolicy {
  mode: ChatMode;
  routeKey: ChatModeRouteKey;
  toolset: ChatModeToolset;
  /** 轮次预算乘子（≥1；`deep` / `code` 允许更长的 ReAct 循环） */
  turnMultiplier: number;
  /**
   * 思考预算**下限**（mode 旋钮对思考的作用面；缺省 ⇒ 不设下限）。
   *
   * 与详略（`effortLevel`）的关系见方案 §3.5：两者取**较大值**，取大不取小 ——
   * 用户选了「深度思考」不应因详略为 `low` 被压掉推理；反之 `high` 详略也不会被模式调低。
   */
  thinkingFloor?: number;
}

/**
 * 各模式的具体映射（**由共享契约派生**；新增模式只改
 * `shared/types/reply-mode.ts`，两端同步生效）。
 *
 * 只取 `key === chatMode` 的档位：`quick` 是纯 UI 档（协议等价 `auto`），
 * 后端不存在单独策略。
 */
const MODE_POLICY: Record<
  ChatMode,
  Omit<ChatModePolicy, 'mode'>
> = REPLY_MODE_SPECS.filter((spec) => spec.key === spec.chatMode).reduce(
  (acc, spec) => {
    acc[spec.chatMode] = {
      routeKey: spec.modelTier,
      toolset: spec.toolset,
      turnMultiplier: spec.turnMultiplier,
      ...(spec.thinkingFloorBudget !== undefined
        ? { thinkingFloor: spec.thinkingFloorBudget }
        : {}),
    };
    return acc;
  },
  {} as Record<ChatMode, Omit<ChatModePolicy, 'mode'>>
);

/**
 * 归一化会话里的 `chatMode` 取值。
 *
 * 缺失 / 非字符串 / 非法值 ⇒ `auto`（conservative：不因脏值放宽工具集或预算）。
 * 大小写不敏感（前端历史值可能是 `Deep`）。
 */
export function resolveChatMode(raw: unknown): ChatMode {
  if (typeof raw !== 'string') return 'auto';
  const normalized = raw.trim().toLowerCase();
  return (CHAT_MODES as readonly string[]).includes(normalized)
    ? (normalized as ChatMode)
    : 'auto';
}

/**
 * 是否为合法模式取值（HTTP 边界的 fail-loud 校验用；与 `resolveChatMode` 同口径：
 * 大小写不敏感、允许首尾空白）。
 *
 * 与 `resolveChatMode` 的分工：**请求边界**用本函数拒绝脏值（400），
 * 读**存量会话 metadata** 时用 `resolveChatMode` 静默归一（历史脏值不阻断对话）。
 */
export function isChatMode(value: unknown): value is ChatMode {
  if (typeof value !== 'string') return false;
  return (CHAT_MODES as readonly string[]).includes(value.trim().toLowerCase());
}

/**
 * 请求体 `chat_mode` ⇒ 会话 `metadata.chatMode` 的更新判定（P1-1，2026-11-04）。
 *
 * 独立成**纯函数**（同 `resolveRequestWorkspaceUpdate` 口径）：只有请求确实携带合法值、
 * 且与当前会话值不同才返回新值；否则 `undefined`（不重复写库）。
 * 缺失 / 脏值**不覆盖**已有会话值 —— 否则老客户端（不传该字段）会把模式重置成 `auto`。
 */
export function resolveRequestChatModeUpdate(input: {
  requestChatMode: unknown;
  sessionChatMode: unknown;
}): ChatMode | undefined {
  if (!isChatMode(input.requestChatMode)) return undefined;
  const next = resolveChatMode(input.requestChatMode);
  return next === resolveChatMode(input.sessionChatMode) ? undefined : next;
}

/** 取某个模式对应的完整策略（非法值按 `auto`） */
export function resolveChatModePolicy(raw: unknown): ChatModePolicy {
  const mode = resolveChatMode(raw);
  return { mode, ...MODE_POLICY[mode] };
}

/**
 * 「终端 / 代码执行」类工具名 —— `no-shell` 模式下从**模型可见工具集**中移除。
 *
 * 为什么不用 `isShellToolName()`：它只覆盖 `bash / shell / command`，且被**权限规则**
 * 消费（命令级黑白名单匹配）。本仓实际终端工具叫 `PowerShellTool`，另 `code_run` 也能执行
 * 任意代码 ⇒ 若往 `toolRoles` 里加名字，会连带改变权限层行为。工具可见性是另一个口径，
 * 故此处独立成表（只有"哪些工具算执行类"这一个事实）。
 */
const EXEC_TOOL_NAMES: ReadonlySet<string> = new Set([
  'bash',
  'shell',
  'command',
  'powershell',
  'code_run',
]);

/**
 * 按模式过滤工具清单（模型**可见**的工具集）。
 *
 * 只做**减法**：`no-shell` 去掉执行类工具，其余原样保留。权限判定不受此影响 ——
 * 被过滤掉的工具即便被模型点名也不会执行（工具注册表仍会按权限链拒绝）。
 */
export function filterToolSchemasByChatMode<T extends { name: string }>(
  schemas: readonly T[],
  policy: ChatModePolicy
): T[] {
  if (policy.toolset !== 'no-shell') return [...schemas];
  return schemas.filter((schema) => !EXEC_TOOL_NAMES.has(schema.name));
}
