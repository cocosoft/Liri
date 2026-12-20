/**
 * 默认安全三档 preset 的前端**展示常量**（2026-12-20，P0 默认安全 Web UI）
 *
 * 独立成模块（组件文件只导出组件，react-refresh/only-export-components）。
 * 取值域真源在**后端** `packages/infra/src/permission/securityTier.ts` 的 `SECURITY_TIERS`
 * 与 `resolveSecurityTier`；前端只做「展示哪个档 + 发哪次请求」，
 * **不复制**后端的三档 → 底层字段映射（切换结果取自后端回显的 `security_preset`）。
 */
import type {
  ApprovalMode,
  AutonomyMode,
  SecurityTier,
  SessionPermissionMode,
} from "@/types";

/** 三档顺序与后端 `SECURITY_TIERS` 同集合 */
export const SECURITY_TIER_KEYS: readonly SecurityTier[] = [
  "workspace",
  "ask",
  "full",
];

/** 会话当前安全档展示态（`custom` = 权限组合不属于三档之一，如高级里的 auto/dontAsk） */
export type SessionSecurityTierView = SecurityTier | "custom";

/**
 * 由会话展平字段反推当前展示档（仅用于 UI 高亮/标题，不参与权限判定）。
 *
 * 口径与后端 `resolveSessionApprovalMode` / 三档映射对齐：
 * - `bypass` ⇒ 全开（`full`）；
 * - `plan` + `ask` ⇒ 需确认（`ask`）；
 * - `default` + `auto-local` ⇒ 仅工作区（`workspace`）；
 * - 未显式设置 `permission_mode`：本地桌面会话缺省 `auto-local` + `default` ⇒ 仅工作区；
 *   其余（渠道 / 无人值守）⇒ 需确认；
 * - 其余组合（`auto` / `dontAsk` 等）如实显示为 `custom`，不冒充三档之一。
 */
export function resolveSecurityTierView(input: {
  approvalMode?: ApprovalMode;
  permissionMode?: SessionPermissionMode;
  sessionType?: string;
}): SessionSecurityTierView {
  const { approvalMode, permissionMode, sessionType } = input;
  if (permissionMode === "bypass") return "full";
  if (permissionMode === "plan") {
    return approvalMode === "auto-local" ? "custom" : "ask";
  }
  if (permissionMode === "default") {
    if (approvalMode === "auto-local") return "workspace";
    // 本地会话缺省 auto-local（与后端 resolveSessionApprovalMode 同口径）
    return sessionType === "local" ? "workspace" : "custom";
  }
  if (permissionMode === undefined) {
    return sessionType === "local" ? "workspace" : "ask";
  }
  return "custom";
}

/**
 * 切换安全档位时若当前是「许愿式（demand）」⇒ 同一次 PATCH 收回 `autonomy=interactive`。
 *
 * 2026-12-20 合并为单一胶囊后：`需确认`（plan）与许愿式互斥（后端 400）；
 * 另外两档（`仅工作区` / `全开`）也一并退出许愿式，避免胶囊显示仍停在「许愿式」
 * 而实际权限已经被换成所选档位（展示与实际同源）。
 */
export function autonomyPatchForTier(
  _tier: SecurityTier,
  autonomy?: AutonomyMode,
): { autonomy: "interactive" } | undefined {
  return autonomy === "demand" ? { autonomy: "interactive" } : undefined;
}
