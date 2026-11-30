// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// 2026-12-01（packages 独立化 P2）：自 `app/src/types/requestPriority.ts` 下沉到 `shared/`。
// 原因：`packages/service` 的 `StreamMessageOptions` 需要该枚举，而 core 不得依赖 service。
// `app/src/types/requestPriority.ts` 保留为转发出口。

/**
 * 请求优先级（跨会话资源治理 A5，2026-10-05）
 *
 * **单一事实源**（core 层 `types` 模块，纯类型、无出向依赖）：
 * - `session`（service 层）的 `StreamMessageOptions` 需要该字段；
 * - `resourceGovernor`（app 层）需要同一枚举。
 *
 * ⚠️ 若把该类型放在 app 层（如 `resourceGovernor`），则 `session`(service) 引用它即构成
 * **service → app 倒挂**（R00-001）⇒ 故落在 core，两侧引用均合法。
 *
 * CS02：优先级是**结构化枚举标记**，非用户可见文案，禁止用字符串匹配做业务判定。
 */

export const REQUEST_PRIORITIES = ['interactive', 'background'] as const;

/** 请求优先级：`interactive` = 人工实时对话；`background` = 渠道/定时/后台任务 */
export type RequestPriority = (typeof REQUEST_PRIORITIES)[number];

/** 缺省优先级（未显式声明时） */
export const DEFAULT_REQUEST_PRIORITY: RequestPriority = 'interactive';

/**
 * 解析**外部输入**（HTTP body 等）的优先级（P26-1 §9.1 透传，2026-10-07）
 *
 * **系统边界收窄**：只放行 `REQUEST_PRIORITIES` 白名单成员；非字符串 / 非法值 / 缺省
 * ⇒ 返回 `undefined`（调用方按需回落 `DEFAULT_REQUEST_PRIORITY`）。
 * **不抛错、不猜测** —— 保持旧行为（此前无该字段 ⇒ 等价于缺省）。
 */
export function parseRequestPriority(
  raw: unknown
): RequestPriority | undefined {
  if (typeof raw !== 'string') return undefined;
  return REQUEST_PRIORITIES.find((p) => p === raw);
}
