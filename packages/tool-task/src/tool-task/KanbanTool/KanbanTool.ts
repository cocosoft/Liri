/**
 * KanbanTool — `kanban`（Q-18 处置：`rewrite` 后接线，2026-10-23）
 * Phase 2 Task 2-1（2026-12-26）：扩为**团队共享任务板**（状态派生 / DAG 依赖 / CAS /
 * 认领-完成-释放-重开 / 墓碑软删除），仍复用 `kanban_cards` 单表与 `getTaskOpsPort()`，
 * 不新建第二套存储或第二套并发语义。
 *
 * **数据源**：`getRuntimeCoreApi().getTaskOpsPort()` —— 与 `GET/POST/PUT/DELETE /v1/kanban`
 * 以及客户端 `kanbanService` **同一张 `kanban_cards` 表**（`SqliteTaskStore`）。
 *
 * **列**：由客户端 `TaskBoardPage`（`/task-board`）定义（`backlog` / `todo` / `in_progress` / `done`）；
 * 未提供 `columnId` ⇒ `todo`（与 HTTP 建卡默认值一致）。
 * **状态**：不另存第二事实源，由 `deletedAt` + `columnId` 派生
 * （`pending` / `in_progress` / `completed` / `deleted`），见 `kanbanBoard.ts`。
 */
import { randomUUID } from "node:crypto";
import { TOOL_NAME_CONSTANTS } from "@openliri/infra/constants";
import { BaseTool } from "@openliri/tool-base";
import type {
  ToolResult,
  ToolUseContext,
  ToolParam,
} from "@openliri/infra/utils/toolContract";
import { getRuntimeCoreApi } from "@openliri/service/runtime/api/coreApiProvider";
import { getLogger } from "@openliri/infra/monitoring";

import {
  areBlockersCompleted,
  deriveTeamTaskStatus,
  isTeamTaskStatus,
  normalizeBoardScope,
  projectBoardCard,
  TEAM_TASK_STATUS,
  TEAM_TASK_STATUSES,
  validateBlockedBy,
  type TeamTaskStatus,
} from "./kanbanBoard";

const logger = getLogger("tools:KanbanTool:KanbanTool");

/** 客户端任务板列（与 `client/src/components/views/TaskBoardPage.tsx` 的 `COLUMNS` 一致） */
export const KANBAN_COLUMNS = [
  "backlog",
  "todo",
  "in_progress",
  "done",
] as const;
export type KanbanColumnId = (typeof KANBAN_COLUMNS)[number];

/** 建卡默认列（与 `kanban-handlers.ts` 的 `columnId || 'todo'` 一致） */
export const DEFAULT_KANBAN_COLUMN: KanbanColumnId = "todo";

/** 卡片优先级（客户端 `PRI` 映射只认这三档） */
export const CARD_PRIORITIES = ["low", "medium", "high"] as const;
export type CardPriority = (typeof CARD_PRIORITIES)[number];

/** `kanban_cards` 一行的投影（`SqliteTaskStore.loadKanbanCards()` 的返回形状） */
export interface KanbanCard {
  id: string;
  title: string;
  description: string;
  columnId: string;
  assignee?: string;
  priority: string;
  tags: string[];
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
  /** 团队任务板字段（Phase 2 Task 2-1） */
  blockedBy?: string[];
  revision?: number;
  ownerAgentId?: string;
  ownerName?: string;
  writeScopes?: string[];
  teamId?: string;
  deletedAt?: number;
}

/** 带派生状态/ready/writeScopeWarnings 的视图 */
export interface KanbanCardView extends KanbanCard {
  blockedBy: string[];
  revision: number;
  writeScopes: string[];
  status: TeamTaskStatus;
  ready: boolean;
  writeScopeWarnings: string[];
}

export type KanbanAction =
  | "list"
  | "get"
  | "create"
  | "update"
  | "move"
  | "delete"
  | "claim"
  | "complete"
  | "release"
  | "reopen";

export interface KanbanInput {
  action: KanbanAction;
  cardId?: string;
  title?: string;
  description?: string;
  columnId?: string;
  priority?: string;
  assignee?: string;
  tags?: string[];
  blockedBy?: string[];
  writeScopes?: string[];
  teamId?: string;
  expectedRevision?: number;
  status?: string;
  owner?: string;
  includeDeleted?: boolean;
  readyOnly?: boolean;
}

/** 单卡写入形状（`saveKanbanCard` / CAS 更新共用） */
export interface KanbanCardWrite {
  id: string;
  title: string;
  description?: string;
  columnId?: string;
  assignee?: string | null;
  priority?: string;
  tags?: string[];
  sortOrder?: number;
  blockedBy?: string[];
  revision?: number;
  ownerAgentId?: string | null;
  ownerName?: string | null;
  writeScopes?: string[];
  teamId?: string | null;
  deletedAt?: number | null;
}

/** 任务数据端口 */
export interface KanbanPort {
  listKanbanCards(options?: { includeDeleted?: boolean }): Promise<unknown>;
  saveKanbanCard(card: KanbanCardWrite): Promise<void>;
  deleteKanbanCard(cardId: string): Promise<void>;
  moveKanbanCard(
    cardId: string,
    columnId: string,
    sortOrder: number,
  ): Promise<void>;
  /** 按期望 revision 原子更新（CAS）；返回是否命中 */
  updateKanbanCardIfRevision?(
    card: KanbanCardWrite,
    expectedRevision: number,
  ): Promise<boolean>;
}

/** 列名校验（fail-closed：非法列 ⇒ 明确报错，不做静默修正） */
export function normalizeColumn(
  value: unknown,
): { ok: true; columnId: KanbanColumnId } | { ok: false; error: string } {
  if (value === undefined || value === null || value === "") {
    return { ok: true, columnId: DEFAULT_KANBAN_COLUMN };
  }
  const raw = String(value);
  if ((KANBAN_COLUMNS as readonly string[]).includes(raw)) {
    return { ok: true, columnId: raw as KanbanColumnId };
  }
  return {
    ok: false,
    error: `非法列 "${raw}"。可用列：${KANBAN_COLUMNS.join(", ")}`,
  };
}

/** 优先级校验（缺省 `medium`） */
export function normalizePriority(
  value: unknown,
): { ok: true; priority: CardPriority } | { ok: false; error: string } {
  if (value === undefined || value === null || value === "") {
    return { ok: true, priority: "medium" };
  }
  const raw = String(value);
  if ((CARD_PRIORITIES as readonly string[]).includes(raw)) {
    return { ok: true, priority: raw as CardPriority };
  }
  return {
    ok: false,
    error: `非法优先级 "${raw}"。可用值：${CARD_PRIORITIES.join(", ")}`,
  };
}

type Identity = { agentId: string; name: string };

type BoardFailure = {
  code: string;
  message: string;
  failureKind?: "not_found";
};

function failResult(
  code: string,
  message: string,
  failureKind: "tool_error" | "not_found" = "tool_error",
): ToolResult {
  return {
    success: false,
    failureKind,
    error: `${code}: ${message}`,
    metadata: { code },
  };
}

function resolveCallerIdentity(context?: ToolUseContext): Identity | null {
  const agentId = context?.agentId?.trim() || context?.sessionId?.trim();
  if (!agentId) return null;
  const name = context?.agentType?.trim() || agentId;
  return { agentId, name };
}

function parseStringArray(
  value: unknown,
  field: string,
): { ok: true; value: string[] } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, value: [] };
  if (!Array.isArray(value)) {
    return { ok: false, error: `${field} 必须是字符串数组` };
  }
  if (!value.every((item) => typeof item === "string")) {
    return { ok: false, error: `${field} 必须全部是字符串` };
  }
  return { ok: true, value: value.map((item) => (item as string).trim()) };
}

function parseOptionalStringArray(
  value: unknown,
  field: string,
):
  | { ok: true; provided: false }
  | { ok: true; provided: true; value: string[] }
  | { ok: false; error: string } {
  if (value === undefined) return { ok: true, provided: false };
  const parsed = parseStringArray(value, field);
  if (!parsed.ok) return parsed;
  return { ok: true, provided: true, value: parsed.value };
}

function normalizeCard(card: KanbanCard): KanbanCardView {
  const blockedBy = Array.isArray(card.blockedBy) ? [...card.blockedBy] : [];
  const writeScopes = Array.isArray(card.writeScopes)
    ? card.writeScopes.map((scope) => normalizeBoardScope(scope))
    : [];
  const revision =
    typeof card.revision === "number" && Number.isFinite(card.revision)
      ? card.revision
      : 1;
  return {
    ...card,
    blockedBy,
    writeScopes,
    revision,
    status: deriveTeamTaskStatus(card),
    ready: false,
    writeScopeWarnings: [],
  };
}

function toView(
  card: KanbanCard,
  allCards: readonly KanbanCard[],
): KanbanCardView {
  const normalized = normalizeCard(card);
  const projection = projectBoardCard(
    normalized,
    allCards.map((item) => normalizeCard(item)),
  );
  return { ...normalized, ...projection };
}

function ownershipFailure(
  card: KanbanCardView,
  caller: Identity | null,
): BoardFailure | null {
  if (card.ownerAgentId) {
    if (!caller) {
      return {
        code: "TEAM_TASK_IDENTITY_REQUIRED",
        message: `任务 ${card.id} 已有认领者，需要调用者身份（agentId 或 sessionId）`,
      };
    }
    if (card.ownerAgentId !== caller.agentId) {
      return {
        code: "TEAM_TASK_NOT_OWNER",
        message: `任务 ${card.id} 属于 ${card.ownerAgentId}，当前调用者 ${caller.agentId} 无权修改`,
      };
    }
    return null;
  }
  if (card.teamId && !caller) {
    return {
      code: "TEAM_TASK_IDENTITY_REQUIRED",
      message: `团队任务 ${card.id} 需要调用者身份（agentId 或 sessionId）`,
    };
  }
  return null;
}

export class KanbanTool extends BaseTool {
  name = TOOL_NAME_CONSTANTS.kanban;

  /**
   * 测试注入端口（缺省走 `getRuntimeCoreApi().getTaskOpsPort()`）。
   * 生产恒为 `undefined` ⇒ 行为与不注入完全一致。
   */
  constructor(private readonly portOverride?: KanbanPort) {
    super();
  }

  description =
    "Manage team Kanban tasks persisted in the local SQLite kanban_cards table (shared with the Kanban UI). Actions: list / get / create / update / move / delete (tombstone) / claim / complete / release / reopen. Columns: backlog, todo, in_progress, done. Supports blockedBy DAG dependencies, ready derivation, expectedRevision CAS, owner claim/release/reopen, writeScopes hints. Claim/complete/release/reopen require caller identity.";

  params: ToolParam[] = [
    {
      name: "action",
      type: "string",
      enum: [
        "list",
        "get",
        "create",
        "update",
        "move",
        "delete",
        "claim",
        "complete",
        "release",
        "reopen",
      ],
      description:
        "Action: list (filters: columnId/status/owner/teamId/readyOnly/includeDeleted), get, create (title required), update (cardId + fields + optional expectedRevision CAS), move, delete (tombstone), claim (ready task → in_progress owned), complete, release, reopen",
      required: true,
    },
    {
      name: "cardId",
      type: "string",
      description:
        "Card ID (required for get/update/move/delete/claim/complete/release/reopen)",
      required: false,
    },
    {
      name: "title",
      type: "string",
      description: "Card title (required for create)",
      required: false,
    },
    {
      name: "description",
      type: "string",
      description: "Card description",
      required: false,
    },
    {
      name: "columnId",
      type: "string",
      enum: [...KANBAN_COLUMNS],
      description:
        "Column: backlog / todo / in_progress / done (default todo; required for move)",
      required: false,
    },
    {
      name: "priority",
      type: "string",
      enum: [...CARD_PRIORITIES],
      description: "Card priority: low / medium / high (default medium)",
      required: false,
    },
    {
      name: "assignee",
      type: "string",
      description: "Card assignee",
      required: false,
    },
    {
      name: "tags",
      type: "array",
      description: "Card tags",
      required: false,
    },
    {
      name: "blockedBy",
      type: "array",
      description: "Dependency task ids（必须是已存在且不形成环的活动任务）",
      required: false,
    },
    {
      name: "writeScopes",
      type: "array",
      description: "工作区相对路径提示（仅用于 writeScopeWarnings，不阻断）",
      required: false,
    },
    {
      name: "teamId",
      type: "string",
      description: "团队归属 id（写操作需调用者身份）",
      required: false,
    },
    {
      name: "expectedRevision",
      type: "number",
      description: "乐观并发版本（update/claim/complete/release/reopen 可带）",
      required: false,
    },
    {
      name: "status",
      type: "string",
      enum: [...TEAM_TASK_STATUSES],
      description: "list 状态过滤（派生值）",
      required: false,
    },
    {
      name: "owner",
      type: "string",
      description: "list 按 ownerAgentId 过滤",
      required: false,
    },
    {
      name: "includeDeleted",
      type: "boolean",
      description: "list/get 是否包含墓碑（默认 false）",
      required: false,
    },
    {
      name: "readyOnly",
      type: "boolean",
      description: "list 只返回 ready=true 的 pending 任务",
      required: false,
    },
  ];

  /** U-03：模型可见出参结构 */
  override readonly outputJsonSchema = {
    type: "object",
    properties: {
      action: { type: "string" },
      cards: { type: "array", items: { type: "object" } },
      total: { type: "number" },
      card: { type: "object" },
      cardId: { type: "string" },
      columnId: { type: "string" },
      status: { type: "string" },
      ready: { type: "boolean" },
      revision: { type: "number" },
    },
  };

  async execute(
    input: Record<string, unknown>,
    context: ToolUseContext,
  ): Promise<ToolResult> {
    const params = input as unknown as KanbanInput;
    if (!params.action || typeof params.action !== "string") {
      return {
        failureKind: "tool_error",
        success: false,
        error: "action is required and must be a string",
      };
    }

    try {
      const core = getRuntimeCoreApi();
      if (!this.portOverride && !core?.getTaskOpsPort) {
        throw new Error("CoreAPI 组合根未注册 getTaskOpsPort 端口");
      }
      const port =
        this.portOverride ??
        ((await core!.getTaskOpsPort!()) as unknown as KanbanPort);
      switch (params.action) {
        case "list":
          return await this.list(port, params);
        case "get":
          return await this.get(port, params);
        case "create":
          return await this.create(port, params);
        case "update":
          return await this.update(port, params, context);
        case "move":
          return await this.move(port, params, context);
        case "delete":
          return await this.remove(port, params, context);
        case "claim":
          return await this.claim(port, params, context);
        case "complete":
          return await this.complete(port, params, context);
        case "release":
          return await this.release(port, params, context);
        case "reopen":
          return await this.reopen(port, params, context);
        default:
          return {
            failureKind: "tool_error",
            success: false,
            error: `Invalid action "${String(params.action)}". Must be one of: list, get, create, update, move, delete, claim, complete, release, reopen`,
          };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error("kanban 执行失败", {
        action: params.action,
        error: message,
      });
      return {
        success: false,
        failureKind: "tool_error",
        error: `Kanban tool failed: ${message}`,
      };
    }
  }

  /** 读取全部卡片（含墓碑 ⇒ 由调用方按 includeDeleted 过滤） */
  private async loadAllCards(port: KanbanPort): Promise<KanbanCard[]> {
    const rows = (await port.listKanbanCards({
      includeDeleted: true,
    })) as KanbanCard[];
    return Array.isArray(rows) ? rows : [];
  }

  private async persistCas(
    port: KanbanPort,
    card: KanbanCardWrite,
    expectedRevision: number,
  ): Promise<boolean> {
    if (port.updateKanbanCardIfRevision) {
      return await port.updateKanbanCardIfRevision(card, expectedRevision);
    }
    await port.saveKanbanCard(card);
    return true;
  }

  private toWriteCard(card: KanbanCardView): KanbanCardWrite {
    return {
      id: card.id,
      title: card.title,
      description: card.description,
      columnId: card.columnId,
      assignee: card.assignee ?? null,
      priority: card.priority,
      tags: card.tags,
      sortOrder: card.sortOrder,
      blockedBy: card.blockedBy,
      revision: card.revision,
      ownerAgentId: card.ownerAgentId ?? null,
      ownerName: card.ownerName ?? null,
      writeScopes: card.writeScopes,
      teamId: card.teamId ?? null,
      deletedAt: card.deletedAt ?? null,
    };
  }

  private async list(
    port: KanbanPort,
    params: KanbanInput,
  ): Promise<ToolResult> {
    if (params.status !== undefined && !isTeamTaskStatus(params.status)) {
      return failResult(
        "TEAM_TASK_INVALID_STATUS",
        `非法状态 "${String(params.status)}"。可用状态：pending, in_progress, completed, deleted`,
      );
    }
    const all = await this.loadAllCards(port);
    const normalizedAll = all.map((card) => normalizeCard(card));
    const visible =
      params.includeDeleted === true
        ? normalizedAll
        : normalizedAll.filter((card) => card.deletedAt === undefined);
    let filtered = visible.map((card) => ({
      ...card,
      ...projectBoardCard(card, normalizedAll),
    }));
    if (params.columnId !== undefined) {
      filtered = filtered.filter(
        (card) => card.columnId === String(params.columnId),
      );
    }
    if (params.status !== undefined) {
      filtered = filtered.filter((card) => card.status === params.status);
    }
    if (params.owner !== undefined) {
      filtered = filtered.filter(
        (card) => card.ownerAgentId === String(params.owner),
      );
    }
    if (params.teamId !== undefined) {
      filtered = filtered.filter(
        (card) => card.teamId === String(params.teamId),
      );
    }
    if (params.readyOnly === true) {
      filtered = filtered.filter((card) => card.ready);
    }

    return {
      success: true,
      data: { action: "list", cards: filtered, total: filtered.length },
      output:
        filtered.length === 0
          ? "No kanban cards found."
          : `Kanban cards: ${filtered.length}\n${filtered
              .map(
                (c) =>
                  `  - [${c.status}${c.ready ? ", ready" : ""}] ${c.title} (${c.id}, ${c.priority}, r${c.revision})`,
              )
              .join("\n")}`,
    };
  }

  private async get(
    port: KanbanPort,
    params: KanbanInput,
  ): Promise<ToolResult> {
    if (!params.cardId) {
      return failResult(
        "TEAM_TASK_INVALID_INPUT",
        "cardId is required for get",
      );
    }
    const all = await this.loadAllCards(port);
    const target = all.find((card) => card.id === params.cardId);
    if (!target) {
      return failResult(
        "TEAM_TASK_NOT_FOUND",
        `Card "${params.cardId}" not found`,
        "not_found",
      );
    }
    if (target.deletedAt !== undefined && params.includeDeleted !== true) {
      return failResult(
        "TEAM_TASK_NOT_FOUND",
        `Card "${params.cardId}" is deleted`,
        "not_found",
      );
    }
    const view = toView(target, all);
    return {
      success: true,
      data: { action: "get", card: view },
      output: `Card "${view.title}" (${view.id}) status=${view.status} ready=${view.ready} r${view.revision}`,
    };
  }

  private async create(
    port: KanbanPort,
    params: KanbanInput,
  ): Promise<ToolResult> {
    const title = typeof params.title === "string" ? params.title.trim() : "";
    if (!title) {
      return failResult(
        "TEAM_TASK_INVALID_INPUT",
        "title is required for create",
      );
    }

    const column = normalizeColumn(params.columnId);
    if (!column.ok) {
      return failResult("TEAM_TASK_INVALID_INPUT", column.error);
    }
    const priority = normalizePriority(params.priority);
    if (!priority.ok) {
      return failResult("TEAM_TASK_INVALID_INPUT", priority.error);
    }
    const blockedBy = parseStringArray(params.blockedBy, "blockedBy");
    if (!blockedBy.ok) {
      return failResult("TEAM_TASK_INVALID_INPUT", blockedBy.error);
    }
    const writeScopes = parseStringArray(params.writeScopes, "writeScopes");
    if (!writeScopes.ok) {
      return failResult("TEAM_TASK_INVALID_INPUT", writeScopes.error);
    }
    let teamId: string | undefined;
    if (params.teamId !== undefined) {
      if (typeof params.teamId !== "string" || params.teamId.trim() === "") {
        return failResult(
          "TEAM_TASK_INVALID_INPUT",
          "teamId must be a non-empty string",
        );
      }
      teamId = params.teamId.trim();
    }

    const existing = await this.loadAllCards(port);
    const id = `kb_${randomUUID()}`;
    const depError = validateBlockedBy(id, blockedBy.value, existing);
    if (depError) {
      return failResult("TEAM_TASK_DEPENDENCY_INVALID", depError);
    }

    const now = Date.now();
    const card: KanbanCard = {
      id,
      title,
      description: params.description ?? "",
      columnId: column.columnId,
      ...(params.assignee ? { assignee: params.assignee } : {}),
      priority: priority.priority,
      tags: Array.isArray(params.tags) ? params.tags.map(String) : [],
      sortOrder: now,
      createdAt: now,
      updatedAt: now,
      blockedBy: blockedBy.value,
      revision: 1,
      writeScopes: writeScopes.value,
      ...(teamId ? { teamId } : {}),
    };

    await port.saveKanbanCard(card);
    logger.info("kanban:create", {
      cardId: card.id,
      columnId: card.columnId,
      blockedBy: card.blockedBy,
      teamId,
    });
    return {
      success: true,
      data: {
        action: "create",
        cardId: card.id,
        columnId: card.columnId,
        card: toView(card, [...existing, card]),
      },
      output: `Card "${card.title}" created in "${card.columnId}" (ID: ${card.id}).`,
    };
  }

  private async update(
    port: KanbanPort,
    params: KanbanInput,
    context: ToolUseContext,
  ): Promise<ToolResult> {
    if (!params.cardId) {
      return failResult(
        "TEAM_TASK_INVALID_INPUT",
        "cardId is required for update",
      );
    }
    const all = await this.loadAllCards(port);
    const existingRaw = all.find(
      (card) => card.id === params.cardId && card.deletedAt === undefined,
    );
    if (!existingRaw) {
      return failResult(
        "TEAM_TASK_NOT_FOUND",
        `Card "${params.cardId}" not found`,
        "not_found",
      );
    }
    const existing = normalizeCard(existingRaw);
    const caller = resolveCallerIdentity(context);
    const denied = ownershipFailure(existing, caller);
    if (denied) return failResult(denied.code, denied.message);

    if (params.columnId !== undefined) {
      const column = normalizeColumn(params.columnId);
      if (!column.ok) {
        return failResult("TEAM_TASK_INVALID_INPUT", column.error);
      }
    }
    if (params.priority !== undefined) {
      const priority = normalizePriority(params.priority);
      if (!priority.ok) {
        return failResult("TEAM_TASK_INVALID_INPUT", priority.error);
      }
    }
    const blockedBy = parseOptionalStringArray(params.blockedBy, "blockedBy");
    if (!blockedBy.ok) {
      return failResult("TEAM_TASK_INVALID_INPUT", blockedBy.error);
    }
    const writeScopes = parseOptionalStringArray(
      params.writeScopes,
      "writeScopes",
    );
    if (!writeScopes.ok) {
      return failResult("TEAM_TASK_INVALID_INPUT", writeScopes.error);
    }
    let teamId = existing.teamId;
    if (params.teamId !== undefined) {
      if (typeof params.teamId !== "string" || params.teamId.trim() === "") {
        return failResult(
          "TEAM_TASK_INVALID_INPUT",
          "teamId must be a non-empty string",
        );
      }
      teamId = params.teamId.trim();
    }

    const nextBlockedBy = blockedBy.provided
      ? blockedBy.value
      : existing.blockedBy;
    if (blockedBy.provided) {
      const depError = validateBlockedBy(
        existing.id,
        nextBlockedBy,
        all.filter((card) => card.deletedAt === undefined),
      );
      if (depError) {
        return failResult("TEAM_TASK_DEPENDENCY_INVALID", depError);
      }
    }

    if (params.expectedRevision !== undefined) {
      if (
        !Number.isInteger(params.expectedRevision) ||
        params.expectedRevision < 1
      ) {
        return failResult(
          "TEAM_TASK_INVALID_INPUT",
          "expectedRevision must be a positive integer",
        );
      }
      if (params.expectedRevision !== existing.revision) {
        return failResult(
          "TEAM_TASK_STALE_REVISION",
          `revision 失配：期望 ${params.expectedRevision}，实际 ${existing.revision}`,
        );
      }
    }

    const merged: KanbanCardView = {
      ...existing,
      title: params.title?.trim() || existing.title,
      description:
        params.description === undefined
          ? existing.description
          : params.description,
      columnId:
        params.columnId === undefined
          ? existing.columnId
          : String(params.columnId),
      assignee:
        params.assignee === undefined ? existing.assignee : params.assignee,
      priority:
        params.priority === undefined ? existing.priority : params.priority,
      tags: Array.isArray(params.tags)
        ? params.tags.map(String)
        : existing.tags,
      blockedBy: nextBlockedBy,
      writeScopes: writeScopes.provided
        ? writeScopes.value.map((scope) => normalizeBoardScope(scope))
        : existing.writeScopes,
      ...(teamId ? { teamId } : {}),
      revision: existing.revision + 1,
      updatedAt: Date.now(),
    };

    const applied = await this.persistCas(
      port,
      this.toWriteCard(merged),
      existing.revision,
    );
    if (!applied) {
      return failResult(
        "TEAM_TASK_STALE_REVISION",
        "任务已被其他请求修改（CAS 失配）；请先 get 再重试",
      );
    }
    const nextAll = all.map((card) =>
      card.id === merged.id ? (merged as KanbanCard) : card,
    );
    return {
      success: true,
      data: {
        action: "update",
        cardId: merged.id,
        card: toView(merged, nextAll),
      },
      output: `Card "${merged.title}" updated (r${merged.revision}).`,
    };
  }

  private async move(
    port: KanbanPort,
    params: KanbanInput,
    context: ToolUseContext,
  ): Promise<ToolResult> {
    if (!params.cardId || params.columnId === undefined) {
      return failResult(
        "TEAM_TASK_INVALID_INPUT",
        "cardId and columnId are required for move",
      );
    }
    const column = normalizeColumn(params.columnId);
    if (!column.ok) {
      return failResult("TEAM_TASK_INVALID_INPUT", column.error);
    }

    const all = await this.loadAllCards(port);
    const existingRaw = all.find(
      (card) => card.id === params.cardId && card.deletedAt === undefined,
    );
    if (!existingRaw) {
      return failResult(
        "TEAM_TASK_NOT_FOUND",
        `Card "${params.cardId}" not found`,
        "not_found",
      );
    }
    const existing = normalizeCard(existingRaw);
    const denied = ownershipFailure(existing, resolveCallerIdentity(context));
    if (denied) return failResult(denied.code, denied.message);

    await port.moveKanbanCard(params.cardId, column.columnId, Date.now());
    return {
      success: true,
      data: {
        action: "move",
        cardId: params.cardId,
        fromColumn: existing.columnId,
        columnId: column.columnId,
      },
      output: `Card "${existing.title}" moved from "${existing.columnId}" to "${column.columnId}".`,
    };
  }

  private async remove(
    port: KanbanPort,
    params: KanbanInput,
    context: ToolUseContext,
  ): Promise<ToolResult> {
    if (!params.cardId) {
      return failResult(
        "TEAM_TASK_INVALID_INPUT",
        "cardId is required for delete",
      );
    }
    const all = await this.loadAllCards(port);
    const existingRaw = all.find(
      (card) => card.id === params.cardId && card.deletedAt === undefined,
    );
    if (!existingRaw) {
      return failResult(
        "TEAM_TASK_NOT_FOUND",
        `Card "${params.cardId}" not found`,
        "not_found",
      );
    }
    const existing = normalizeCard(existingRaw);
    const denied = ownershipFailure(existing, resolveCallerIdentity(context));
    if (denied) return failResult(denied.code, denied.message);

    await port.deleteKanbanCard(params.cardId);
    return {
      success: true,
      data: { action: "delete", cardId: params.cardId, tombstoned: true },
      output: `Card "${existing.title}" deleted (tombstone).`,
    };
  }

  private async claim(
    port: KanbanPort,
    params: KanbanInput,
    context: ToolUseContext,
  ): Promise<ToolResult> {
    if (!params.cardId) {
      return failResult(
        "TEAM_TASK_INVALID_INPUT",
        "cardId is required for claim",
      );
    }
    const caller = resolveCallerIdentity(context);
    if (!caller) {
      return failResult(
        "TEAM_TASK_IDENTITY_REQUIRED",
        "claim 需要调用者身份（agentId 或 sessionId）",
      );
    }
    const all = await this.loadAllCards(port);
    const existingRaw = all.find(
      (card) => card.id === params.cardId && card.deletedAt === undefined,
    );
    if (!existingRaw) {
      return failResult(
        "TEAM_TASK_NOT_FOUND",
        `Card "${params.cardId}" not found`,
        "not_found",
      );
    }
    const existing = normalizeCard(existingRaw);
    if (existing.status !== TEAM_TASK_STATUS.PENDING) {
      return failResult(
        "TEAM_TASK_INVALID_STATE",
        `任务 ${existing.id} 状态为 ${existing.status}，只有 pending 可认领`,
      );
    }
    if (existing.ownerAgentId && existing.ownerAgentId !== caller.agentId) {
      return failResult(
        "TEAM_TASK_ALREADY_CLAIMED",
        `任务 ${existing.id} 已被 ${existing.ownerAgentId} 认领`,
      );
    }
    if (!areBlockersCompleted(existing, all.map(normalizeCard))) {
      const incomplete = existing.blockedBy.filter((depId) => {
        const blocker = all.find((card) => card.id === depId);
        return (
          !blocker ||
          blocker.deletedAt !== undefined ||
          blocker.columnId !== "done"
        );
      });
      return failResult(
        "TEAM_TASK_BLOCKED",
        `任务 ${existing.id} 仍被依赖阻塞: ${incomplete.join(", ")}`,
      );
    }
    if (params.expectedRevision !== undefined) {
      if (
        !Number.isInteger(params.expectedRevision) ||
        params.expectedRevision < 1 ||
        params.expectedRevision !== existing.revision
      ) {
        return failResult(
          "TEAM_TASK_STALE_REVISION",
          `revision 失配：期望 ${String(params.expectedRevision)}，实际 ${existing.revision}`,
        );
      }
    }

    const claimed: KanbanCardView = {
      ...existing,
      columnId: "in_progress",
      ownerAgentId: caller.agentId,
      ownerName: caller.name,
      assignee: existing.assignee ?? caller.name,
      revision: existing.revision + 1,
      updatedAt: Date.now(),
    };
    const applied = await this.persistCas(
      port,
      this.toWriteCard(claimed),
      existing.revision,
    );
    if (!applied) {
      return failResult(
        "TEAM_TASK_STALE_REVISION",
        "任务已被其他请求认领或修改（CAS 失配）",
      );
    }
    const nextAll = all.map((card) =>
      card.id === claimed.id ? (claimed as KanbanCard) : card,
    );
    const view = toView(claimed, nextAll);
    return {
      success: true,
      data: { action: "claim", card: view },
      output: `Task "${view.title}" claimed by ${caller.name} (r${view.revision}).`,
    };
  }

  private async complete(
    port: KanbanPort,
    params: KanbanInput,
    context: ToolUseContext,
  ): Promise<ToolResult> {
    return await this.finishOwnedTask(port, params, context, "done");
  }

  private async release(
    port: KanbanPort,
    params: KanbanInput,
    context: ToolUseContext,
  ): Promise<ToolResult> {
    if (!params.cardId) {
      return failResult(
        "TEAM_TASK_INVALID_INPUT",
        "cardId is required for release",
      );
    }
    const caller = resolveCallerIdentity(context);
    if (!caller) {
      return failResult(
        "TEAM_TASK_IDENTITY_REQUIRED",
        "release 需要调用者身份（agentId 或 sessionId）",
      );
    }
    const all = await this.loadAllCards(port);
    const existingRaw = all.find(
      (card) => card.id === params.cardId && card.deletedAt === undefined,
    );
    if (!existingRaw) {
      return failResult(
        "TEAM_TASK_NOT_FOUND",
        `Card "${params.cardId}" not found`,
        "not_found",
      );
    }
    const existing = normalizeCard(existingRaw);
    if (existing.ownerAgentId !== caller.agentId) {
      return failResult(
        "TEAM_TASK_NOT_OWNER",
        existing.ownerAgentId
          ? `任务 ${existing.id} 属于 ${existing.ownerAgentId}，不能由 ${caller.agentId} 释放`
          : `任务 ${existing.id} 尚未被认领`,
      );
    }
    if (existing.status !== TEAM_TASK_STATUS.IN_PROGRESS) {
      return failResult(
        "TEAM_TASK_INVALID_STATE",
        `任务 ${existing.id} 状态为 ${existing.status}，只有 in_progress 可释放`,
      );
    }
    if (
      params.expectedRevision !== undefined &&
      params.expectedRevision !== existing.revision
    ) {
      return failResult(
        "TEAM_TASK_STALE_REVISION",
        `revision 失配：期望 ${String(params.expectedRevision)}，实际 ${existing.revision}`,
      );
    }
    const released: KanbanCardView = {
      ...existing,
      columnId: "todo",
      ownerAgentId: undefined,
      ownerName: undefined,
      assignee: undefined,
      revision: existing.revision + 1,
      updatedAt: Date.now(),
    };
    const applied = await this.persistCas(
      port,
      this.toWriteCard(released),
      existing.revision,
    );
    if (!applied) {
      return failResult(
        "TEAM_TASK_STALE_REVISION",
        "任务已被其他请求修改（CAS 失配）",
      );
    }
    const nextAll = all.map((card) =>
      card.id === released.id ? (released as KanbanCard) : card,
    );
    const view = toView(released, nextAll);
    return {
      success: true,
      data: { action: "release", card: view },
      output: `Task "${view.title}" released to pending (ready=${view.ready}).`,
    };
  }

  private async reopen(
    port: KanbanPort,
    params: KanbanInput,
    context: ToolUseContext,
  ): Promise<ToolResult> {
    if (!params.cardId) {
      return failResult(
        "TEAM_TASK_INVALID_INPUT",
        "cardId is required for reopen",
      );
    }
    const caller = resolveCallerIdentity(context);
    if (!caller) {
      return failResult(
        "TEAM_TASK_IDENTITY_REQUIRED",
        "reopen 需要调用者身份（agentId 或 sessionId）",
      );
    }
    const all = await this.loadAllCards(port);
    const existingRaw = all.find(
      (card) => card.id === params.cardId && card.deletedAt === undefined,
    );
    if (!existingRaw) {
      return failResult(
        "TEAM_TASK_NOT_FOUND",
        `Card "${params.cardId}" not found`,
        "not_found",
      );
    }
    const existing = normalizeCard(existingRaw);
    if (existing.status !== TEAM_TASK_STATUS.COMPLETED) {
      return failResult(
        "TEAM_TASK_INVALID_STATE",
        `任务 ${existing.id} 状态为 ${existing.status}，只有 completed 可重开`,
      );
    }
    if (existing.ownerAgentId && existing.ownerAgentId !== caller.agentId) {
      return failResult(
        "TEAM_TASK_NOT_OWNER",
        `任务 ${existing.id} 属于 ${existing.ownerAgentId}，不能由 ${caller.agentId} 重开`,
      );
    }
    if (
      params.expectedRevision !== undefined &&
      params.expectedRevision !== existing.revision
    ) {
      return failResult(
        "TEAM_TASK_STALE_REVISION",
        `revision 失配：期望 ${String(params.expectedRevision)}，实际 ${existing.revision}`,
      );
    }
    const reopened: KanbanCardView = {
      ...existing,
      columnId: "todo",
      ownerAgentId: undefined,
      ownerName: undefined,
      assignee: undefined,
      revision: existing.revision + 1,
      updatedAt: Date.now(),
    };
    const applied = await this.persistCas(
      port,
      this.toWriteCard(reopened),
      existing.revision,
    );
    if (!applied) {
      return failResult(
        "TEAM_TASK_STALE_REVISION",
        "任务已被其他请求修改（CAS 失配）",
      );
    }
    const nextAll = all.map((card) =>
      card.id === reopened.id ? (reopened as KanbanCard) : card,
    );
    const view = toView(reopened, nextAll);
    return {
      success: true,
      data: { action: "reopen", card: view },
      output: `Task "${view.title}" reopened (ready=${view.ready}).`,
    };
  }

  /** complete 共用：拥有者校验 + 状态校验 + CAS 落 done */
  private async finishOwnedTask(
    port: KanbanPort,
    params: KanbanInput,
    context: ToolUseContext,
    targetColumn: KanbanColumnId,
  ): Promise<ToolResult> {
    if (!params.cardId) {
      return failResult(
        "TEAM_TASK_INVALID_INPUT",
        "cardId is required for complete",
      );
    }
    const caller = resolveCallerIdentity(context);
    if (!caller) {
      return failResult(
        "TEAM_TASK_IDENTITY_REQUIRED",
        "complete 需要调用者身份（agentId 或 sessionId）",
      );
    }
    const all = await this.loadAllCards(port);
    const existingRaw = all.find(
      (card) => card.id === params.cardId && card.deletedAt === undefined,
    );
    if (!existingRaw) {
      return failResult(
        "TEAM_TASK_NOT_FOUND",
        `Card "${params.cardId}" not found`,
        "not_found",
      );
    }
    const existing = normalizeCard(existingRaw);
    if (!existing.ownerAgentId || existing.ownerAgentId !== caller.agentId) {
      return failResult(
        "TEAM_TASK_NOT_OWNER",
        existing.ownerAgentId
          ? `任务 ${existing.id} 属于 ${existing.ownerAgentId}，不能由 ${caller.agentId} 完成`
          : `任务 ${existing.id} 尚未被认领`,
      );
    }
    if (existing.status !== TEAM_TASK_STATUS.IN_PROGRESS) {
      return failResult(
        "TEAM_TASK_INVALID_STATE",
        `任务 ${existing.id} 状态为 ${existing.status}，只有 in_progress 可完成`,
      );
    }
    if (
      params.expectedRevision !== undefined &&
      params.expectedRevision !== existing.revision
    ) {
      return failResult(
        "TEAM_TASK_STALE_REVISION",
        `revision 失配：期望 ${String(params.expectedRevision)}，实际 ${existing.revision}`,
      );
    }
    const completed: KanbanCardView = {
      ...existing,
      columnId: targetColumn,
      revision: existing.revision + 1,
      updatedAt: Date.now(),
    };
    const applied = await this.persistCas(
      port,
      this.toWriteCard(completed),
      existing.revision,
    );
    if (!applied) {
      return failResult(
        "TEAM_TASK_STALE_REVISION",
        "任务已被其他请求修改（CAS 失配）",
      );
    }
    const nextAll = all.map((card) =>
      card.id === completed.id ? (completed as KanbanCard) : card,
    );
    const view = toView(completed, nextAll);
    return {
      success: true,
      data: { action: "complete", card: view },
      output: `Task "${view.title}" completed by ${caller.name} (r${view.revision}).`,
    };
  }
}

export function createKanbanTool(): KanbanTool {
  return new KanbanTool();
}
