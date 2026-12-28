/**
 * 编排模式职责收敛矩阵（#1619，2026-12-28）
 *
 * 单一事实源：登记每条编排/路由路径的归属、触发信号、落盘事件与收敛边界，
 * 供路由/模式审计、面板文档与测试对齐；不新增运行时。
 */
export const ORCHESTRATION_MODE_MATRIX = [
  {
    id: 'standard_chat',
    owner: 'ChatStreamFinalize / TAORLoop',
    trigger: '默认普通对话轮',
    decisionEvent: 'route/decision(standard)',
    patternRoute: null,
    convergence: '默认路径；无编排升级时不启用额外运行时',
  },
  {
    id: 'plan_mode',
    owner: 'PlanTool(action=submit) + SessionTitling',
    trigger: '会话 metadata.workMode=plan',
    decisionEvent: 'metadata.planArtifact（pending_review/approved/revision_requested/rejected）',
    patternRoute: null,
    convergence: '唯一计划审阅事实源；旧 /plan CRUD 仅历史兼容',
  },
  {
    id: 'plan_driven_loop',
    owner: 'PlanDrivenLoop / PDCA launcher',
    trigger: 'route/decision(mode=plan_driven)',
    decisionEvent: 'route/decision + pattern/decision(research_dispatch)',
    routeMode: 'plan_driven',
    patternRoute: null,
    convergence: '快速路径（simple + 无危险工具）；由快速路径独立驱动，不经 pattern 装配',
  },
  {
    id: 'code_mode',
    owner: 'CodeRunner / code_run',
    trigger: 'route/decision(mode=code_mode)（CODE_MODE + 流量灰度）',
    decisionEvent: 'route/decision + assistant/code_run',
    routeMode: 'code_mode',
    patternRoute: null,
    convergence: '与 PDCA 自动 launch 互斥；失败不阻塞主对话',
  },
  {
    id: 'pdca_stage_chain',
    owner: 'PdcaLauncher / StageOrchestrator',
    trigger: '复杂/危险任务或目标触发',
    decisionEvent: 'pdca:decision + pdca_workflow 快照',
    routeMode: 'standard',
    patternRoute: null,
    convergence: '复杂任务默认阶段链；被 code_mode 互斥跳过',
  },
  {
    id: 'pattern_research',
    owner: 'CompetitiveStrategyOrchestrator',
    trigger: 'complex + research 意图 + COMPETITIVE_STRATEGY 门控',
    decisionEvent: 'pattern/decision(research_dispatch)',
    patternRoute: 'research',
    convergence: '装配路由 research；不新建运行时',
  },
  {
    id: 'pattern_verify',
    owner: 'VerifierAgent 验证线路',
    trigger: 'complex + verify/refine 意图 + SELF_VERIFY_PATTERN 门控',
    decisionEvent: 'pattern/decision(turn_dispatch)',
    patternRoute: 'verify',
    convergence: 'self_verify(standard) 与 iterative_refine(deep) 复用同一 verify route',
  },
  {
    id: 'workflow_engine',
    owner: 'WorkflowEngine / WorkflowTemplateProvider',
    trigger: 'workflow:run-template / 会话工作流命令',
    decisionEvent: 'assistant/workflow_run_start/step_end/run_end',
    patternRoute: null,
    convergence: '声明式步骤契约 + gate/loop/forEach/else；步骤评估复用统一 evaluator seam',
  },
  {
    id: 'agent_swarm',
    owner: 'AgentSwarm',
    trigger: 'agent 工具 tasks[] 并行任务',
    decisionEvent: 'agent/recovery + 工具结果',
    patternRoute: null,
    convergence: '并行 worker + verifier 门禁（薄适配统一决策语义）；不新建调度器',
  },
  {
    id: 'orch_engine',
    owner: 'OrchEngine',
    trigger: '任务级依赖图 / 并行分治',
    decisionEvent: 'pattern/decision（long_task_pdl/parallel_distributed 当前不可达）',
    patternRoute: null,
    convergence: '由既有 OrchEngine 承接；pattern 目录如实标记不可达，不新增 route',
  },
] as const;

export type OrchestrationModeId = (typeof ORCHESTRATION_MODE_MATRIX)[number]['id'];

export function listOrchestrationModes() {
  return ORCHESTRATION_MODE_MATRIX.map((mode) => ({ ...mode }));
}
