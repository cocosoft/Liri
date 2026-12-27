/**
 * Agent 高级页的纯选择器（2026-12-03，Agent 治理 P1）
 *
 * 与 React 解耦，便于单测锁定「PDCA 角色不得作为默认执行策略」等规则。
 */

/** Agent 目录条目（`/v1/agents/catalog` / `/usage` 的最小投影） */
export interface AgentCatalogEntry {
  agentId: string;
  name: string;
  description: string;
  source: "builtin" | "db" | "pdca" | "internal";
  /** P2-3：`internal` = 仅编排内部使用，不可作为 subagent_type */
  kind?: "selectable" | "internal";
  enabled: boolean;
  model: string | null;
  canDelegate: boolean;
  supportBackground: boolean;
  phase?: string;
}

/** 策略选择器条目 */
export interface AgentStrategyOption {
  id: string;
  name: string;
  description: string;
  icon: string;
}

/**
 * 策略候选：PDCA 角色、`kind=internal` 的内部编排角色、以及 `enabled=false` 的禁用角色
 * **都不是**合法可用的 `subagent_type`（选择后会被解析链 fail-closed 拒绝），因此从默认
 * 执行策略中排除；启用的 DB 角色与内置子代理保留。
 */
export function buildStrategyOptions(
  catalog: readonly AgentCatalogEntry[],
): AgentStrategyOption[] {
  return catalog
    .filter(
      (entry) =>
        entry.kind !== "internal" &&
        entry.source !== "pdca" &&
        entry.enabled !== false,
    )
    .map((entry) => ({
      id: entry.agentId,
      name: entry.name,
      description: entry.description,
      icon: entry.source === "db" ? "🧩" : "⚙️",
    }));
}
