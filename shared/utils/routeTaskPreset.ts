/**
 * 路由任务类别与专用预设映射（#1619，2026-12-28）
 *
 * 从统一路由决策（RouteDecision）派生任务类别，再映射到模型路由 TaskType、
 * 提示词片段、工具面白名单（只做减法）与子代理角色；不新增运行时，复用既有
 * ModelRouter 任务分工、SubAgent 角色与权限体系（权限永不被预设扩大）。
 */

export const ROUTE_TASK_CATEGORIES = [
  'coding',
  'research',
  'agent',
  'general',
  'explore',
  'plan',
  'verification',
  'translation',
] as const;

export type RouteTaskCategory = (typeof ROUTE_TASK_CATEGORIES)[number];

/** 仅使用既有 ModelRouter TaskType，避免第二套模型路由词表 */
export type PresetModelTaskType = 'chat' | 'coding' | 'agent';

export interface RouteTaskPresetModelOverride {
  /** 模型档位（复用聊天模式既有 routeKey 词表） */
  routeKey?: 'chat' | 'coding';
  /** 显式模型名覆盖（留空 ⇒ 走既有任务分工解析，不硬编码模型名） */
  model?: string;
}

export interface RouteTaskPreset {
  presetId: RouteTaskCategory;
  modelTaskType: PresetModelTaskType;
  /** 预设角色标识（日志/事件/可回放） */
  role: string;
  /** 面向模型的任务说明（可读、可注入子代理/普通轮） */
  instructions: string;
  /** 注入系统提示的短片段（普通轮 runtimeNote / 子代理 prompt 复用） */
  promptFragment: string;
  /**
   * 模型可见工具面白名单（**只做减法**：与父级工具池取交集，永不扩权）。
   * 缺省 ⇒ 不改变工具面。
   */
  toolAllowlist?: readonly string[];
  /** 模型档位覆盖（缺省 ⇒ 沿用会话/任务分工默认） */
  modelOverride?: RouteTaskPresetModelOverride;
  /** 子代理角色名（复用 BUILTIN_AGENTS 类型；缺省不映射） */
  subagentRole?: string;
}

export const ROUTE_TASK_PRESETS: Readonly<
  Record<RouteTaskCategory, RouteTaskPreset>
> = {
  coding: {
    presetId: 'coding',
    modelTaskType: 'coding',
    role: 'coder',
    instructions:
      '以代码实现与验证为中心：先读上下文与约束，做最小改动，运行相关测试并报告证据。',
    promptFragment:
      '[路由预设: coding] 优先使用代码读写/执行工具完成实现，并在结束前运行相关测试或静态检查。',
    modelOverride: { routeKey: 'coding' },
    subagentRole: 'general',
  },
  research: {
    presetId: 'research',
    modelTaskType: 'agent',
    role: 'researcher',
    instructions:
      '以信息检索与证据综合为中心：先收集一手资料，对比来源，明确假设与不确定性，不直接修改代码或执行变更。',
    promptFragment:
      '[路由预设: research] 先检索/阅读资料再下结论；引用证据与来源，区分事实与推断。',
    toolAllowlist: [
      'file_read',
      'grep',
      'glob',
      'web_search',
      'web_fetch',
      'tool_search',
      'session_lookup',
      'get_tool_result',
      'list_tool_calls',
      'todo_write',
      'ask_user_question',
      'plan',
    ],
    modelOverride: { routeKey: 'chat' },
    subagentRole: 'explore',
  },
  agent: {
    presetId: 'agent',
    modelTaskType: 'agent',
    role: 'orchestrator',
    instructions:
      '以多步骤规划与委托为中心：澄清目标、拆解依赖、按需委托子代理并汇总验证结果。',
    promptFragment:
      '[路由预设: agent] 先给出可执行的分步计划，再按依赖推进；复杂子任务可委托子代理并在汇总前校验。',
    modelOverride: { routeKey: 'chat' },
    subagentRole: 'plan',
  },
  general: {
    presetId: 'general',
    modelTaskType: 'chat',
    role: 'assistant',
    instructions:
      '以直接、清晰的对话回答为中心：优先最简单可行路径，不引入不必要的编排复杂度。',
    promptFragment:
      '[路由预设: general] 默认直接回答；仅在确有必要时升级到工具/编排路径。',
    subagentRole: 'general',
  },
  explore: {
    presetId: 'explore',
    modelTaskType: 'agent',
    role: 'explorer',
    instructions:
      '以代码/环境探索与定位为中心：先广泛检索与阅读证据，缩小范围后再提出修改建议，不直接改动文件。',
    promptFragment:
      '[路由预设: explore] 先探索相关文件、调用链与运行证据，再给出定位结论；避免在未读上下文前修改代码。',
    toolAllowlist: [
      'file_read',
      'grep',
      'glob',
      'bash',
      'web_search',
      'web_fetch',
      'tool_search',
      'session_lookup',
      'get_tool_result',
      'list_tool_calls',
      'todo_write',
      'ask_user_question',
      'plan',
    ],
    modelOverride: { routeKey: 'chat' },
    subagentRole: 'explore',
  },
  plan: {
    presetId: 'plan',
    modelTaskType: 'agent',
    role: 'planner',
    instructions:
      '以决策完备的计划产出为中心：明确目标、范围、关键决策与假设、接口或数据变化、测试与验收、风险，先规划后执行。',
    promptFragment:
      '[路由预设: plan] 先产出决策完备的 Markdown 计划（目标/范围/关键决策与假设/接口或数据变化/测试与验收/风险），等待确认后再执行。',
    toolAllowlist: [
      'file_read',
      'grep',
      'glob',
      'web_search',
      'web_fetch',
      'tool_search',
      'session_lookup',
      'get_tool_result',
      'list_tool_calls',
      'todo_write',
      'ask_user_question',
      'plan',
    ],
    modelOverride: { routeKey: 'chat' },
    subagentRole: 'plan',
  },
  verification: {
    presetId: 'verification',
    modelTaskType: 'agent',
    role: 'verifier',
    instructions:
      '以验证与验收为中心：基于可执行证据运行检查/测试，逐项对照验收标准并报告失败原因，不凭猜测宣称通过。',
    promptFragment:
      '[路由预设: verification] 必须运行相关检查/测试并以输出为证据；区分代码失败、环境失败与未验证项。',
    modelOverride: { routeKey: 'chat' },
    subagentRole: 'verification',
  },
  translation: {
    presetId: 'translation',
    modelTaskType: 'chat',
    role: 'translator',
    instructions:
      '以准确翻译与术语一致为中心：保留专有名词与格式，必要时说明不确定术语，不擅自增删原意。',
    promptFragment:
      '[路由预设: translation] 忠实翻译并保持术语/格式一致；仅输出译文或必要的术语说明。',
    modelOverride: { routeKey: 'chat' },
    subagentRole: 'general',
  },
};

export interface RouteTaskCategoryInput {
  mode: 'plan_driven' | 'code_mode' | 'standard';
  dangerousTool: boolean;
  researchIntent: boolean;
  /** #1836 扩展任务信号（可选，缺省保持原判定） */
  translationIntent?: boolean;
  verificationIntent?: boolean;
  exploreIntent?: boolean;
  planIntent?: boolean;
}

/**
 * 由既有路由信号派生任务类别（确定性、可回放）：
 * 翻译 → research → code_mode → 验证 → 危险工具 → 探索 → 规划 → general。
 */
export function classifyRouteTaskCategory(
  input: RouteTaskCategoryInput
): RouteTaskCategory {
  if (input.translationIntent) return 'translation';
  if (input.researchIntent) return 'research';
  if (input.mode === 'code_mode') return 'coding';
  if (input.verificationIntent) return 'verification';
  if (input.dangerousTool) return 'agent';
  if (input.mode === 'plan_driven') return 'agent';
  if (input.exploreIntent) return 'explore';
  if (input.planIntent) return 'plan';
  return 'general';
}

export function resolveRouteTaskPreset(
  category: RouteTaskCategory
): RouteTaskPreset {
  return ROUTE_TASK_PRESETS[category];
}

/** 预设工具面收窄（纯函数；只做减法，绝不扩大父级工具池） */
export function filterToolSchemasByRoutePreset<T extends { name: string }>(
  schemas: readonly T[],
  preset: RouteTaskPreset | undefined
): T[] {
  const allowlist = preset?.toolAllowlist;
  // issue #2271：显式空白名单返回空集（fail-closed）；仅缺省 undefined 不限制
  if (allowlist === undefined) return [...schemas];
  const allowed = new Set(allowlist.map((name) => name.toLowerCase()));
  return schemas.filter((schema) => allowed.has(schema.name.toLowerCase()));
}

/**
 * 合并两个工具白名单（只收窄：取交集；任一方缺省 = 不限制）。
 * 两者都存在但交集为空 ⇒ 返回空数组（调用方必须 fail-closed，不得当作"无限制"）。
 */
export function intersectToolAllowlists(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined
): string[] | undefined {
  if (!a && !b) return undefined;
  if (!a) return b ? [...b] : undefined;
  if (!b) return [...a];
  const bSet = new Set(b.map((name) => name.toLowerCase()));
  return a.filter((name) => bSet.has(name.toLowerCase()));
}

/**
 * 路由预设最终使用的模型任务类型。
 *
 * 显式 `modelOverride.routeKey` 的语义就是「覆盖派生任务类型」⇒ 必须优先于
 * `modelTaskType` / 模式档位（例如 verification：派生 taskType=agent，但显式要求 chat）。
 * 缺省时才回落到调用方提供的派生类型。
 */
export function resolvePresetModelTaskType(
  preset: RouteTaskPreset | undefined,
  fallback: PresetModelTaskType
): PresetModelTaskType {
  return preset?.modelOverride?.routeKey ?? fallback;
}

const SUBAGENT_TYPE_TO_CATEGORY: Readonly<Record<string, RouteTaskCategory>> = {
  // #2409：使用已定义的 explore/plan 专用预设
  explore: 'explore',
  research: 'research',
  plan: 'plan',
  general: 'general',
  coder: 'coding',
  coding: 'coding',
  verification: 'verification',
  verifier: 'verification',
  translation: 'translation',
  translator: 'translation',
};

/** 子代理类型 → 同一路由预设（未知类型 ⇒ undefined，不臆造） */
export function resolveRouteTaskPresetForSubagentType(
  subagentType: string | undefined
): RouteTaskPreset | undefined {
  if (!subagentType) return undefined;
  const category = SUBAGENT_TYPE_TO_CATEGORY[subagentType.trim().toLowerCase()];
  return category ? ROUTE_TASK_PRESETS[category] : undefined;
}

/**
 * 文本 → 任务类别的确定性启发式（供子代理/PDCA 等无路由信号入口复用；
 * 与 `classifyRouteTaskCategory` 的取值域一致，不引入模型调用）。
 */
export function classifyTaskCategoryFromText(text: string): RouteTaskCategory {
  const input = text.trim();
  if (!input) return 'general';
  if (/(翻译|translate|translation|本地化|localize)/i.test(input)) {
    return 'translation';
  }
  if (
    /(调研|研究|对比|竞品|文献|资料|research|survey|investigate|compare\s+sources)/i.test(
      input
    )
  ) {
    return 'research';
  }
  if (
    /(修复|实现|重构|代码|函数|组件|接口|bug|fix|implement|refactor|test|测试)/i.test(
      input
    )
  ) {
    return 'coding';
  }
  if (/(验证|验收|回归|verify|verification|acceptance)/i.test(input)) {
    return 'verification';
  }
  if (/(探索|排查|定位|explore|exploration)/i.test(input)) {
    return 'explore';
  }
  if (/(计划|plan|roadmap)/i.test(input)) {
    return 'plan';
  }
  if (/(规划|架构|方案|设计|拆解|architecture|design)/i.test(input)) {
    return 'agent';
  }
  return 'general';
}
