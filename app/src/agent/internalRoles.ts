/**
 * 内置**内部编排角色**（P2-3，2026-12-03）
 *
 * 这些角色只在编排内部使用，没有用户可配置面，也不是合法的 `subagent_type`
 * （解析链会 fail-closed 拒绝）。登记到目录时标 `kind='internal'`，用于把
 * 「库里有哪些 Agent」与「哪些能被委派」区分开，避免被误认为可选类型。
 *
 * 注意：`swarm-verifier` 的**执行**仍复用 builtin `verification` 类型；这里登记的是
 * 编排角色本身（谁在做门禁），不是新增一种子代理。
 */
export interface InternalAgentRole {
  agentId: string;
  name: string;
  description: string;
}

export const INTERNAL_AGENT_ROLES: readonly InternalAgentRole[] = [
  {
    agentId: 'swarm-verifier',
    name: 'Swarm 验证者',
    description:
      'AgentSwarm 批级门禁：逐 worker 审查结果（内部角色，不可委派；执行复用 verification 内置类型）',
  },
  {
    agentId: 'swarm-synthesizer',
    name: 'Swarm 综合者',
    description:
      'AgentSwarm 多 worker 结果汇总与最终输出合成（内部角色，不可委派）',
  },
];
