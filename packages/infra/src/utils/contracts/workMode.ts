// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Plan/Do **工作模式的取值契约**（2026-11-24，R00-003 下沉）
 *
 * 原定义在 `app/src/chat/workMode.ts`。但它的第一个职责是**HTTP 边界取值校验**
 * （`PATCH /v1/sessions/{id}/meta` 的 `work_mode`），而该 handler 属 service 层、
 * 不得静态依赖 app ⇒ 只能 `await import('@modules/chat')`，形成 R00-003 的动态跨层盲区。
 *
 * 取值本身是**跨层契约**（客户端发、后端校验、会话 metadata 存），与 `toolContract` 同类 ⇒
 * 下沉到 infra 的 `utils/contracts/`（跨层契约叶子）作为唯一事实源；app 侧 `chat/workMode.ts`
 * 只保留「模式 → 系统提示片段」这件事。
 *
 * 取值与后端会话 metadata 一致，**勿改名**。
 */
export const WORK_MODES = ['plan', 'do'] as const;

/** 工作模式（`plan` 规划 / `do` 执行） */
export type WorkMode = (typeof WORK_MODES)[number];

/** 取值校验（用于 HTTP 边界等外部输入；非法值必须 fail loud） */
export function isWorkMode(value: unknown): value is WorkMode {
  return (
    typeof value === 'string' &&
    (WORK_MODES as readonly string[]).includes(value)
  );
}

/**
 * 从工具执行上下文中提取 workMode（`policyContext.workMode` 优先，其次顶层 `workMode`）。
 * 供 ToolManager / SubAgentEngine / 内层嵌套工具共用同一口径（CS01）。
 */
export function resolveWorkModeFromContext(
  context: unknown
): WorkMode | undefined {
  if (!context || typeof context !== 'object') return undefined;
  const record = context as {
    workMode?: unknown;
    policyContext?: { workMode?: unknown };
  };
  const raw = record.policyContext?.workMode ?? record.workMode;
  return isWorkMode(raw) ? raw : undefined;
}

/** 从会话 metadata 中读取 workMode（唯一归一化口径，CS01） */
export function resolveWorkModeFromMetadata(
  metadata: unknown
): WorkMode | undefined {
  if (!metadata || typeof metadata !== 'object') return undefined;
  const raw = (metadata as { workMode?: unknown }).workMode;
  return isWorkMode(raw) ? raw : undefined;
}

/** 会话侧 workMode 解析器（由 app 组合根注册；避免每个调用方各自读取会话存储） */
export type SessionWorkModeResolver = (
  sessionId?: string
) => WorkMode | undefined;

let sessionWorkModeResolver: SessionWorkModeResolver | null = null;

/** 注册/注销会话 workMode 解析器（测试隔离传 null） */
export function registerSessionWorkModeResolver(
  resolver: SessionWorkModeResolver | null
): void {
  sessionWorkModeResolver = resolver;
}

/** 解析会话当前 workMode（未注册解析器 ⇒ undefined，保持既有行为） */
export function resolveSessionWorkMode(
  sessionId?: string
): WorkMode | undefined {
  if (!sessionId || !sessionWorkModeResolver) return undefined;
  return sessionWorkModeResolver(sessionId);
}

/**
 * 解析一次工具执行的生效 workMode：显式上下文优先，其次按 sessionId 查权威会话状态。
 * 这是 ToolManager / SubAgentEngine / PlanTool / DocPipeline 内层工具的统一入口，
 * 避免仅有 sessionId 的 HTTP/工作流/LRO 路径漏传 workMode 而绕过 Plan Mode。
 */
export function resolveEffectiveWorkMode(
  context: unknown,
  sessionId?: string
): WorkMode | undefined {
  const direct = resolveWorkModeFromContext(context);
  if (direct) return direct;
  let sid = sessionId;
  if (!sid && context && typeof context === 'object') {
    const raw = (context as { sessionId?: unknown }).sessionId;
    if (typeof raw === 'string') sid = raw;
  }
  return resolveSessionWorkMode(sid);
}
