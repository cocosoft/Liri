/**
 * PDCA 角色模型覆盖（P2-2，2026-12-03）
 *
 * 规则：`agent_roles` 中 `agent_id = roleId`、`enabled = 1` 且 `model` 非空的行，
 * 覆盖该 PDCA 角色的模型；未配置 / 被禁用 / 读取失败 ⇒ `null`，调用方回退
 * `modelRouter.resolve(taskType)`（**默认行为完全不变**）。
 *
 * 边界：本模块**只读** `model` 一列；角色提示词仍是 `agent/pdcaRoles` 单一事实源，
 * 不从 DB 读取（避免第二套提示词事实源）。
 */
import { getLogger } from '@openliri/infra/monitoring';
import { modelRouter, type TaskType } from '@modules/ai';
import {
  getAgentRoleStore,
  type AgentRoleConfig,
} from '../../workspace/AgentRoleStore';

const logger = getLogger('tasks:lro:pdcaRoleModel');

/** 可注入的最小读取面（测试不必触真实 DB） */
export interface AgentRoleLookup {
  getByAgentId(agentId: string): Promise<AgentRoleConfig | null>;
}

/**
 * 解析 PDCA 角色的模型覆盖。
 *
 * @param roleId `planner` / `executor` / `reviewer` / `verifier`
 * @param lookup 角色读取面（默认全局 `agent_roles` store；测试可注入）
 */
export async function resolvePdcaRoleModelOverride(
  roleId: string,
  lookup: AgentRoleLookup = getAgentRoleStore()
): Promise<string | null> {
  try {
    const role = await lookup.getByAgentId(roleId);
    if (!role || role.enabled === false) return null;
    const model = role.model?.trim();
    return model ? model : null;
  } catch (err) {
    logger.warn('PDCA 角色模型覆盖读取失败（回退任务分工）', {
      roleId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * 解析一次模型调用的实际模型（默认执行器唯一入口）。
 *
 * @param params.roleId 调用方角色（PDCA 四角色之一；缺省 ⇒ 纯任务分工）
 * @param params.cache 编排器级缓存（同一任务内不重复读 DB；缺省 ⇒ 每次读）
 */
export async function resolveRoleModel(params: {
  roleId?: string;
  taskType: TaskType;
  cache?: Map<string, string | null>;
  /** 测试注入（默认全局 agent_roles store） */
  lookup?: AgentRoleLookup;
}): Promise<string> {
  const { roleId, taskType, cache, lookup } = params;
  if (!roleId) return modelRouter.resolve(taskType);
  if (!cache) {
    return (
      (await resolvePdcaRoleModelOverride(roleId, lookup)) ??
      modelRouter.resolve(taskType)
    );
  }
  if (!cache.has(roleId)) {
    cache.set(roleId, await resolvePdcaRoleModelOverride(roleId, lookup));
  }
  return cache.get(roleId) ?? modelRouter.resolve(taskType);
}
