/**
 * 计划/PDCA/看板 API 服务
 * 对应后端 LocalHTTPService 中的 Plans & Flows / PDCA / Kanban 处理器
 */
import { httpLegacy as http } from "./httpClient";
import { ENDPOINTS } from "./endpoints";
import { isRootPdcaTaskId } from "../utils/projectPdca";
import { handleClientError } from "../utils/handleError";

/* ========== 计划管理 ========== */

export interface Plan {
  id: string;
  description: string;
  status: "pending" | "running" | "completed" | "failed" | "aborted";
  /** 2026-11-13：计划正在等待用户审批（status 仍为 running；见后端 Plan.paused） */
  paused?: boolean;
  /**
   * G5-D4（2026-11-18）：**验收子态**（镜像后端 `Plan.acceptance`）。
   * `pending` = 已执行、目标门未决 ⇒ 任务卡显示「待验收」而不是"执行中"；
   * 缺省 = 旧数据/已验收（视作 accepted）。
   */
  acceptance?: "pending" | "accepted" | "rejected";
  steps: PlanStep[];
  createdAt?: number;
}

export interface PlanStep {
  id: string;
  description: string;
  status: string;
  acceptanceCriteria?: string;
  retryCount: number;
  maxRetries: number;
  result?: string;
  error?: string;
  /** P2（08-09）：前置依赖步骤 ID */
  dependsOn?: string[];
}

// ─── DAG 可视化（P2，08-09） ──────────────────────────

export interface DAGNode {
  id: string;
  description: string;
  status: "pending" | "running" | "completed" | "failed" | "blocked";
  dependsOn?: string[];
}

export interface DAGEdge {
  from: string;
  to: string;
}

export interface DAGData {
  planId: string;
  nodes: DAGNode[];
  edges: DAGEdge[];
}

export interface CreatePlanInput {
  goal: string;
  steps?: string[];
  /** 所属工作空间（项目）ID，用于项目编排面板隔离 */
  workspaceId?: string;
}

/** 计划列表 API 响应（可能直接返回数组，或包裹在 data 字段中） */
interface PlanListResponse {
  data?: Plan[];
}

export const planService = {
  /** 获取计划列表；传入 workspaceId 时按项目过滤 */
  list: async (workspaceId?: string): Promise<Plan[]> => {
    const res = await http.get<Plan[] | PlanListResponse>(
      ENDPOINTS.plans.base,
      workspaceId ? { params: { workspaceId } } : undefined,
    );
    if (Array.isArray(res)) return res;
    if (res && Array.isArray(res.data)) return res.data;
    return [];
  },

  /** 获取单个计划详情（失败仍返回 `null`，但**不再静默**：已上报，见 P5 §4） */
  get: async (id: string): Promise<Plan | null> => {
    try {
      // 后端 handleGetPlan 返回 { plan, progress } 包裹结构（此前未解包，
      // 类型断言掩盖导致返回值无 id/steps，刷新恢复等消费方拿不到真实 Plan）
      const res = await http.get<{ plan: Plan; progress?: unknown }>(
        ENDPOINTS.plans.byIdEncoded(id),
      );
      return res?.plan ?? null;
    } catch (e) {
      handleClientError(e, { module: "services:plan", action: "get" });
      return null;
    }
  },

  /** 创建计划 */
  create: async (input: CreatePlanInput): Promise<Plan | null> => {
    try {
      const res = await http.post<Plan>(ENDPOINTS.plans.base, input);
      return res ?? (null as Plan | null);
    } catch (e) {
      handleClientError(e, { module: "services:plan", action: "create" });
      return null;
    }
  },

  /** 执行计划 */
  execute: async (id: string): Promise<boolean> => {
    try {
      await http.post(ENDPOINTS.plans.execute(id), {});
      return true;
    } catch (e) {
      handleClientError(e, { module: "services:plan", action: "execute" });
      return false;
    }
  },

  /** 中止计划 */
  abort: async (id: string): Promise<boolean> => {
    try {
      await http.post(ENDPOINTS.plans.abort(id), {});
      return true;
    } catch (e) {
      handleClientError(e, { module: "services:plan", action: "abort" });
      return false;
    }
  },

  /** P2（08-09）：获取计划的 DAG 结构 */
  getDAG: async (id: string): Promise<DAGData | null> => {
    try {
      const res = await http.get<DAGData>(ENDPOINTS.plans.dag(id));
      return res ?? (null as DAGData | null);
    } catch (e) {
      handleClientError(e, { module: "services:plan", action: "getDAG" });
      return null;
    }
  },
};

/* ========== PDCA 管理 ========== */

/** 阶段链的单阶段摘要（后端 checkpoint **原样透出**；存在 `approvalInboxId` = 该阶段有审批门卡） */
export interface PdcaStageSummary {
  id: string;
  status: string;
  approvalInboxId?: string;
  [key: string]: unknown;
}

export interface PdcaStatus {
  taskId: string;
  planId: string;
  phase: string;
  /** 2026-12-03（Agent 治理 P2-3）：当前阶段对应的 PDCA 角色 ID */
  roleId?: string;
  description: string;
  plan?: Plan;
  /** P2-F：阶段链进度（无 `plan` 时展示；仅 checkpoint 回退路径返回） */
  stages?: PdcaStageSummary[];
  /** P2-F：当前阶段 id（与 `stages[].id` 对应） */
  currentStage?: string;
  progress?: {
    total: number;
    pending: number;
    running: number;
    completed: number;
    failed: number;
    cancelled: number;
    percent: number;
  };
  /** 1-5 P1/P2：checkpoint 回退字段（1-5 P1 list / P2 status 契约） */
  status?: string;
  source?: "checkpoint";
  workspaceId?: string;
  projectId?: string;
  sessionId?: string;
  workItemId?: string;
  /**
   * 2026-11-09（Q2）：任务**实际生效**的工作区（后端取执行侧 `isolation.workspace`）。
   * 仅内存路径返回；重启后的检查点回退读模型没有该字段 ⇒ 调用方需判空。
   */
  workspace?: string;
  /** 列表摘要：最近活动时间（后端按此倒序，见 `POST /v1/pdca/list`） */
  updatedAt?: string;
  /** 生命周期事件（含 2026-12-03 新增的 `roleId` 归因） */
  lifecycle?: Array<{
    phase: string;
    status: string;
    timestamp: number;
    detail?: string;
    roleId?: string;
  }>;
}

/** 列表返回（摘要 + 分页元信息；2026-11-08 起后端不再返回全量完整状态） */
export interface PdcaListResult {
  items: PdcaStatus[];
  total: number;
  limit: number;
  offset: number;
}

/** 启动结果（P0-2：结构化，失败原因不再被吞） */
export type PdcaStartResult =
  | { ok: true; taskId: string }
  | { ok: false; error: string };

/**
 * 从列表里挑**主链** taskId（批次 15 / P2-D 收尾）。
 *
 * 主链形如 `pdca_<base36>`；阶段链的子阶段任务会追加 `_<phase>` 后缀
 * （如 `pdca_mwupjxor_requirement`）—— 子阶段没有步骤快照，`PdcaPipeline` 只能显示空态。
 * 列表按最近活动倒序，子阶段往往更靠前 ⇒ 必须显式挑主链；没有主链时回退首条真实 taskId
 * （**不造假**，宁可显示空态也不编 id）。
 */
export function pickRootTaskId(items: { taskId?: string }[]): string | null {
  for (const it of items) {
    const id = it.taskId;
    if (!id) continue;
    if (isRootPdcaTaskId(id)) return id;
  }
  return items.find((it) => it.taskId)?.taskId ?? null;
}

export const pdcaService = {
  /** 获取 PDCA 列表摘要；传入 projectId 时按项目过滤（1-5 P1，语义对齐后端 projectId 过滤器） */
  list: async (projectId?: string): Promise<PdcaListResult> => {
    try {
      const res = await http.post<PdcaListResult>(
        ENDPOINTS.pdca.list,
        projectId ? { projectId } : {},
      );
      if (res && Array.isArray(res.items)) return res;
      return { items: [], total: 0, limit: 0, offset: 0 };
    } catch (e) {
      // 轮询展示用：失败仍给空列表，但必须**留下上报**，不得把"请求失败"伪装成"没有任务"
      handleClientError(e, { module: "services:pdca", action: "list" });
      return { items: [], total: 0, limit: 0, offset: 0 };
    }
  },

  /**
   * 严格列表查询（P0-2 准入专用）：**不吞错**。
   *
   * 与 `list()` 的区别仅在错误语义：`list()` 为轮询展示做了尽力而为（失败返回空），
   * 而项目级“单活跃”门禁必须能区分“已知为空”和“查询失败”（fail-closed）。
   */
  listStrict: async (
    projectId?: string,
  ): Promise<
    | { ok: true; items: PdcaStatus[]; total: number }
    | { ok: false; error: string }
  > => {
    try {
      const res = await http.post<PdcaListResult>(
        ENDPOINTS.pdca.list,
        projectId ? { projectId } : {},
      );
      if (!res || !Array.isArray(res.items)) {
        return { ok: false, error: "invalid_response" };
      }
      return { ok: true, items: res.items, total: res.total ?? res.items.length };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  },

  /** 获取 PDCA 状态 */
  getStatus: async (id: string): Promise<PdcaStatus | null> => {
    try {
      const res = await http.get<PdcaStatus>(ENDPOINTS.pdca.byIdEncoded(id));
      return res ?? (null as PdcaStatus | null);
    } catch (e) {
      handleClientError(e, { module: "services:pdca", action: "getStatus" });
      return null;
    }
  },

  /**
   * 会话最近一条 PDCA 任务 ID（批次 14 P2-D）。
   *
   * 聊天页刷新后 `orchestrationStore`（内存事件流）为空，消息里的 `pdca_workflow`
   * 卡片仍在 —— 此时「查看详情」需要**真实** taskId 才能显示进度详情。
   * 后端 `/v1/pdca/list` 支持 `sessionId` 过滤，取前若干条后由 `pickRootTaskId`
   * 优先挑主链（子阶段没有步骤快照）。
   * 无任务 / 请求失败 ⇒ `null`（不造假；抽屉退化为仅事件流）。
   */
  latestTaskIdForSession: async (sessionId: string): Promise<string | null> => {
    try {
      const res = await http.post<PdcaListResult>(ENDPOINTS.pdca.list, {
        sessionId,
        limit: 10,
      });
      return pickRootTaskId(Array.isArray(res?.items) ? res.items : []);
    } catch (e) {
      handleClientError(e, {
        module: "services:pdca",
        action: "latestTaskIdForSession",
      });
      return null;
    }
  },

  /**
   * 启动 PDCA（结构化结果）。
   *
   * P0-2：失败不再被吞成 `null` —— 调用方需要区分网络失败 / 后端拒绝 / 无 taskId，
   * 才能在弹窗里保留具体错误（方案 §5.6）。
   */
  start: async (
    description: string,
    sessionId?: string,
    options?: { projectId?: string },
  ): Promise<PdcaStartResult> => {
    try {
      const body: Record<string, unknown> = { description, sessionId };
      if (options?.projectId) body.projectId = options.projectId;
      const res = await http.post<{ taskId?: string; error?: string }>(
        ENDPOINTS.pdca.start,
        body,
      );
      const taskId = res?.taskId;
      if (!taskId) {
        return { ok: false, error: res?.error ?? "missing_task_id" };
      }
      return { ok: true, taskId };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  },
};

/* ========== 看板管理 ========== */

export type KanbanTaskStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "deleted";

export interface KanbanCard {
  id: string;
  title: string;
  description: string;
  columnId: string;
  assignee?: string;
  priority: "high" | "medium" | "low";
  tags: string[];
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
  blockedBy?: string[];
  revision?: number;
  ownerAgentId?: string;
  ownerName?: string;
  writeScopes?: string[];
  teamId?: string;
  deletedAt?: number;
  /** 服务端派生（GET /v1/kanban 经 kanban 工具 list） */
  status?: KanbanTaskStatus;
  ready?: boolean;
  writeScopeWarnings?: string[];
}

export interface KanbanCardInput {
  title: string;
  description?: string;
  columnId?: string;
  assignee?: string;
  priority?: "low" | "medium" | "high";
  tags?: string[];
  blockedBy?: string[];
  writeScopes?: string[];
  teamId?: string;
}

export type KanbanTaskAction = "claim" | "complete" | "release" | "reopen";

export const kanbanService = {
  /** 获取所有看板卡片（含派生状态 / ready / writeScopeWarnings） */
  list: async (): Promise<KanbanCard[]> => {
    const res = await http.get<KanbanCard[] | { data: KanbanCard[] }>(
      ENDPOINTS.kanban.base,
    );
    if (Array.isArray(res)) return res;
    if (res?.data && Array.isArray(res.data)) return res.data;
    return [];
  },

  /** 创建卡片（服务端校验 DAG/列/优先级并返回派生视图） */
  create: async (card: KanbanCardInput): Promise<KanbanCard> => {
    try {
      return await http.post<KanbanCard>(ENDPOINTS.kanban.base, card);
    } catch (e) {
      handleClientError(e, { module: "services:kanban", action: "create" });
      throw e;
    }
  },

  /** 更新卡片（服务端合并旧值并走 CAS） */
  update: async (
    id: string,
    data: Partial<KanbanCard> & { expectedRevision?: number },
  ): Promise<KanbanCard> => {
    try {
      const res = await http.put<{ ok: boolean; card: KanbanCard }>(
        ENDPOINTS.kanban.byIdEncoded(id),
        data,
      );
      return res.card;
    } catch (e) {
      handleClientError(e, { module: "services:kanban", action: "update" });
      throw e;
    }
  },

  /** 删除卡片（墓碑） */
  delete: async (id: string): Promise<boolean> => {
    try {
      await http.delete(ENDPOINTS.kanban.byIdEncoded(id));
      return true;
    } catch (e) {
      handleClientError(e, { module: "services:kanban", action: "delete" });
      throw e;
    }
  },

  /** 移动卡片到其他列 */
  move: async (id: string, columnId: string): Promise<void> => {
    try {
      await http.put(ENDPOINTS.kanban.move(id), {
        columnId,
      });
    } catch (e) {
      handleClientError(e, { module: "services:kanban", action: "move" });
      throw e;
    }
  },

  /** 团队任务板动作：认领 / 完成 / 释放 / 重开（带 expectedRevision） */
  act: async (
    id: string,
    action: KanbanTaskAction,
    expectedRevision?: number,
  ): Promise<KanbanCard> => {
    try {
      const res = await http.post<{ ok: boolean; card: KanbanCard }>(
        ENDPOINTS.kanban.action(id, action),
        expectedRevision !== undefined ? { expectedRevision } : {},
      );
      return res.card;
    } catch (e) {
      handleClientError(e, { module: "services:kanban", action });
      throw e;
    }
  },
};

/** 研究模式（P0-3，2026-09-06）：显式启动候选生成 + 对抗评审编排（异步，fire-and-forget） */
export const researchService = {
  start: async (
    description: string,
    sessionId?: string,
  ): Promise<string | null> => {
    try {
      const res = await http.post<{ taskId: string }>(
        ENDPOINTS.research.start,
        {
          description,
          sessionId,
        },
      );
      return (res as { taskId?: string } | null)?.taskId ?? null;
    } catch (e) {
      handleClientError(e, { module: "services:research", action: "start" });
      return null;
    }
  },
  /**
   * 中止该会话进行中的研究编排（2026-12-02）。
   *
   * 返回：`true` = 已中止；`false` = 当前没有进行中的任务（后端幂等）；`null` = 请求失败。
   */
  stop: async (sessionId: string): Promise<boolean | null> => {
    try {
      const res = await http.post<{ stopped?: boolean }>(
        ENDPOINTS.research.stop,
        { sessionId },
      );
      return (res as { stopped?: boolean } | null)?.stopped === true;
    } catch (e) {
      handleClientError(e, { module: "services:research", action: "stop" });
      return null;
    }
  },
  /**
   * 查询该会话是否有进行中的研究编排（2026-12-02）。
   *
   * 用途：页面刷新后内存事件流为空，仍要能恢复「进行中」判据（否则停止入口消失）。
   * 返回 `null` = 请求失败（调用方不得据此伪造任何状态）。
   */
  status: async (
    sessionId: string,
  ): Promise<{ running: boolean; taskId?: string } | null> => {
    try {
      const res = await http.get<{ running?: boolean; taskId?: string }>(
        ENDPOINTS.research.status(sessionId),
      );
      if (!res) return null;
      return { running: res.running === true, taskId: res.taskId };
    } catch (e) {
      handleClientError(e, { module: "services:research", action: "status" });
      return null;
    }
  },
};

/* ========== 编排模式（PC-6，2026-10-07） ========== */

/**
 * 编排模式目录项（后端 `GET /v1/patterns`）
 *
 * 结构镜像后端 `runtime/api/queryOpsPorts.OrchestrationPatternDto`
 * （源头 = `query/patternAssembler.PatternCatalogEntry`）。
 */
export interface OrchestrationPattern {
  name: string;
  displayName: string;
  /** 适用场景（人类可读） */
  when: string;
  roles: string[];
  /** 角色 → 承担方绑定 */
  bindings: { role: string; providers: string[] }[];
  assembler: string;
  /** `ready` 已接线可执行 / `unavailable` 未接线（`reason` 说明） */
  status: "ready" | "unavailable";
  route?: string;
  reason?: string;
  /**
   * 触发可达性（2026-10-07）：选择层是否会产出本模式（与 `status` **正交**）。
   * `status === "ready" && !reachable` = 「接线已就位但当前**不可达**」。
   */
  reachable: boolean;
  /** 无触发面原因（仅 `reachable === false`） */
  unreachableReason?: string;
  /**
   * 能力由**既有链独立驱动**时的承接方（2026-11-03；与 `status` **正交**）。
   *
   * `chat_fast_path` = PDL 由 ChatManager 快速路径驱动；`orch_engine` = 任务级依赖图分治由
   * OrchEngine 承接 ⇒ 面板显示「由既有链驱动」，不读作「未接线（=没实现）」。
   */
  drivenBy?: "chat_fast_path" | "orch_engine";
  /** 命中后仍需开启的功能开关（仅出现在有门控的模式上） */
  featureGate?: { flag: string; enabled: boolean };
}

/** 模式目录静态快照的落盘结果（`POST /v1/patterns/export`） */
export interface PatternCatalogSnapshotResult {
  /** 落盘绝对路径（供 UI 回显） */
  path: string;
  entryCount: number;
}

export const patternService = {
  /**
   * 列出全部编排模式及其装配状态 + 触发可达性（只读；无参数）
   *
   * `unavailable` 为**如实标注**（无运行时 / 无触发场景 / 运行时由别处驱动），非缺漏；
   * `reachable: false` 为**如实标注**（选择层无触发规则），亦非缺漏。
   * 失败时向调用方抛出，由 UI 呈现错误（不静默当成"空列表"）。
   */
  async list(): Promise<OrchestrationPattern[]> {
    const res = await http.get<{ patterns: OrchestrationPattern[] }>(
      ENDPOINTS.patterns.base,
    );
    return (
      (res as { patterns?: OrchestrationPattern[] } | null)?.patterns ?? []
    );
  },

  /**
   * 导出**静态目录快照**到后端磁盘（`~/.pyapp/data/reports/pattern_catalog.json`）。
   *
   * POST（有写盘副作用）；返回落盘**绝对路径**供 UI 回显。失败时抛出（不静默）。
   */
  async exportSnapshot(): Promise<PatternCatalogSnapshotResult> {
    return http.post<PatternCatalogSnapshotResult>(ENDPOINTS.patterns.export);
  },
};
