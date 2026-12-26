/**
 * 工作流模板变更审计（Phase 3 Task 3-2，2026-12-26）
 *
 * 每次 create / update / delete 追加一行 JSONL 到 `<dataDir>/audit/workflow-templates.jsonl`
 * （含主体、时间、动作与变更前后快照），同时写结构化日志供日志面板检索。
 * 审计失败不阻断主流程（只告警）。
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveDataDir } from "@openliri/infra/environment";
import { getLogger } from "@openliri/infra/monitoring";

const logger = getLogger("workspace:workflowTemplateAudit");

export type WorkflowTemplateAuditAction = "create" | "update" | "delete";

export interface WorkflowTemplateAuditEntry {
  action: WorkflowTemplateAuditAction;
  templateId: string;
  actor: string;
  at: string;
  before?: unknown;
  after?: unknown;
}

/** 审计文件路径（单一事实源；测试可通过参数注入临时路径） */
export function resolveWorkflowTemplateAuditPath(): string {
  return join(resolveDataDir(), "audit", "workflow-templates.jsonl");
}

/** 构造一条审计记录（纯函数，便于测试与复用） */
export function buildWorkflowTemplateAuditEntry(params: {
  action: WorkflowTemplateAuditAction;
  templateId: string;
  actor?: string;
  before?: unknown;
  after?: unknown;
  at?: string;
}): WorkflowTemplateAuditEntry {
  return {
    action: params.action,
    templateId: params.templateId,
    actor: params.actor?.trim() || "local",
    at: params.at ?? new Date().toISOString(),
    ...(params.before !== undefined ? { before: params.before } : {}),
    ...(params.after !== undefined ? { after: params.after } : {}),
  };
}

/** 记录一条模板变更审计（JSONL + 结构化日志；失败只告警不抛出） */
export function recordWorkflowTemplateAudit(
  params: Parameters<typeof buildWorkflowTemplateAuditEntry>[0],
  filePath: string = resolveWorkflowTemplateAuditPath(),
): WorkflowTemplateAuditEntry {
  const entry = buildWorkflowTemplateAuditEntry(params);
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    appendFileSync(filePath, `${JSON.stringify(entry)}\n`, "utf8");
  } catch (error) {
    logger.warn("工作流模板审计落盘失败（已忽略）", {
      templateId: entry.templateId,
      action: entry.action,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  logger.info("工作流模板变更审计", { ...entry });
  return entry;
}
