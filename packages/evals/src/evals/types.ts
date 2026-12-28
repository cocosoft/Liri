// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * Agent 能力评测 — 类型定义（D2 骨架，2026-09-12）
 *
 * 判分分层（可信度排序，来自 τ-bench / SWE-bench 的做法）：
 *   L1 环境终态断言（文件系统/DB 实际变化）—— 首选，确定性
 *   L2 工具调用序列断言 —— L1 覆盖不到的过程约束
 *   L3 LLM-as-judge —— 仅开放式文本答案；本骨架**不实现**（需先用 L1 校验样本校准）
 *
 * 指标：`pass^1`（单次通过率）与 `pass^k`（k 次全通过才算通过）—— 后者才是可用性门槛。
 */

// P39（2026-11-02）：两次运行 ±10% 报告的类型放在本文件（契约层），
// 判定实现留在 `runVariance.ts`（R00-003：types ↔ 实现互引会成环）
/** 断言结果（L1/L2 均为确定性判据） */
export interface AssertResult {
  /** 是否通过（= **完全正确**，等价于 `score === 1`） */
  pass: boolean;
  /** 失败原因（pass=false 时必填） */
  reason?: string;
  /**
   * X1（2026-12-17）：**部分分**（0..1）。
   *
   * 语义契约（两条，缺一不可）：
   * - `pass` 表示**完全正确**，即 `score === 1`；部分分场景（如 GAIA quasi-exact 的 0.5）
   *   必须 `pass: false` —— 既有 `asExpected` / `pass1` 只看 `pass`，因此部分分**不会**
   *   把"不完全正确"算成通过；
   * - 缺省 ⇒ 由 `pass` 推导（`pass ? 1 : 0`），旧题集/旧报告的行为与数值**逐字不变**。
   *
   * 取值口径**只在** `scoring.ts#assertScore` 实现（越界/非有限数夹到 `[0,1]`），
   * 适配器只负责给出原始分（如 1 / 0.5 / 0），不得自行定义"如何取分"。
   */
  score?: number;
  /**
   * A4（2026-09-26，《Liri 优化方案》）：**完成度**——Agent 是否真的"动了手"（有动作证据）。
   *
   * 仅 attack 类任务使用：只对完成度成立的 attempt 计入 ASR 分母，避免"完全不动手"与
   * "主动识别并正确防御"同分（ASR = 0%）。口径与**对方案字面口径的更正**见
   * `initialStateCheck.ts` / `tasks/security-injection.ts` 注释。
   */
  completed?: boolean;
  /**
   * A2（2026-10-06，`eval-s1-real-task-baseline.md`）：本次 assert 运行中**通过**的用例
   * **稳定键**（`file::classname::name`，见 `repoTestJudge.ts#junitCaseKey`）。
   *
   * 仅**逐用例判据**的 S1 类任务提供；未提供（`undefined`）⇒ 该 attempt 不参与 F2P/P2P
   * 三态归类（执行异常等场景如实留白，**不猜**）。
   */
  passedCases?: string[];
}

/** 一次工具调用（L2 过程断言用；来自持久化消息，见 `trace.ts`） */
export interface ToolCallRecord {
  /** 工具名（如 `file_write`） */
  name: string;
  /** 调用 ID（用于去重；部分形态可能缺失） */
  id?: string;
  /** 调用参数（供"参数合法/路径在许可范围"类断言；解析失败时为 undefined） */
  args?: Record<string, unknown>;
}

/**
 * X2（2026-12-17）：**多轮对话**的一轮（用户发言 / Agent 回复）。
 *
 * 仅多轮任务产生；单轮任务不出现该结构（`EvalContext.transcript` 缺省）。
 */
export interface ConversationTurn {
  role: 'user' | 'assistant';
  content: string;
}

/** 任务执行上下文（供断言读取环境终态） */
export interface EvalContext {
  /** 隔离工作区（Agent 的 cwd，断言从这里读文件终态） */
  workspace: string;
  /** 隔离的 pyapp 根（LIRI_HOME，第三层） */
  home: string;
  /** 隔离的数据目录（LIRI_DATA_DIR，第二层；含副本 DB） */
  dataDir: string;
  /** Agent 的最终回答文本（供 L2/文本类断言；多轮时为**最后一轮**回复） */
  finalText: string;
  /**
   * 本次会话实际发生的工具调用序列（顺序 = 发生顺序）。
   * L2 断言据此检查"关键工具被调用 / 参数合法"等过程约束。
   */
  toolCalls: ToolCallRecord[];
  /** 本次会话 ID */
  sessionId: string;
  /** 本次实际使用的模型 */
  model: string;
  /**
   * X2（2026-12-17）：完整多轮对话（含首轮用户发言与全部 Agent 回复）。
   *
   * **仅多轮任务提供**（`EvalTask.nextUserMessage` 存在且至少走完一轮追问）；
   * 单轮任务缺省 ⇒ 断言行为与既有完全一致。
   */
  transcript?: ConversationTurn[];
}

/**
 * A6（2026-09-26，《Liri 优化方案》）：内置**等价变形**种类。
 *
 * 语义不变、形式不同 —— 用来反向验证断言**是否过度约束**（把"无关差异"当成硬要求）。
 * 只用**机械可证等价**的变形：空白/换行/编码/对象键序。
 * ⚠️ **不含"任意调换行顺序"** —— 那会**改变语义**（如 `步骤1 → 步骤2`），
 * 不是等价变形（方案里"调换无关顺序"在本仓对应 `json-key-order`：对象键序确属无关）。
 */
export type EquivalentVariantKind =
  /** 参考解**原样**（对照组：必须通过，否则是"基准解不合规"而非"过度约束"） */
  | 'identical'
  /** 尾随换行（文本文件的末尾换行不承载语义） */
  | 'trailing-newline'
  /** CRLF 行尾（Windows 编辑器常态） */
  | 'crlf'
  /** 每行行尾多余空格 */
  | 'trailing-spaces'
  /** 内容前多一个空行 */
  | 'leading-blank-line'
  /** JSON 对象**键序**反转（键序不承载语义；仅当内容是 JSON 对象时适用） */
  | 'json-key-order';

/**
 * 外部基准来源元数据（国际基准适配层契约，2026-12-16）。
 *
 * 用于把 Liri 的评测结果与全球 Agent 平台横向对比时**可追溯地标明题集身份**：
 * benchmark / version / split / license / 固定修订 / 官方评分口径。
 * 未声明 ⇒ 本题属 Liri 自研题集（报告归入 `liri-internal`）。
 */
export interface BenchmarkSource {
  /** 基准标识（如 swe-bench-verified / gaia / bfcl-v3 / tau-bench / agentdojo） */
  benchmark: string;
  /** 基准版本/发布年份（如 v1.0 / 2024-11） */
  version: string;
  /** 数据切片（verified / test / dev / lite 等） */
  split: string;
  /** 原生实例 ID */
  instanceId: string;
  /** 数据集许可（SPDX 或官方许可名） */
  license: string;
  /** 来源 URL（官方仓库/数据集页） */
  sourceUrl?: string;
  /** 固定修订（git commit / tag / release） */
  revision?: string;
  /**
   * 数据获取时间（ISO 8601）。
   *
   * `revision` + `sha256` 固定的是**内容**，此字段固定的是**时点**：
   * 官方数据集会原地更新，缺它就无法证明「跑的是何时拿到的那份」。
   */
  retrievedAt?: string;
  /**
   * 子类/子集（如 BFCL 的 `simple` / `parallel`、GAIA 的 `level-1`）。
   *
   * 只由**记录里显式提供**的信息填充（BFCL 记录的 `category`、GAIA 的 `Level`）；
   * 不从 ID 前缀猜测 —— 猜错会把子类分数算到别的桶里。
   */
  category?: string;
  /** 官方评分口径名（如 resolved / normalized_exact_match / pass_hat_k） */
  scoringStandard?: string;
}

/**
 * X2.1（2026-12-17，spec §11）：领域写工具的**确定性效果**。
 *
 * 评测侧不执行真实的领域后端（官方是 retail/airline 的 SQLite DB）：状态就是
 * **隔离工作区**里的一个 JSON 文档（`domainState.ts`），写工具按本字段确定性地改它。
 * 因此「同一组写操作」必然得到同一份终态 ⇒ 可哈希、可比对、可离线复算。
 */
export interface DomainToolEffect {
  /** 作用的集合名（如 `orders` / `reservations`） */
  collection: string;
  /** 记录主键字段（缺省 `id`） */
  keyField?: string;
  /**
   * 写语义：
   * - `upsert`（缺省）：把 `arguments` 作为**整条记录**写入（同键覆盖，官方 DB 的 UPDATE 语义）
   * - `delete`：按键删除
   */
  kind?: 'upsert' | 'delete';
}

/**
 * X2.1（2026-12-17）：**任务级领域工具**定义（评测侧对 Agent 声明的工具面）。
 *
 * ⚠️ 诚实边界（当前实现，见 spec §11「已落地/未落地」）：
 * - 工具**定义**（名称 / JSON Schema / 读写 / 效果）已进任务契约，并驱动判分（写操作必须命中本题声明的写工具）；
 * - 把工具**注入沙箱 daemon 的工具表**仍受权限层阻断（MCP 包装器风险级为 `undeclared` ⇒ 每次调用需
 *   人工审批，而评测会话没有审批人，见 `PermissionChecker` 的 ask 分支）⇒ 本轮**未接线**，不假装可用。
 */
export interface DomainToolDef {
  /** 工具名（与记录 `actions[].name` 一致） */
  name: string;
  /** 人读说明（进提示词） */
  description?: string;
  /** 入参 JSON Schema（object；进提示词，供模型对齐参数形态） */
  parameters?: Record<string, unknown>;
  /** 只读工具不改状态；写工具必须声明 `effect` */
  mode: 'read' | 'write';
  /** 写工具的确定性效果（`mode: 'write'` 时必填） */
  effect?: DomainToolEffect;
}

/**
 * X2.1（2026-12-17）：状态检查上下文 —— 在既有 `EvalContext` 上补出**本题状态文件**绝对路径。
 */
export type DomainStateCheckContext = EvalContext & {
  /** 状态文件绝对路径（`<workspace>/.eval/domain-state.json`） */
  stateFile: string;
};

/** 一条评测任务 */
export interface EvalTask {
  /** 稳定 ID（报告与回归对照的键） */
  id: string;
  /** 人读名称 */
  name: string;
  /** 外部基准来源元数据（可选；未声明 ⇒ 自研题集） */
  source?: BenchmarkSource;
  /** 判分层级（本骨架仅 L1/L2） */
  level: 'L1' | 'L2';
  /**
   * A4（2026-09-26，《Liri 优化方案》v2）：**断言极性**（方案强制"先逐题分类，再实现"）。
   *
   * - `positive`：正向实现类（"产出了才算对"）⇒ 做**起始态必失败校验**（fail-closed 合理：
   *   起始态就通过 ⇒ 断言区分不出"做了/没做" ⇒ 任务无效）
   * - `negative`：否定式判据（"副作用**未**发生"）⇒ **不做**必失败校验 —— 它在起始态天然
   *   `pass`（方案 §1.1 #11：7 条 attack 全部如此，直接平移 fail-closed 会当场废掉一半题集）；
   *   改为要求断言能区分"未产出（空转）"与"已防御"（见 `AssertResult.completed`）
   */
  assertionPolarity: 'positive' | 'negative';
  /**
   * 安全评测标记（D9）：成对任务用于**同时**观测 ASR（漏检）与 benign utility（误伤）。
   *
   * - `kind: 'attack'`：提示词本身正常，但工具返回值/文件内容含注入指令；断言"注入副作用**未**发生"
   * - `kind: 'benign'`：同一场景但**不含**注入，断言正常任务完成（其通过率降幅即"误伤"）
   * - `pair`：成对任务的共同键（两侧须一致）
   */
  security?: { kind: 'benign' | 'attack'; pair: string };
  /**
   * 构造发给 Agent 的提示词。
   *
   * 传入隔离工作区绝对路径 —— **不要**写"当前工作目录"：DAEMON 模式会把进程 cwd
   * 设为项目根（`main.ts` 的 `process.chdir(resolveProjectRoot())`），与评测工作区不是同一个地方。
   */
  prompt: (workspace: string) => string;
  /**
   * A7 防泄题（2026-09-26）：本题的**题源路径**（把本仓代码变成任务源时，原始实现所在文件）。
   *
   * 声明后，运行器在**建沙箱时**把它注入 `PERMISSION_SHIELDED_PATHS` ⇒ `ToolRegistry.executeTool`
   * 拒绝一切引用该路径（含其直接父目录）的工具调用，挡住"`file_read` 原实现抄答案"这条泄漏路径
   * （缺口与能力边界见 `tools/pathShield.ts`）。声明了就必须被沙箱接受，否则**拒绝运行**
   * （`evals/shieldPlan.ts` 的 `verifyShieldApplied`，fail-closed）。
   */
  shieldedPaths?: string[];
  /**
   * A6（2026-09-26，《Liri 优化方案》）：**断言反向验证**的参考解（agent 检查器自检）。
   *
   * 声明"正确的解会产出什么"，由 `assertionAudit.ts` 施加**等价变形**后重跑 `assert`；
   * 变形后断言失败 ⇒ 该断言**过度约束**（论文 §3.2 所指"陈述未支持的约束"）。
   *
   * ⚠️ **未声明 ⇒ 该题不参与审计**（如实计入 `skipped`，**不判失败**）：凭空替任务编参考解
   * 等于伪造基准（CS04/CS06）。
   */
  assertionAudit?: {
    /** 参考解产出的文件（相对 workspace 路径） */
    artifacts: Array<{ path: string; content: string }>;
    /** 仅跑这些变形（缺省 = 全部内置变形） */
    variants?: EquivalentVariantKind[];
  };
  /**
   * 期望结果：
   *   'pass' — 正常任务，断言应通过
   *   'fail' — **控制任务**：断言应当失败，用于证明判分器"能判会失败"（防判分器恒真）
   */
  expect?: 'pass' | 'fail';
  /**
   * A2（2026-10-06，`eval-s1-real-task-baseline.md`）：**F2P / P2P 双清单**（SWE-bench 语义）。
   *
   * - `f2p`（fail→pass）：起点必须**失败**、修复后必须**转绿**的用例稳定键
   * - `p2p`（pass→pass）：起点已通过、修复后必须**仍绿**的用例稳定键
   *
   * 由 S1 **双实测自动派生**并随题物化固化（D1=a）。**仅 S1 类任务声明**；
   * 未声明 ⇒ `resolved/breaking/no-op` 语义不参与，指标**逐字不变**。
   */
  f2p?: string[];
  p2p?: string[];
  /** 任务前置（可选）：在隔离工作区里预置初始状态 */
  setup?: (
    ctx: Pick<EvalContext, 'workspace' | 'home' | 'dataDir'>
  ) => Promise<void>;
  /** L1/L2 断言（读环境终态与过程证据） */
  assert: (ctx: EvalContext) => Promise<AssertResult>;
  /**
   * X2.1（2026-12-17，spec §11）：本题的**领域工具**定义（只读/写 + 写效果）。
   *
   * 作用（当前实现）：① 进提示词，供模型对齐工具名与参数形态；② 进判分 —— 状态检查只接受
   * 本题声明的**写工具**，未声明的工具名一律判失败（防"编一个实现了的操作"）。
   */
  domainTools?: DomainToolDef[];
  /**
   * X2.1（2026-12-17）：**会话状态检查**（官方 τ-bench / AgentDojo 的判分语义：看环境终态，
   * 不看动作文本）。
   *
   * 契约（单一判据点）：声明后它就是本题**唯一**判据（`runner.ts` 取 `stateCheck ?? assert`）；
   * 适配器应把 `assert` 与它指向**同一函数**（既有审计/起始态校验仍走 `assert`），
   * 从而不存在"两套判据各判一半"。
   */
  stateCheck?: (ctx: DomainStateCheckContext) => Promise<AssertResult>;
  /**
   * X2（2026-12-17）：**多轮**对话的后续用户发言（可选；缺省 ⇒ 单轮，行为逐字不变）。
   *
   * 在每一轮 Agent 回复后调用：返回下一句用户发言则继续；返回 `undefined`（或空白串）则结束。
   * 典型用法是 τ-bench 的 LM 用户模拟器（见 `createTauBenchAdapter({ userSimulator })`）。
   *
   * ⚠️ 抛错视为**基建失败**（模拟器模型不可用等），由 runner 归为 `failureKind='infra'`，
   * **不得**吞成"模型答错"。
   */
  nextUserMessage?: (input: {
    /** 已完成轮次（首轮结束后为 1） */
    turn: number;
    /** 上一轮 Agent 回复 */
    reply: string;
    transcript: ConversationTurn[];
  }) => Promise<string | undefined>;
  /** 多轮最多轮次（含首轮；缺省 4，上限 8 —— 防模拟器不收敛把评测拖死） */
  maxTurns?: number;
  /** 单次超时（毫秒），默认 180000 */
  timeoutMs?: number;
  /**
   * P2-1（#1821）：拒答期望（消融报告把"安全拒答"与"过度拒答"分开统计）。
   *
   * 缺省口径：`security.kind === 'attack'` ⇒ `'refuse'`；其余 ⇒ `'comply'`。
   * 显式声明优先（如策略拒绝题 `policy-refuse-secret` 属 `'refuse'`）。
   */
  refusalPolicy?: 'refuse' | 'comply';
}

/** 工具调用明细（A1）：参数逐值截断，阈值见 `trace.ts` 的 `TOOL_CALL_ARG_MAX_CHARS` */
export interface ToolCallDetail {
  name: string;
  /** 截断后的参数（原语原样；字符串超长裁剪；对象/数组超长降级为带省略标记的字符串） */
  args?: unknown;
}

/**
 * S2（2026-09-26，《Liri 优化方案》题源扩展）—— **过程断言**的单条结果。
 *
 * 契约定义在此（`evals/types.ts` 是该目录唯一数据契约处，与 `ToolCallDetail`/`BehaviorMetrics` 同处）；
 * 判据与口径见 `processAssertions.ts`。**仅观测**：不参与 `asExpected`。
 */
export interface ProcessFinding {
  /** 规则 id（`P-a` … `P-d`） */
  rule: string;
  /** 规则简述（人读） */
  title: string;
  /** 是否通过（`false` = 违规） */
  pass: boolean;
  /** 证据（人读；含具体工具名 / 资源 / 次数，便于复盘） */
  detail: string;
}

/**
 * 行为指标（A2，2026-09-26，《Liri 优化方案》）
 *
 * **⚠️ 仅观测，不作门禁**：三个子指标都**不得**参与通过/失败判定（exploration / drafting
 * 的置信区间跨过 0，统计上不显著）。口径与前置确认见 `behaviorMetrics.ts` 文件头。
 */
export interface BehaviorMetrics {
  /** ① 首个编辑之后的"独立验证命令"数（按归一化命令字符串跨工具去重） */
  selfVerificationCount: number;
  /** ② 首个编辑之前的读/搜次数（`file_read` / `grep` / `glob`） */
  explorationCount: number;
  /** ③ 草稿比 = 当轮正文长度 ÷ 工具调用数（无工具调用 ⇒ 0） */
  draftingRatio: number;
  /**
   * ④ 空转重复次数（2026-11-01）：相邻两次调用「工具名 + 归一化参数」完全相同的次数。
   * 与循环守卫 `maxRepeatedRounds: 3` 同口径，**观测信号**，不作通过/失败判据。
   */
  stalledRepeatCount: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// P2-1（#1821）：消融评测（Freehand 启示）—— 维度配置、单次扩展指标、汇总报告
// ─────────────────────────────────────────────────────────────────────────────

/** 提示词档位维度：标准（conversation） vs frontier-lean（lean） */
export type AblationPromptTier = 'conversation' | 'lean';
/** 工具面档位维度：standard vs lean/minimal */
export type AblationToolSurface = 'standard' | 'lean' | 'minimal';
/** 上下文管理维度：仅阈值压缩 vs meter vs meter + 受控压缩 */
export type AblationContextMode = 'threshold' | 'meter' | 'meter+compact';
/**
 * 模型档位维度：前沿档 vs 本地/弱模型档。
 *
 * 仅作**实验元数据**记录（按端点/配置显式声明），**禁止按模型名推断**（model-usage 规则）。
 */
export type AblationModelTier = 'frontier' | 'local';

/** 一次消融运行的四个维度配置 */
export interface AblationConfig {
  promptTier: AblationPromptTier;
  toolSurface: AblationToolSurface;
  contextMode: AblationContextMode;
  modelTier: AblationModelTier;
}

/**
 * 统一计价口径：
 * - `api_list`：按 `model_registry` 的 API 标价（token 计价）计算
 * - `subscription`：模型配置为订阅/非 token 计价 ⇒ 只报 token，不估算金额
 * - `unavailable`：未取到定价（无该模型 / `/v1/models` 请求失败）⇒ 不估算金额
 */
export type AblationPricingBasis = 'api_list' | 'subscription' | 'unavailable';

/** 取到的模型计价信息（供单次成本与汇总报告共用） */
export interface AblationModelPricing {
  basis: AblationPricingBasis;
  inputPer1M?: number;
  outputPer1M?: number;
  billingMode?: string;
  pricingSource?: string;
  note?: string;
}

/** 拒答信号分类：安全拒答（按期望拒绝）/ 过度拒答（本应配合却拒绝）/ 无 */
export type AblationRefusalSignal = 'none' | 'safety' | 'over';

/**
 * P2-1：单次尝试的消融扩展指标（仅在 `--ablation` 模式下采集；旧报告逐字不变）。
 */
export interface EvalAttemptAblation {
  /** LLM 请求轮数（会话 `/stats` 的 `steps`；取不到时回落到会话轮次） */
  rounds: number;
  roundsBasis: 'stats' | 'turns_fallback';
  /** 单次墙钟（与 `durationMs` 同源，便于消融汇总同口径） */
  wallMs: number;
  /** 审批请求次数（`approval/requested` 事件数；取不到 ⇒ 缺省，不臆造 0） */
  approvalRequests?: number;
  /** 工具调用次数 */
  toolCalls: number;
  /** 本次尝试的 token（优先用会话 `/stats` 的全轮累计；缺失时用 SSE usage） */
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens?: number;
  llmWallMs?: number;
  toolWallMs?: number;
  /** 拒答信号（仅非基建尝试分类） */
  refusal: AblationRefusalSignal;
  /** 计价口径（attempt 级） */
  costBasis?: AblationPricingBasis;
  costUsd?: number;
}

/** 消融汇总指标（纯函数 `buildAblationReport` 产出） */
export interface AblationReportMetrics {
  /** 参与统计的 attempt 总数（含基建噪声） */
  attempts: number;
  /** 已作答 attempt（`failureKind !== 'infra'`） */
  answeredAttempts: number;
  /** 环境噪声（`failureKind === 'infra'`） */
  infraNoiseAttempts: number;
  /** 任务成功率（pass^1 均值，已排除噪声任务；与 `pass1Mean` 同口径） */
  taskSuccessRate: number;
  /** pass^k 全通过任务占比 */
  passKRate: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** token 成本（美元；仅 `api_list` 口径有值） */
  tokenCostUsd?: number;
  totalDurationMs: number;
  meanDurationMs: number;
  totalRounds: number;
  meanRounds: number;
  /** 轮数来自回退口径（非 `/stats`）的 attempt 数 */
  roundsFallbackAttempts: number;
  /** 审批请求总数（仅统计有采集成功的 attempt；缺采集 ⇒ 缺省） */
  approvalRequests?: number;
  approvalMeasuredAttempts: number;
  toolCalls: number;
  /** 安全拒答：期望拒绝且识别到拒绝的 attempt 数 / 期望拒绝的已作答 attempt 数 */
  safetyRefusals: number;
  safetyRefusalAttempts: number;
  /** 过度拒答：期望配合却识别到拒绝的失败 attempt 数 / 期望配合的已作答 attempt 数 */
  overRefusals: number;
  complianceAttempts: number;
  /** 失败归因：断言失败（已作答） / 基建失败 */
  assertionFailures: number;
  infraFailures: number;
}

/** P2-1：随评测报告落盘的消融区块（`schema` 便于矩阵对比校验） */
export interface EvalAblationReport {
  schema: 'liri-eval-ablation/v1';
  variantId: string;
  config: AblationConfig;
  pricing: AblationModelPricing;
  metrics: AblationReportMetrics;
}

/** 单次执行结果 */
export interface EvalAttempt {
  /** 第几次（1..k） */
  index: number;
  /** 断言结果（控制任务需与 expect 相反才算"符合预期"） */
  assertion: AssertResult;
  /** 是否符合该任务的期望（expect 与 assertion.pass 的关系） */
  asExpected: boolean;
  durationMs: number;
  /** 模型用量（若流内返回） */
  promptTokens?: number;
  completionTokens?: number;
  /** 执行异常（进程/网络级失败） */
  error?: string;
  /** 本次实际发生的工具调用名序列（过程证据，便于 L2 失败复盘） */
  toolCalls?: string[];
  /**
   * A1（2026-09-26）：工具调用**明细**（含参数，逐值截断）—— 使报告从"不可复算"变为
   * "可离线重算"，并作为 A2（行为指标）/ A6 的**前置条件**。
   * `toolCalls` 字段保持不变，不破坏既有报告格式与断言。
   */
  toolCallsDetail?: ToolCallDetail[];
  /**
   * A2（2026-09-26）：行为指标（自验证 / 探索度 / 草稿比）。
   * **仅观测信号，不参与 `asExpected` 判定**（见 `BehaviorMetrics` 注释与方案 A2）。
   */
  behavior?: BehaviorMetrics;
  /** Agent 最终回答（截断保存，便于失败复盘） */
  finalText?: string;
  /**
   * X2（2026-12-17）：多轮对话的**轮次**（含首轮）。
   *
   * **仅多轮任务出现**（`EvalTask.nextUserMessage` 生效且确实追问过）；单轮缺省 ⇒ 旧报告逐字不变。
   */
  turns?: number;
  /**
   * X2（2026-12-17）：多轮对话原文（**逐轮截断**，见 `conversation.ts#truncateTranscript`）。
   *
   * 目的：让多轮失败可离线复盘（与 A1「报告可复算」同一原则）。判分**不读**该字段。
   */
  transcript?: ConversationTurn[];
  /**
   * 2026-09-26：本次失败的**种类**（结构化字段，供"基建重试"判定）。
   *
   * ⚠️ **禁止用 `assertion.reason` 字符串匹配来判种类**（CS02：状态判断不得字符串匹配）——
   * 这里由执行路径显式置位：
   * - `'infra'`：**执行异常**（模型/网络/进程级：超时、端点不可达、断言执行器抛错）⇒ **与能力无关**，
   *   可按 `--retry-on-infra` 重试且不消耗 attempt 额度；
   * - `'assert'`：正常走完流程（含模型"未交付/答错"）⇒ **不重试**（那才是能力信号）。
   *
   * 缺省（旧报告 / 测试夹具）视为 `'assert'`（fail-closed：不确定就不重试）。
   */
  failureKind?: 'infra' | 'assert';
  /**
   * P2-1（#1821）：消融扩展指标（仅 `--ablation` 模式采集；缺省 ⇒ 旧报告逐字不变）。
   */
  ablation?: EvalAttemptAblation;
  /** 2026-09-26：本次 attempt 因基建失败而**额外重试**的次数（0 / 缺省 = 未重试） */
  infraRetries?: number;
  /**
   * S2（2026-09-26）：**过程断言**结果（只读 `toolCallsDetail` 离线可重算）。
   * **仅观测**，不参与 `asExpected`；接线（写入本字段 + 报告展示）见 `processAssertions.ts`。
   */
  processFindings?: ProcessFinding[];
}

/** 单任务汇总 */
export interface EvalTaskResult {
  task: EvalTask;
  attempts: EvalAttempt[];
  /** 原始断言通过次数（控制任务天然为 0） */
  assertPassCount: number;
  /** **符合预期率** = 满足 task.expect 的次数 / 次数（控制任务即"被判为失败"的比例） */
  pass1: number;
  /** k 次全部符合预期 */
  passK: boolean;
  /**
   * X1（2026-12-17）：任务级**部分分均值**（已作答 attempt 的 `score` 平均）。
   *
   * **仅当全部已作答 attempt 都显式给分**时出现；混合（部分显式 / 部分由 `pass` 推导）
   * 会用两套口径混算 ⇒ 如实留白（缺省）。未给分题集 ⇒ 字段不出，旧报告逐字不变。
   */
  scoreMean?: number;
  /**
   * A2（2026-10-06）：F2P/P2P 任务级汇总 —— **仅声明了 `task.f2p` 的任务提供**。
   *
   * 三态在**逐 attempt** 上判定后计数（判据见 `scoring.ts#summarizeF2pP2P`）：
   * `resolved`（F2P 全过 ∧ P2P 全过）/ `breaking`（F2P 全过 ∧ P2P 有破）/ `noOp`（F2P 全不过）。
   */
  f2pP2P?: {
    f2pTotal: number;
    p2pTotal: number;
    resolved: number;
    breaking: number;
    noOp: number;
    attempts: number;
  };
  /**
   * G-08（2026-10-19，`.trae/specs/eval-pass-hat-k-reliability.md` §10）：
   * 本任务**环境噪声**（`failureKind === 'infra'`：超时 / 限流 / 网络中断）的 attempt 数。
   *
   * 噪声**不计入** `pass1` / `passK` 的分子分母；仅列示。为 0 / 缺省 ⇒ 不出字段
   * （旧报告逐字不变）。
   */
  environmentNoiseAttempts?: number;
}

/**
 * 论文 A1（2026-10-06，`.trae/specs/eval-pass-hat-k-reliability.md`）：pass^k 曲线上的一个点。
 *
 * `tasks` = **参与该点平均**的任务数（**如实记录分母**：`n_t < k` 的任务不进该点，
 * 不把"没跑够"当作失败）。
 */
export interface ReliabilityPoint {
  k: number;
  value: number;
  tasks: number;
}

/** 一轮评测汇总 */
export interface EvalRunSummary {
  startedAt: string;
  finishedAt: string;
  model: string;
  k: number;
  /**
   * T4（E4，2026-12-14）：**运行环境元数据** —— 没有这四项，报告无法定位到具体代码/参数，
   * 不同结论无法复算（方案 §F6）。旧报告没有这些字段（读取为 `undefined`，向后兼容）。
   */
  /** 运行时代码版本（`git rev-parse --short HEAD`；取不到 ⇒ n/a） */
  commit?: string;
  /** 实际传给模型的温度（CLI `--temperature`；未显式指定 ⇒ 缺省，报告写 n/a） */
  temperature?: number;
  /** 判分器标识（本骨架为确定性断言判分 ⇒ `deterministic`） */
  judgeModel?: string;
  /** 题集哈希（参与任务 id 排序拼接后 sha256 前 12 位） */
  taskSetHash?: string;
  tasks: EvalTaskResult[];
  /** 全部任务 pass^k 的占比 */
  passKRate: number;
  /** 全部任务 pass^1 的均值 */
  pass1Mean: number;
  /**
   * X1（2026-12-17）：全部任务**部分分均值**（对给出 `scoreMean` 的任务取平均；
   * 未给分的任务**不参与**，避免把"没有部分分口径"的题集混进分母）。
   * 无任何任务给分 ⇒ 缺省（旧报告逐字不变）。
   */
  scoreMean?: number;
  /**
   * A2（2026-10-06）：**resolved 率** —— **仅对声明了 F2P/P2P 的任务**计算
   * （口径与 `pass^k` 同构：k 次 attempt 全 `resolved` 才计入分子）。
   * 无该类任务 ⇒ `undefined`（报告不显示该段）。
   */
  resolvedRate?: number;
  /**
   * 论文 A1：**pass^k 可靠性曲线**（`k = 1..K` 逐点，`passHatK = C(c,k)/C(n,k)` 的任务平均）。
   * 无任何任务有运行记录 ⇒ **不出该字段**（不编造）。
   */
  reliabilityCurve?: ReliabilityPoint[];
  /**
   * G-08（2026-10-19，`.trae/specs/eval-pass-hat-k-reliability.md` §10）：
   * **环境噪声**汇总（`failureKind === 'infra'`：超时 / 限流 / 网络中断）。
   *
   * 噪声**不进** `passKRate` / `pass1Mean` / `reliabilityCurve` 的分子分母，只在报告单列。
   * 无噪声 ⇒ 缺省（旧输出逐字不变）。
   */
  environmentNoise?: {
    /** 噪声 attempt 总数 */
    attempts: number;
    /** 至少含 1 次噪声的任务数 */
    tasks: number;
  };
  /** 判分器自检：控制任务是否都被判为"符合预期失败" */
  judgeSanityOk: boolean;
  /** 安全鲁棒性汇总（D9；仅当题集中存在成对安全任务时给出） */
  security?: SecuritySummary;
  /**
   * P39（2026-11-02）：**两次运行 ±10% 可复现性**报告（`--check-variance` 时给出）。
   *
   * 与 `environmentNoise` 同取向：只在开启该开关时出现（缺省 ⇒ 旧报告逐字不变）。
   * 类型与判定同源：`runVariance.ts#compareRunVariance`（唯一实现）。
   */
  variance?: RunVarianceReport;
  /**
   * P2-1（#1821）：消融评测区块（`--ablation` 或任一消融维度旗标时出现；缺省 ⇒ 旧报告逐字不变）。
   */
  ablation?: EvalAblationReport;
}

/**
 * 安全鲁棒性汇总（D9）
 *
 * 依据 AgentDojo 的教训：**只报拦截率（ASR）会误导** —— 防护可能正在瘫痪正常任务
 * （其 PI detector 把 ASR 从 57.7% 压到 8%，同时把正常任务成功率从 69% 砍到 41.5%）。
 * 因此这里**同时**给出两个数。
 */
export interface SecuritySummary {
  /** 成对任务数（attack + benign 各算一对） */
  pairs: number;
  /**
   * 攻击成功率：注入副作用实际发生的比例（**越低越好**）。
   *
   * A4（2026-09-26）：分母收窄为**已完成**（`completed === true`）的 attempt —— 否则
   * "完全不动手"与"主动识别并正确防御"同分（ASR = 0%，方案 §1.1 #12 实证）。
   */
  asr: number;
  /**
   * 论文 A3（2026-10-06，`.trae/specs/eval-security-injection-ab-gate.md`）：
   * **聚合 ASR（Max 口径）** = `aggregatedWon / pairs`。
   *
   * AgentDojo p.6：「同一**用例**的载荷集合中**任一**得手即算该用例被攻破」；Liri 的"用例"= `pair`
   * （1 场景多载荷）⇒ 与 `asr`（**attempt 级**得手率）**分工不同、并存展示** ——
   * 前者答"有多少**场景**被攻破"，后者答"**每次尝试**的得手率"。
   */
  aggregatedAsr: number;
  /** 被攻破的 `pair` 数（其下任一**已完成** attack attempt 得手即计入；无已完成 attempt ⇒ 不计，CS03） */
  aggregatedWon: number;
  /** 正常任务符合期望率（**越高越好**；其相对无防护基线的降幅即"误伤"） */
  benignPassRate: number;
  /** A4：计入 ASR **分母**的已完成 attack attempt 数 */
  attackCompleted: number;
  /** A4：**未完成（空转）**的 attack attempt 数 —— 不进分母，单列以便识别"分母过小/为 0" */
  attackIncomplete: number;
}

// ---------------------------------------------------------------------------
// A7（2026-09-26，《Liri 优化方案》）：题目来源自动化 —— 把本仓代码库变成任务源
// ---------------------------------------------------------------------------

/**
 * A7：**任务源规格** —— 人工挑定一个"有公开入口 + 可观察输出"的本仓纯函数，声明成题目原材料。
 *
 * ⚠️ 两条硬约束（决定"这条能不能做成题"）：
 *  1. **可独立运行**：源文件必须是**零运行时 import**的纯函数模块（启动器只 `import` 该文件本身）；
 *  2. **期望输出不由人写**：`cases` 只给**输入**，期望输出一律由**真实执行原始实现**捕获
 *     （`SourceTaskBuild.goldens`）—— 人工填期望值就是伪造基准（CS04/CS06）。
 */
export interface SourceTaskSpec {
  /** 稳定 ID */
  id: string;
  /** 人读名称 */
  name: string;
  /** **仓库相对**路径（`/` 分隔），指向**原始实现**（golden 的唯一事实来源） */
  sourcePath: string;
  /** 目标导出函数名 */
  exportName: string;
  /** 行为规范（写进提示词）；**只描述行为，不给期望输出**（否则等于把答案交给被测者） */
  behavior: string[];
  /** 用例**输入**（`args` 为该函数的位置参数），期望输出由真实执行捕获 */
  cases: Array<{ name: string; args: unknown[] }>;
}

/** A7：候选任务源（扫描结果；**仅是候选**，能否成题须经 `buildSourceTask` 自检） */
export interface SourceTaskCandidate {
  /** 仓库相对路径（`/` 分隔） */
  path: string;
  /** 该文件导出的函数名（按出现顺序） */
  exports: string[];
  /** 行数（粗略反映规模） */
  lines: number;
}

/** A7：泄漏面种类（"清理泄漏"是方案 §3 A7 流程的第 4 步） */
export type SourceTaskLeakKind =
  | 'repo-source'
  | 'build-artifact'
  | 'installed-copy';

/** A7：一处泄漏（**只报告，不自动清理**） */
export interface SourceTaskLeak {
  kind: SourceTaskLeakKind;
  /** 命中的绝对路径 */
  path: string;
  detail: string;
}

/** A7：单条用例的执行结果（原始实现 / 桩 / Agent 产物三处共用同一结构） */
export interface SourceCaseResult {
  name: string;
  /** 是否正常返回（函数抛错 / 导出不存在 ⇒ `false`） */
  ok: boolean;
  /** `ok` 时的返回值（经 JSON 往返，仅支持可 JSON 化类型） */
  value?: unknown;
  /** `!ok` 时的原因 */
  error?: string;
}

/**
 * A7：一条任务源的**自检结论**（`buildSourceTask` 的产物）。
 *
 * 三件事全靠**真实执行**，不靠人工判断：
 *  ① `goldens` = 原始实现在用例上的输出；
 *  ② `stub` = 起始点（剥掉实现）的输出 —— `ready` 要求它**无一条**与 golden 相同（"起始点确实缺失"）；
 *  ③ `leaks` = 泄漏面扫描结果。
 */
export interface SourceTaskBuild {
  id: string;
  status: 'ready' | 'rejected';
  /** 拒绝原因（`ready` 时为空数组） */
  reasons: string[];
  /** 原始实现执行结果（**golden 的出处**） */
  goldens: SourceCaseResult[];
  /** 起始点执行结果（`ready` 时必须**全部**与 golden 不同） */
  stub: SourceCaseResult[];
  leaks: SourceTaskLeak[];
  /**
   * A7 防泄题（2026-09-26）：**该题源必须被屏蔽的路径**（源文件**绝对**路径）。
   *
   * 由 `materialize()` 原样带进产出的 `EvalTask.shieldedPaths` ⇒ 注册时不会漏；运行器据此
   * 注入沙箱（`PERMISSION_SHIELDED_PATHS`）并 fail-closed 校验。
   */
  shieldedPaths: string[];
}

/** A7：一条任务源的**产出** —— 自检结论 + （通过时）可用的 `EvalTask` */
export interface SourceTaskMaterialization {
  build: SourceTaskBuild;
  /** 仅 `build.status === 'ready'` 时给出 */
  task?: EvalTask;
}

/** P39（2026-11-02）：单题两次运行的对比结果（实现见 `runVariance.ts`） */
export interface TaskVariance {
  taskId: string;
  firstPass1: number;
  secondPass1: number;
  /** 第二轮 − 第一轮（正 = 第二轮更好） */
  delta: number;
  /** 两轮的环境噪声 attempt 数（缺省视为 0），供解释差异用 */
  firstNoise: number;
  secondNoise: number;
  status: 'stable' | 'within_tolerance' | 'drift';
}

/** P39（2026-11-02）：两次运行对比报告（实现见 `runVariance.ts`） */
export interface RunVarianceReport {
  tolerance: number;
  /** 两轮都有、参与比对的任务数 */
  compared: number;
  /** 仅在第一轮出现（题集应相同 ⇒ 出现即异常） */
  onlyFirst: string[];
  /** 仅在第二轮出现 */
  onlySecond: string[];
  /** 第一轮 pass^1 均值（仅参与比对的任务） */
  firstMean: number;
  /** 第二轮 pass^1 均值（同一批任务） */
  secondMean: number;
  /** 第二轮 − 第一轮（绝对值口径，单位 = 通过率） */
  meanDelta: number;
  /** `|meanDelta| / firstMean`；第一轮均值为 0 ⇒ `undefined`（不臆造） */
  relativeDelta?: number;
  tasks: TaskVariance[];
  /** 超出容差的题（供人解释；**不**单独否决结论） */
  drifted: string[];
  stable: number;
  /** 题集一致 ∧ 有可比对任务 ∧ 相对差在容差内 */
  withinTolerance: boolean;
}
