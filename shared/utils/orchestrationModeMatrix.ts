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
    defaultSwitch: '默认启用（无特性门控；simple-first）',
    convergence: '默认路径；无编排升级时不启用额外运行时',
  },
  {
    id: 'plan_mode',
    owner: 'PlanTool(action=submit) + SessionTitling',
    trigger: '会话 metadata.workMode=plan',
    decisionEvent: 'plan/artifact + metadata.planArtifact（pending_review/approved/revision_requested/rejected）',
    patternRoute: null,
    defaultSwitch: '默认可用（会话级 workMode=plan 显式激活）',
    convergence: '唯一计划审阅事实源；旧 /plan CRUD 仅历史兼容',
  },
  {
    id: 'plan_driven_loop',
    owner: 'PlanDrivenLoop / PDCA launcher',
    trigger: 'route/decision(mode=plan_driven)',
    decisionEvent: 'route/decision + pattern/decision(research_dispatch)',
    routeMode: 'plan_driven',
    patternRoute: null,
    defaultSwitch: '默认启用（由 fastPath 配置驱动）',
    convergence: '快速路径（simple + 无危险工具）；由快速路径独立驱动，不经 pattern 装配',
  },
  {
    id: 'code_mode',
    owner: 'CodeRunner / code_run',
    trigger: 'route/decision(mode=code_mode)（CODE_MODE + 流量灰度）',
    decisionEvent: 'route/decision + assistant/code_run',
    routeMode: 'code_mode',
    patternRoute: null,
    defaultSwitch: '默认关（CODE_MODE=false；按流量百分比灰度开启）',
    convergence: '与 PDCA 自动 launch 互斥；失败不阻塞主对话',
  },
  {
    id: 'pdca_stage_chain',
    owner: 'PdcaLauncher / StageOrchestrator',
    trigger: '复杂/危险任务或目标触发',
    decisionEvent: 'pdca:decision + route/decision(source=pdca) + pdca_workflow 快照',
    routeMode: 'standard',
    patternRoute: null,
    defaultSwitch: '默认可用（复杂/危险任务或目标触发）',
    convergence: '复杂任务默认阶段链；被 code_mode 互斥跳过',
  },
  {
    id: 'pattern_research',
    owner: 'CompetitiveStrategyOrchestrator',
    trigger: 'complex + research 意图 + COMPETITIVE_STRATEGY 门控',
    decisionEvent: 'pattern/decision(research_dispatch)',
    patternRoute: 'research',
    defaultSwitch: '默认关（COMPETITIVE_STRATEGY=false）',
    convergence: '装配路由 research；不新建运行时',
  },
  {
    id: 'pattern_verify',
    owner: 'VerifierAgent 验证线路',
    trigger: 'complex + verify/refine 意图 + SELF_VERIFY_PATTERN 门控',
    decisionEvent: 'pattern/decision(turn_dispatch)',
    patternRoute: 'verify',
    defaultSwitch: 'SELF_VERIFY_PATTERN=true（2026-11-16 起默认开启；可用 FEATURE_/设置页回退）',
    convergence: 'self_verify(standard) 与 iterative_refine(deep) 复用同一 verify route',
  },
  {
    id: 'workflow_engine',
    owner: 'WorkflowEngine / WorkflowTemplateProvider',
    trigger: 'workflow:run-template / 会话工作流命令',
    decisionEvent: 'assistant/workflow_run_start/step_end/run_end',
    patternRoute: null,
    defaultSwitch: '默认可用（显式工具/命令触发）',
    convergence: '声明式步骤契约 + gate/loop/forEach/else；步骤评估复用统一 evaluator seam',
  },
  {
    id: 'agent_swarm',
    owner: 'AgentSwarm',
    trigger: 'agent 工具 tasks[] 并行任务',
    decisionEvent: 'agent/recovery + route/decision(source=subagent) + 工具结果',
    patternRoute: null,
    defaultSwitch: '默认可用（agent tasks[] 显式触发）',
    convergence: '并行 worker + verifier 门禁（薄适配统一决策语义）；不新建调度器',
  },
  {
    id: 'orch_engine',
    owner: 'OrchEngine',
    trigger: '任务级依赖图 / 并行分治',
    decisionEvent: 'pattern/decision（long_task_pdl/parallel_distributed 当前不可达）',
    patternRoute: null,
    defaultSwitch: '默认可用（任务级依赖图显式触发；不宣称 pattern 选择可达）',
    convergence: '由既有 OrchEngine 承接；pattern 目录如实标记不可达，不新增 route',
  },
] as const;

export type OrchestrationModeId = (typeof ORCHESTRATION_MODE_MATRIX)[number]['id'];

export function listOrchestrationModes() {
  return ORCHESTRATION_MODE_MATRIX.map((mode) => ({ ...mode }));
}

/**
 * Anthropic《Building Effective Agents》7 类编排模式决策矩阵（#1619）。
 *
 * 默认优先最简单路径：只有明确能改善结果时才升级复杂度（Measure & iterate）。
 * 与 `ORCHESTRATION_MODE_MATRIX`（Liri 内部路径登记）互补：前者是**决策指南**，
 * 后者是**实现归属/收敛登记**；文档见 `.trae/docs/orchestration-mode-decision-matrix.md`。
 */
export const ORCHESTRATION_DECISION_MATRIX = [
  {
    mode: 'direct_answer',
    defaultPreference: 'default',
    liriPath: 'standard_chat',
    whenToUse: '简单问答/单步任务：模型已有或可直接推理出答案，无需工具编排',
    avoidWhen: '需要外部事实、文件改动或多步验证',
  },
  {
    mode: 'prompt_chaining',
    defaultPreference: 'escalate',
    liriPath: 'workflow_engine',
    whenToUse: '可拆成固定顺序步骤，且每步有程序化 gate 校验中间产物',
    avoidWhen: '步骤间无需检查或单步即可完成',
  },
  {
    mode: 'routing',
    defaultPreference: 'escalate',
    liriPath: 'route/decision + routeTaskPreset',
    whenToUse: '输入类别差异明显，需要不同预设/模型/工具面（coding/research/agent/general）',
    avoidWhen: '单一流程即可覆盖全部输入（避免无收益复杂度）',
  },
  {
    mode: 'parallelization',
    defaultPreference: 'escalate',
    liriPath: 'orch_engine / agent_swarm',
    whenToUse: '子任务相互独立可并行扇出，或需要多视角投票',
    avoidWhen: '存在强依赖或共享写状态',
  },
  {
    mode: 'orchestrator_workers',
    defaultPreference: 'escalate',
    liriPath: 'pdca_stage_chain / agent_swarm',
    whenToUse: '子任务数量/内容无法在编码期确定，需动态拆解与汇总',
    avoidWhen: '任务可静态拆为固定步骤（优先 prompt chaining）',
  },
  {
    mode: 'evaluator_optimizer',
    defaultPreference: 'escalate',
    liriPath: 'pattern_verify / workflow_engine(loop)',
    whenToUse: '有明确验收标准且多轮反馈可测提升（生成→评估→按反馈修订）',
    avoidWhen: '无机器可验证标准或首轮即可满足',
  },
  {
    mode: 'autonomous_agent',
    defaultPreference: 'last_resort',
    liriPath: 'plan_driven_loop / pdca_stage_chain',
    whenToUse: '开放目标、需在环境中多轮试探与工具反馈，且已设预算/停止条件',
    avoidWhen: '可用固定工作流或单轮回答解决（Anthropic simplicity 原则）',
  },
] as const;

/** 已删除/待收敛的重叠编排路径清单（#1619；先登记、迁移，再按 code-deletion.md 删除） */
export const ORCHESTRATION_DEAD_OR_OVERLAP_PATHS = [
  {
    id: 'LocalWorkflowTask',
    status: 'removed',
    replacement: 'workflow_engine / WorkflowTemplateProvider',
    action: '已删除；历史文档引用不作为运行时入口',
  },
  {
    id: 'FlowEngine',
    status: 'removed',
    replacement: 'workflow_engine / WorkflowTemplateProvider',
    action: '已删除；禁止重新引入第二套工作流引擎',
  },
  {
    id: 'legacy_plan_crud',
    status: 'compat_only',
    replacement: 'Plan Mode + plan(action=submit) 计划工件',
    action: '/plan CRUD 保留历史兼容；新计划入口统一走会话级 Plan Mode 审阅',
  },
  {
    id: 'pattern_selection_parallel_distributed',
    status: 'external_driven',
    replacement: 'OrchEngine（任务级依赖图分治）',
    action: 'pattern 目录如实标不可达；不新增 pattern 触发规则',
  },
  {
    id: 'pattern_selection_long_task_pdl',
    status: 'external_driven',
    replacement: 'PlanDrivenLoop（快速路径独立驱动）',
    action: '不经 pattern 装配；事件 route/decision(mode=plan_driven) 可回放',
  },
] as const;
