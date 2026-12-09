/**
 * AgentRoleStore 的推送注入端口（2026-12-10，工具层 P0 止血）。
 *
 * **为什么需要**：`AgentTool` / `refreshAvailableSubagentTypeNames` 过去直接
 * `await import('@modules/workspace/AgentRoleStore')`（app/src）⇒ 包反向依赖 app。
 * 现由 app 组合根在启动期注册（`app/src/entrypoints/spiWiring.ts`），测试期由
 * `app/tests/setupProjectWorkspacePorts.ts` 做同一映射。
 *
 * 未注册 ⇒ 抛错（fail-closed）；调用点已有降级/拒绝路径，不静默回退默认提示词。
 */

import type { AgentDescriptorRoleLookup } from './AgentDescriptorResolver';

/** 角色记录的最小结构（app 的 `AgentRoleConfig` 直接满足） */
export interface AgentRoleRecordLike {
  agentId: string;
}

/** 角色存储的最小结构（app 的 `AgentRoleStore` 直接满足） */
export interface AgentRoleStoreLike {
  init(): Promise<void>;
  listEnabled(): Promise<AgentRoleRecordLike[]>;
  resolveForDelegation(agentId: string): Promise<AgentDescriptorRoleLookup>;
}

type AgentRoleStoreProvider = () => AgentRoleStoreLike;

let provider: AgentRoleStoreProvider | undefined;

/** 组合根注册（app 启动期一次性调用；传 `undefined` 可清除，供测试） */
export function registerAgentRoleStoreProvider(
  next: AgentRoleStoreProvider | undefined
): void {
  provider = next;
}

/** 取角色存储端口；未注册 ⇒ 抛错（fail-closed） */
export function getAgentRoleStorePort(): AgentRoleStoreLike {
  if (!provider) {
    throw new Error(
      '[tool-agent] AgentRoleStore 端口未注册：请在 app 启动期调用 registerAgentRoleStoreProvider(...)'
    );
  }
  return provider();
}
