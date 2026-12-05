/**
 * 项目页启动编排的准入与会话绑定（纯函数，单一判定点）。
 *
 * 设计来源：`dev_docs/fix_plans/PDCA项目容器化与会话绑定方案.md` §5.2。
 * - 准入：列表查询失败必须 fail-closed；阶段子任务归并到主链，不单独计数。
 * - 绑定：复用当前项目会话；流式判定只看目标会话，不使用全局 `isStreaming`。
 */
import { sessionBelongsToProject } from "@/stores/selectors";

/** 编排列表项的最小形态（避免 utils 依赖 service） */
export interface PdcaTaskLike {
  taskId?: string;
  phase?: string;
  sessionId?: string;
  updatedAt?: string;
}

/** 会话的最小形态（与 `sessionBelongsToProject` 的入参一致） */
export interface PdcaSessionLike {
  id: string;
  projectId?: string | null;
  workspaceId?: string | null;
  updatedAt?: string;
}

/**
 * 独立编排会话的标题片段（来自用户描述，不造假）。
 * 折叠空白并截断到 `maxChars`；空描述返回空串，由调用方回退固定文案。
 */
export function toOrchestrationSessionTitleSnippet(
  description: string,
  maxChars = 20,
): string {
  const text = description.replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

/**
 * 编排终态文案键（**phase / status 两个字段共用**）。
 *
 * 后端判终态口径是「phase ∈ 终态 或 status ∈ 终态」（`PDCA_TERMINAL_PHASES` /
 * `PDCA_TERMINAL_STATUSES`）；前端此前只看 phase ⇒ `phase=execute, status=abort`
 * 的历史任务被误判为“进行中”（验收实测）。本表即前端唯一终态词汇来源。
 */
export const PROJECT_PDCA_TERMINAL_LABEL_KEY: Record<string, string> = {
  completed: "projects.pdcaTerminalCompleted",
  abort: "projects.pdcaTerminalAbort",
  failed: "projects.pdcaTerminalFailed",
};

const PROJECT_PDCA_TERMINAL_VALUES = new Set(
  Object.keys(PROJECT_PDCA_TERMINAL_LABEL_KEY),
);

/** 任务是否终态：phase 或 status 任一命中终态词汇 */
export function isTerminalProjectPdcaTask(task: {
  phase?: string;
  status?: string;
}): boolean {
  return (
    (task.phase ? PROJECT_PDCA_TERMINAL_VALUES.has(task.phase) : false) ||
    (task.status ? PROJECT_PDCA_TERMINAL_VALUES.has(task.status) : false)
  );
}

/** 主链 taskId 形如 `pdca_<base36>`；阶段子任务追加 `_<phase>` 后缀 */
export function isRootPdcaTaskId(taskId: string): boolean {
  return taskId.startsWith("pdca_") && taskId.split("_").length === 2;
}

/**
 * 归并到主链：
 * - 主链 id 原样返回；
 * - 子阶段 `pdca_<root>_<phase>` 去掉最后一段；
 * - 非 `pdca_` 前缀返回 null。
 */
export function toRootPdcaTaskId(taskId: string): string | null {
  const parts = taskId.split("_");
  if (parts[0] !== "pdca" || parts.length < 2) return null;
  if (parts.length === 2) return taskId;
  return `${parts[0]}_${parts[1]}`;
}

export interface ActiveRootPdcaTask {
  taskId: string;
  sessionId?: string;
}

/**
 * 选出进行中的主链编排（同一主链只计一次）。
 *
 * @param isTerminal 终态判定由调用方注入，避免在 utils 复制状态词汇表。
 */
export function selectActiveRootPdcaTasks(
  tasks: readonly PdcaTaskLike[],
  isTerminal: (task: PdcaTaskLike) => boolean,
): ActiveRootPdcaTask[] {
  const seen = new Set<string>();
  const result: ActiveRootPdcaTask[] = [];
  for (const task of tasks) {
    if (!task.taskId || isTerminal(task)) continue;
    const root = toRootPdcaTaskId(task.taskId);
    if (!root || seen.has(root)) continue;
    seen.add(root);
    result.push({ taskId: root, sessionId: task.sessionId });
  }
  return result;
}

/** 准入结果 */
export type ProjectPdcaGate =
  | { kind: "allow" }
  | { kind: "jump"; task: ActiveRootPdcaTask }
  | { kind: "blocked_unknown" };

/**
 * 项目级准入：
 * - 查询失败 ⇒ `blocked_unknown`（fail-closed，绝不当作“没有活跃编排”）；
 * - 有进行中主链 ⇒ `jump`（不新建）；
 * - 其余 ⇒ `allow`。
 */
export function assessProjectPdcaGate(input: {
  listOk: boolean;
  tasks: readonly PdcaTaskLike[];
  isTerminal: (task: PdcaTaskLike) => boolean;
}): ProjectPdcaGate {
  if (!input.listOk) return { kind: "blocked_unknown" };
  const active = selectActiveRootPdcaTasks(input.tasks, input.isTerminal);
  if (active.length > 0) return { kind: "jump", task: active[0] };
  return { kind: "allow" };
}

/** 会话绑定结果 */
export type ProjectPdcaSessionResolution =
  | { kind: "use"; sessionId: string }
  | { kind: "switch"; sessionId: string }
  | { kind: "create" }
  | { kind: "denied"; reason: "session-streaming" | "foreign-session" };

/**
 * 会话绑定解析：
 * - 当前会话属于本项目且目标会话空闲 ⇒ `use`；
 * - 当前会话不属于本项目 ⇒ `switch`（项目内最近活跃会话）；
 * - 项目内无会话 ⇒ `create`；
 * - 目标会话流式/暂停流 ⇒ `blocked`。
 */
export function resolveProjectPdcaSession(input: {
  projectId: string;
  currentSessionId: string | null;
  sessions: readonly PdcaSessionLike[];
  streamingSessionIds: ReadonlySet<string>;
}): ProjectPdcaSessionResolution {
  const projectSessions = input.sessions.filter((session) =>
    sessionBelongsToProject(session, input.projectId),
  );
  if (projectSessions.length === 0) return { kind: "create" };

  const current = input.currentSessionId
    ? projectSessions.find((session) => session.id === input.currentSessionId)
    : undefined;
  const target =
    current ??
    [...projectSessions].sort(
      (a, b) =>
        (Date.parse(b.updatedAt ?? "") || 0) -
          (Date.parse(a.updatedAt ?? "") || 0) ||
        a.id.localeCompare(b.id),
    )[0];

  if (!target) return { kind: "denied", reason: "foreign-session" };
  if (input.streamingSessionIds.has(target.id)) {
    return { kind: "denied", reason: "session-streaming" };
  }
  return current
    ? { kind: "use", sessionId: target.id }
    : { kind: "switch", sessionId: target.id };
}
