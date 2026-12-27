/**
 * Plan Mode 只读边界（WorkMode=plan，非 PermissionMode.PLAN）
 *
 * `PermissionMode.PLAN` 是历史遗留的「每步确认」档（见 common/permissionMode.ts），
 * 与本模块的只读规划模式不是同一概念。此处只消费会话 `workMode`：
 * - `workMode !== 'plan'` ⇒ 不介入（放行，交回既有权限链）；
 * - `plan` + 工具声明 `isReadOnly(args) === true` ⇒ 放行；
 * - `plan` + 变更工具 / 工具未知 / `isReadOnly` 抛错 ⇒ deny（fail-closed）。
 *
 * 纯函数、无副作用；拒绝携带稳定 `code`，供执行层写入 `metadata.permissionDeny`。
 */
import type { WorkMode } from '../utils/contracts/workMode';
import type { PermissionDenyInfo } from './types/PermissionDecision';

export const PLAN_MODE_READ_ONLY_CODE = 'PLAN_MODE_READ_ONLY';

export interface PlanModeToolLike {
  isReadOnly?: (input?: Record<string, unknown>) => boolean;
  /** 声明为破坏性工具的，即使在 Plan 模式下也拒绝（防 isReadOnly 误报） */
  isDestructive?: (input?: Record<string, unknown>) => boolean;
}

export type PlanModeGateResult =
  | { allowed: true }
  | { allowed: false; reason: string; denyInfo: PermissionDenyInfo };

export function checkPlanModeToolAccess(params: {
  workMode?: WorkMode;
  toolName: string;
  args: Record<string, unknown>;
  tool?: PlanModeToolLike;
}): PlanModeGateResult {
  if (params.workMode !== 'plan') return { allowed: true };

  let readOnly = false;
  if (params.tool && typeof params.tool.isReadOnly === 'function') {
    try {
      readOnly = params.tool.isReadOnly(params.args) === true;
    } catch {
      readOnly = false;
    }
  }
  let destructive = false;
  if (
    readOnly &&
    params.tool &&
    typeof params.tool.isDestructive === 'function'
  ) {
    try {
      destructive = params.tool.isDestructive(params.args) === true;
    } catch {
      destructive = true;
    }
  }
  if (readOnly && !destructive) return { allowed: true };

  return {
    allowed: false,
    reason:
      `Plan 模式（只读规划）禁止调用变更类工具「${params.toolName}」；` +
      '请改用只读工具，或在计划获批后切换到 do 模式' +
      '（PATCH /v1/sessions/:id/meta { work_mode: "do" }）。',
    denyInfo: {
      code: PLAN_MODE_READ_ONLY_CODE,
      sourceKind: 'plan_mode',
      matchScope: 'tool',
      removableVia: 'PATCH /v1/sessions/:id/meta { work_mode: "do" }',
    },
  };
}
