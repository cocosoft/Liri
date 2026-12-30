/**
 * VerifierAgent — 制造者/检查者分离的验证器子代理
 *
 * Phase 4 新增。对标 loop-engineering patterns 中的 verifier 子代理。
 * 在 Loop 中引入独立的验证器，用更严格的指令审查工具调用结果，
 * 确保修改的正确性，降低"误修复"风险。
 *
 * 设计原则：
 *   - 默认立场：REJECT（假设修改有问题，需证明正确性）
 *   - 与制造者使用不同 temperature（通常 temperature=0，确定性输出）
 *   - 最多 3 次修复-验证循环，超过则升级
 *   - 不触发 CircuitBreaker（独立的防护层）
 *
 * 调用方通过 TAORLoopDeps.callModel 注入模型调用能力，
 * VerifierAgent 本身不持有模型客户端。
 */

import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import {
  alignChecksToCriteria,
  renderCriteriaSkeleton,
  type SuccessCriteria,
} from '@shared/utils/successCriteria';
import { parseEvaluationEnvelope } from '@shared/utils/evaluationEnvelope';
import { feature } from '@openliri/kernel';

import { recordVerifierResult } from './taor/verifierMetrics.js';

const logger = getLogger('query:verifierAgent');

// ─── 类型定义 ──────────────────────────────────────────

/** 单个检查项 */
export interface CheckItem {
  /** 检查项名称 */
  item: string;
  /** 是否通过 */
  passed: boolean;
}

/** 验证结果 */
export interface VerificationResult {
  /** 是否通过验证 */
  passed: boolean;
  /** 验证置信度 (0-1) — LLM 自评，仅作参考 */
  confidence: number;
  /** 未通过时的反馈消息（给制造者用于修复） */
  feedback?: string;
  /** 验证类型 */
  verdict: VerdictType;
  /** 子检查项列表（Phase 2b: 双指标验证） */
  checks?: CheckItem[];
  /** 检查项通过率 = passedChecks / totalChecks（客观指标） */
  checkPassRate?: number;
}

/** 验证判定类型 */
export type VerdictType = 'APPROVE' | 'REJECT' | 'ESCALATE';

/** 验证代理配置 */
export interface VerifierAgentConfig {
  /** 是否启用 */
  enabled: boolean;
  /** 最大修复-验证循环次数，默认 3 */
  maxCycles: number;
  /** 置信度阈值（低于此值视为 REJECT），默认 0.7 */
  confidenceThreshold: number;
  /** 验证超时（毫秒），默认 60_000 */
  timeoutMs: number;
  /**
   * 13-P0-1（2026-10-05，《Agentic Design Patterns》21 模式复查 P0）：
   * **降级路径 fail-closed**（默认 true）。
   *
   * 语义：验证器**自身不可用/异常/响应不可解析**时 ⇒ 返回 `passed:false`（`verdict='ESCALATE'`，
   * 交调用方按"不放行"处理），而不再降级为 `APPROVE`（原实现 = "验证器故障 ⇒ 验收通过"）。
   *
   * 灰度：不传时取 feature flag `VERIFIER_FAIL_CLOSED`（默认 true，可经 `FEATURE_VERIFIER_FAIL_CLOSED=false` 回退旧行为）。
   * 注意：`enabled=false`（用户显式关闭验证）**不受本项影响**，仍视为放行（用户已选择不验证）。
   */
  failClosed?: boolean;
  /**
   * Teamwork P2b（2026-09-06）：REJECT 时 pitfall 记录钩子（P1-2 pitfall 注册表写入点）。
   * 由上层（编排器）注入 PitfallRegistry.record；未注入 no-op——现状零变化。
   */
  recordPitfall?: (rec: {
    description: string;
    error: string;
    source: 'verifier';
    contextSig?: string;
  }) => void;
}

/** 验证输入 */
export interface VerificationInput {
  /** 当前对话消息历史 */
  messages: Array<{
    role: string;
    content: string;
    tool_calls?: unknown;
    tool_call_id?: string;
  }>;
  /** 最近一轮的工具调用结果 */
  toolResults: Array<{
    toolName: string;
    toolCallId: string;
    result?: unknown;
    error?: string;
  }>;
  /** 当前轮次 */
  turnCount: number;
  /** 会话 ID */
  sessionId: string;
  /**
   * P0-3（2026-09-06，Teamwork）：审查准则覆盖——默认本代理为"代码变更验证器"；
   * 注入本字段可切换到其他审查语义（如研究候选的对抗评审：审查对象/维度说明）。
   * 判定机制（checks 通过率 + confidence + 默认立场 REJECT）不变；未注入时行为与现状一致。
   */
  reviewGuidelines?: string;
  /**
   * 13-P0-2（2026-10-05）：**结构化验收标准**（= 判定骨架）。
   *
   * 注入后：① 提示词追加骨架（要求 `checks[]` 逐条照抄、按序、禁止增删）；
   * ② 解析后由 `alignChecksToCriteria` 对齐 —— 漏项按 `passed:false` 记（**漏项不复行**）。
   * 未注入 ⇒ 行为与现状完全一致（单指标路径）。
   */
  successCriteria?: SuccessCriteria;
  /**
   * 2026-11-07（真机取证）：单条工具结果的**证据预算**（字符）。
   *
   * 默认 500 适用于 TAOR 的「上一轮工具结果」通道；而长程任务的步骤审查传入的是
   * **整段步骤执行记录**（含多次工具调用）—— 500 会把文件读回等关键证据截掉，
   * 验证器据此判「本轮无证据」并 REJECT（真机 `pdca_mw6ck8l2`：step_2/step_3 证据齐全
   * 却连判 REJECT ⇒ 步骤假失败 ⇒ 任务 failed）。需要长证据的调用方显式提高预算。
   */
  maxCharsPerToolResult?: number;
}

const DEFAULT_CONFIG: VerifierAgentConfig = {
  enabled: true,
  maxCycles: 3,
  confidenceThreshold: 0.7,
  timeoutMs: 60_000,
};

/** issue #2464：数值/布尔配置 fail-loud 校验 */
function validateVerifierConfig(partial: Partial<VerifierAgentConfig>): void {
  if (partial.enabled !== undefined && typeof partial.enabled !== 'boolean') {
    throw new RangeError('VerifierAgent.enabled 必须是布尔值');
  }
  if (
    partial.failClosed !== undefined &&
    typeof partial.failClosed !== 'boolean'
  ) {
    throw new RangeError('VerifierAgent.failClosed 必须是布尔值');
  }
  if (
    partial.maxCycles !== undefined &&
    (!Number.isInteger(partial.maxCycles) || partial.maxCycles < 1)
  ) {
    throw new RangeError('VerifierAgent.maxCycles 必须是 >=1 的有限整数');
  }
  if (
    partial.timeoutMs !== undefined &&
    (!Number.isInteger(partial.timeoutMs) || partial.timeoutMs <= 0)
  ) {
    throw new RangeError('VerifierAgent.timeoutMs 必须是 >0 的有限整数');
  }
  if (partial.confidenceThreshold !== undefined) {
    const v = partial.confidenceThreshold;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) {
      throw new RangeError(
        'VerifierAgent.confidenceThreshold 必须是 [0,1] 有限数字'
      );
    }
  }
}

// ─── 验证提示词模板 ────────────────────────────────────

/**
 * 文本内容比较的**归一化口径**（2026-11-09，真机 `pdca_mw8g3uxp`）。
 *
 * 实测：同一份 `# PLAN_CONTENT`，首轮判 REJECT（"多一个尾部换行，字面值不相等"）、
 * 重跑一轮后判 APPROVE（"仅多出末尾换行，不影响等价"）⇒ 同一事实两个相反结论 ⇒ 白烧一轮。
 * 文件写入/读取普遍带尾部换行，验收要求"逐字等于两行"时不应因此判失败。
 */
const TEXT_COMPARE_NORMALIZATION =
  '**文本比较口径**：比较文件内容时，文件**末尾单个换行符**的差异不算不符（写入/读取规范化的常规产物）；' +
  '仅当验收标准**显式**要求"不得有尾部换行 / 逐字节相等"时才按严格比较（此类标准应报"无法判定"而非判失败）。';

/**
 * 构建验证提示词
 * 指令核心：默认拒绝，需制造者证明修改正确性
 */
function buildVerificationPrompt(input: VerificationInput): string {
  // 13-P0-2（2026-10-05）：注入结构化验收标准骨架 —— 要求 checks[] 逐条照抄、按序，禁止增删
  const criteriaSkeleton = input.successCriteria
    ? renderCriteriaSkeleton(input.successCriteria)
    : '';
  // 2026-11-07：证据预算可被调用方放宽（见 `VerificationInput.maxCharsPerToolResult`）
  const resultCap = input.maxCharsPerToolResult ?? 500;
  const toolResultsSummary = input.toolResults
    .map((tr) => {
      if (tr.error) {
        return `- ${tr.toolName}(${tr.toolCallId}): ❌ 失败 — ${tr.error}`;
      }
      let resultStr: string;
      if (typeof tr.result === 'string') {
        resultStr = tr.result;
      } else {
        try {
          const serialized = JSON.stringify(tr.result);
          resultStr = serialized === undefined ? String(tr.result) : serialized;
        } catch {
          resultStr = String(tr.result);
        }
      }
      return `- ${tr.toolName}(${tr.toolCallId}): ${resultStr.slice(0, resultCap)}`;
    })
    .join('\n');

  // P0-3（2026-09-06，Teamwork）：注入 reviewGuidelines 时切换为"审查对象+维度由
  // 调用方定义"的对抗评审模板（如研究候选方案评审）；判定机制（checks 通过率 +
  // confidence + 默认立场 REJECT）与 JSON 解析不变，仅审查语义/维度动态化。
  if (input.reviewGuidelines) {
    return [
      '## 验证任务',
      '',
      '你是严格的对抗评审员。对下方待审对象按给定审查准则逐项审查，判断其是否合格。',
      '',
      '**审查准则**：',
      input.reviewGuidelines,
      ...(criteriaSkeleton ? ['', criteriaSkeleton] : []),
      '',
      '**审查原则**：',
      '1. 默认立场是 REJECT（假设待审对象有问题，需证明其合格）',
      '2. 依据上方审查准则逐项给出 checks（item=准则要点，passed=是否满足）',
      '3. 存在明显缺陷或与任务目标不符 → REJECT，feedback 给出具体理由',
      '4. 无法确定（置信度低）→ ESCALATE',
      TEXT_COMPARE_NORMALIZATION,
      '',
      '## 待审对象',
      '',
      toolResultsSummary || '(无待审内容)',
      '',
      '## 输出格式',
      '',
      '仅输出 JSON（不要有其他内容）：',
      '```json',
      '{',
      '  "verdict": "APPROVE" | "REJECT" | "ESCALATE",',
      '  "confidence": 0.0-1.0,',
      '  "feedback": "REJECT/ESCALATE 时给出具体批评理由",',
      '  "checks": [{"item": "准则要点1", "passed": true}, {"item": "准则要点2", "passed": false}]',
      '}',
      '```',
      '',
      '**判定参考**：多数准则通过且无致命缺陷 → APPROVE（confidence >= 0.8）；半数左右通过 → ESCALATE 或 REJECT 并给理由；多数不通过 → REJECT。',
    ].join('\n');
  }

  return [
    '## 验证任务',
    '',
    '你是代码变更的验证器。你的职责是审查上一轮工具调用的结果，判断修改是否正确。',
    '',
    '**审查原则**：',
    '1. 默认立场是 REJECT（假设修改有问题，需证明其正确性）',
    ...(criteriaSkeleton
      ? [
          '',
          criteriaSkeleton,
          '',
          '（有骨架时，`checks[]` 必须且只能由上述条目构成，按原序、`item` 照抄）',
        ]
      : []),
    '2. 检查以下维度：',
    '   - 修改是否完成了用户要求的目标？',
    '   - 修改是否引入了新的错误（语法错误、类型错误、逻辑错误）？',
    '   - 修改是否破坏已有功能（回归风险）？',
    '   - 修改是否遵循了项目的编码规范？',
    '   - 是否有遗漏的边界情况？',
    '3. 如果工具调用失败，应判定为 REJECT',
    '4. 如果无法确定（置信度低），应判定为 ESCALATE',
    TEXT_COMPARE_NORMALIZATION,
    '',
    '## 本轮工具调用结果',
    '',
    toolResultsSummary || '(无工具调用)',
    '',
    '## 输出格式',
    '',
    '请用以下 JSON 格式输出（仅输出 JSON，不要有其他内容）。必须包含 checks 数组，每项对应一个检查维度：',
    '',
    '```json',
    '{',
    '  "verdict": "APPROVE" | "REJECT" | "ESCALATE",',
    '  "confidence": 0.0-1.0,',
    '  "feedback": "如果 REJECT 或 ESCALATE，提供具体的修复建议",',
    '  "checks": [',
    '    {"item": "修改是否完成目标", "passed": true},',
    '    {"item": "是否引入新错误", "passed": false},',
    '    {"item": "是否破坏已有功能", "passed": true},',
    '    {"item": "是否遵循编码规范", "passed": true},',
    '    {"item": "是否遗漏边界情况", "passed": true}',
    '  ]',
    '}',
    '```',
    '',
    '**判定规则**：',
    '- 所有工具调用成功 + 修改正确 → APPROVE, confidence >= 0.8',
    '- 有工具调用失败或修改有问题 → REJECT, 提供具体修复建议',
    '- 无法确定是否正确 → ESCALATE, confidence < 0.7',
  ].join('\n');
}

// ─── VerifierAgent ─────────────────────────────────────

export class VerifierAgent {
  private config: VerifierAgentConfig;
  /**
   * 2026-11-03：**构造期配置**（`resetConfig()` 的还原目标）。
   * 运行期 `configure()` 只改 `config`，不动本字段 ⇒ 撤销后能回到构造时的形态。
   */
  private readonly initialConfig: VerifierAgentConfig;
  /** 当前修复-验证循环计数 */
  private cycleCount: number = 0;
  /** 制造者模型调用（由 TAORLoopDeps 注入） */
  private callModel:
    | ((
        messages: Array<{ role: string; content: string }>,
        signal: AbortSignal
      ) => AsyncGenerator<{ content?: string }>)
    | null = null;

  constructor(config?: Partial<VerifierAgentConfig>) {
    if (config) validateVerifierConfig(config);
    this.initialConfig = { ...DEFAULT_CONFIG, ...config };
    this.config = { ...this.initialConfig };
  }

  /**
   * 13-P0-1（2026-10-05）：降级路径是否 **fail-closed**。
   *
   * 取值优先级：显式配置 `config.failClosed` → feature flag `VERIFIER_FAIL_CLOSED`
   * （默认 true；可经 `FEATURE_VERIFIER_FAIL_CLOSED=false` 回退旧 fail-open 行为）。
   */
  private _isFailClosed(): boolean {
    return this.config.failClosed ?? feature('VERIFIER_FAIL_CLOSED');
  }

  /**
   * 13-P1-3（2026-10-05）：**运行期更新部分配置**（供 pattern 执行配方应用）。
   *
   * 与 `reset()` 正交：不重置 `cycleCount`；未提供的字段保持原值。
   */
  configure(partial: Partial<VerifierAgentConfig>): void {
    if (partial) validateVerifierConfig(partial);
    this.config = { ...this.config, ...partial };
  }

  /**
   * 2026-11-03：**撤销运行期配方**，回到构造期配置。
   *
   * 为什么需要：`configure()` 是**合并式长期生效** ⇒ pattern 门控关闭时若只停止写入，
   * 已应用的 `failClosed / maxCycles` 会在本会话长期残留（"关"不生效）。
   * 与 `reset()`（只清 `cycleCount`）正交：本方法不动计数，只还原配置。
   */
  resetConfig(): void {
    this.config = { ...this.initialConfig };
  }

  /**
   * 设置模型调用函数（由 TAORLoop 注入）
   */
  setCallModel(
    fn: (
      messages: Array<{ role: string; content: string }>,
      signal: AbortSignal
    ) => AsyncGenerator<{ content?: string }>
  ): void {
    this.callModel = fn;
  }

  /**
   * 验证最近一轮的工具调用结果
   *
   * G-3（2026-10-18）：本方法是 **指标采集的唯一收口点** —— 主对话 TAORLoop、
   * `ReviewGate`、研究编排、`turnQualityReviewer` 的每次验证都在此计时并按
   * `input.sessionId` / `input.turnCount` 记账（见 `taor/verifierMetrics`）。
   * 采集只写内存，不参与判定 ⇒ 行为零变化；`enabled=false`（用户显式关闭验证）不记账。
   *
   * @param input 验证输入（消息历史 + 工具结果）
   * @param signal 中断信号
   * @returns 验证结果
   */
  async verify(
    input: VerificationInput,
    signal: AbortSignal
  ): Promise<VerificationResult> {
    if (!this.config.enabled) {
      return { passed: true, confidence: 1.0, verdict: 'APPROVE' };
    }
    const startedAt = Date.now();
    const result = await this._verifyInner(input, signal);
    recordVerifierResult({
      sessionId: input.sessionId,
      turn: input.turnCount,
      verdict: result.verdict,
      durationMs: Date.now() - startedAt,
      feedback: result.feedback,
      // D5（2026-11-18）：把真实产物一并记入「每会话最新结果」，供 A2A 不确定性产出方读取
      confidence: result.confidence,
      ...(typeof result.checkPassRate === 'number'
        ? { checkPassRate: result.checkPassRate }
        : {}),
    });
    return result;
  }

  private async _verifyInner(
    input: VerificationInput,
    signal: AbortSignal
  ): Promise<VerificationResult> {
    if (this.cycleCount >= this.config.maxCycles) {
      logger.warn('验证循环已达上限，强制升级', {
        sessionId: input.sessionId,
        cycleCount: this.cycleCount,
        maxCycles: this.config.maxCycles,
      });
      return {
        passed: false,
        confidence: 0,
        verdict: 'ESCALATE',
        feedback: `修复-验证循环已达上限 (${this.config.maxCycles})，需要人工介入`,
      };
    }

    if (!this.callModel) {
      logger.warn('VerifierAgent 未设置 callModel，跳过验证');
      if (this._isFailClosed()) {
        // 13-P0-1：验证器不可用 ⇒ 不放行（原为 APPROVE：「验证器不可用 ⇒ 验收通过」）
        return {
          passed: false,
          confidence: 0,
          verdict: 'ESCALATE',
          feedback:
            '验证器未配置模型（callModel 未注入），按 fail-closed 不放行；请人工确认工具结果是否正确。',
        };
      }
      return { passed: true, confidence: 0.5, verdict: 'APPROVE' };
    }

    try {
      // #2463：prompt 构造纳入 try 内且成功后再递增 cycleCount，异常走 fail-closed 不空耗配额
      const prompt = buildVerificationPrompt(input);
      const messages = [
        {
          role: 'system' as const,
          // P0-3（2026-09-06）：注入 reviewGuidelines 时以"对抗评审员"语义审查（研究候选等），
          // 否则维持默认"代码审查员"（现状零变化）
          content: input.reviewGuidelines
            ? '你是一个严格的对抗评审员。只输出 JSON。'
            : '你是一个严格的代码审查员。只输出 JSON。',
        },
        { role: 'user' as const, content: prompt },
      ];

      this.cycleCount++;
      const timeoutSignal = AbortSignal.timeout(this.config.timeoutMs);
      const combinedSignal = AbortSignal.any([signal, timeoutSignal]);

      const chunks: string[] = [];
      for await (const chunk of this.callModel(messages, combinedSignal)) {
        if (chunk.content) {
          chunks.push(chunk.content);
        }
      }

      const responseText = chunks.join('');
      const result = this._parseResponse(responseText, input.successCriteria);

      logger.info('验证完成', {
        sessionId: input.sessionId,
        turnCount: input.turnCount,
        verdict: result.verdict,
        confidence: result.confidence,
        cycleCount: this.cycleCount,
      });

      // Teamwork P2b（2026-09-06）：REJECT → pitfall 写点（P1-2 注册表；issue 蒸馏为 error）
      if (result.verdict === 'REJECT') {
        const toolName = input.toolResults[0]?.toolName ?? 'unknown';
        this.config.recordPitfall?.({
          description: `验证驳回：${toolName} 未通过对抗审查`,
          error: (result.feedback ?? '').slice(0, 500),
          source: 'verifier',
          contextSig: input.sessionId,
        });
      }

      return result;
    } catch (error) {
      await handleError(error, {
        module: 'query:verifier',
        action: '验证过程',
      });

      if (this._isFailClosed()) {
        // 13-P0-1：验证过程异常 ⇒ 不放行（原为 APPROVE：「验证器故障 ⇒ 验收通过」）
        return {
          passed: false,
          confidence: 0,
          verdict: 'ESCALATE',
          feedback: `验证过程异常（${String(error).slice(0, 100)}），按 fail-closed 不放行；请人工确认工具结果是否正确。`,
        };
      }
      // 回退旧行为（fail-open；仅当显式关闭 fail-closed 时）
      return {
        passed: true,
        confidence: 0.1, // 从 0.3 降到 0.1，明确表达不确定性
        verdict: 'APPROVE',
        feedback: `验证过程异常（${String(error).slice(0, 100)}），降级通过。请人工确认工具结果是否正确。`,
      };
    }
  }

  /**
   * 重置验证循环计数（新对话开始时调用）
   */
  reset(): void {
    this.cycleCount = 0;
  }

  /**
   * 获取当前循环计数
   */
  getCycleCount(): number {
    return this.cycleCount;
  }

  /**
   * 解析验证模型的 JSON 响应（Phase 2b: 双指标判定）
   */
  private _parseResponse(
    text: string,
    criteria?: SuccessCriteria
  ): VerificationResult {
    try {
      const envelope = parseEvaluationEnvelope(text);
      if (!envelope.ok) {
        throw new Error(`evaluation-envelope:${envelope.reason}`);
      }
      const parsed = envelope.value;
      const rawVerdict = parsed.verdict;
      const verdict: VerdictType =
        typeof rawVerdict === 'string' &&
        ['APPROVE', 'REJECT', 'ESCALATE'].includes(rawVerdict)
          ? (rawVerdict as VerdictType)
          : 'REJECT';

      const confidence =
        typeof parsed.confidence === 'number'
          ? Math.max(0, Math.min(1, parsed.confidence))
          : 0.5;

      // Phase 2b: 解析 checks[] 数组并计算 CheckPassRate
      const rawChecks: CheckItem[] = Array.isArray(parsed.checks)
        ? parsed.checks.map((entry) => {
            const c =
              entry && typeof entry === 'object'
                ? (entry as Record<string, unknown>)
                : {};
            return {
              item:
                typeof c.item === 'string' && c.item ? c.item : '未知检查项',
              // #2445：严格布尔判定，字符串 "false"/数字等 truthy 不得判通过
              passed: c.passed === true,
            };
          })
        : [];

      // 13-P0-2（2026-10-05）：注入验收标准骨架时**对齐**（漏项 ⇒ passed:false；骨架外项丢弃）
      const checks: CheckItem[] = criteria
        ? alignChecksToCriteria(rawChecks, criteria)
        : rawChecks;

      const totalChecks = checks.length;
      const passedChecks = checks.filter((c) => c.passed).length;
      const checkPassRate = totalChecks > 0 ? passedChecks / totalChecks : null;

      // 双指标判定逻辑：
      // 1. CheckPassRate < 0.5 → 直接 REJECT（不看 confidence）
      // 2. CheckPassRate >= 0.8 && confidence >= 0.6 → APPROVE
      // 3. CheckPassRate >= 0.5 && confidence < 0.6 → ESCALATE
      // 4. 其他 → REJECT（安全违约）
      let passed: boolean;
      let finalVerdict: VerdictType = verdict;

      if (checkPassRate !== null) {
        if (checkPassRate < 0.5) {
          finalVerdict = 'REJECT';
          passed = false;
        } else if (checkPassRate >= 0.8 && confidence >= 0.6) {
          finalVerdict = 'APPROVE';
          passed = true;
        } else if (checkPassRate >= 0.5 && confidence < 0.6) {
          finalVerdict = 'ESCALATE';
          passed = false;
        } else {
          finalVerdict = 'REJECT';
          passed = false;
        }
      } else {
        // 无 checks 数据 → 退回到单指标判定（兼容旧格式）
        passed =
          verdict === 'APPROVE' &&
          confidence >= this.config.confidenceThreshold;
        finalVerdict = verdict;
      }

      logger.info('验证解析完成（双指标）', {
        verdict: finalVerdict,
        confidence,
        checkPassRate:
          checkPassRate !== null ? checkPassRate.toFixed(2) : 'N/A',
        totalChecks,
        passedChecks,
        // 2026-10-08：契约排查用可观测性 —— 原字段下**无法区分**两种截然不同的原因：
        //   ① 模型**没按形状输出** `checks`（⇒ `alignChecksToCriteria` 把每条验收项回填
        //      `passed:false`）；② 输出了但 `item` 与骨架**文本对不上**（同被回填 false）。
        // 两者都只表现为 `checkPassRate:0.00 / passedChecks:0`（历史 35/35 样本恒为 0）。
        // 补 rawChecks 规模 + 预览 + 骨架条目数，即可一眼分辨。
        criteriaCount: criteria?.items.length ?? 0,
        rawChecksCount: rawChecks.length,
        rawChecksPreview: JSON.stringify(rawChecks).slice(0, 300),
        // 模型自述理由（REJECT 时最能定位"为何判不通过"）——取自 `parsed.feedback`
        verdictFromModel: verdict,
        feedbackPreview:
          typeof parsed.feedback === 'string'
            ? parsed.feedback.slice(0, 300)
            : '',
      });

      return {
        passed,
        confidence,
        verdict: finalVerdict,
        checks: checks.length > 0 ? checks : undefined,
        checkPassRate: checkPassRate ?? undefined,
        // #2405：按最终结果（passed/finalVerdict）决定反馈，而非模型原始 verdict
        feedback:
          !passed || finalVerdict !== 'APPROVE'
            ? typeof parsed.feedback === 'string' && parsed.feedback
              ? parsed.feedback
              : '未提供具体反馈'
            : undefined,
      };
    } catch (err) {
      logger.warn('验证响应 JSON 解析失败', {
        responsePreview: text.slice(0, 200),
        failClosed: this._isFailClosed(),
      });
      if (this._isFailClosed()) {
        // 13-P0-1：响应不可解析 ⇒ 不放行（原为 APPROVE：「验证失败 ⇒ 验收通过」）
        return {
          passed: false,
          confidence: 0,
          verdict: 'ESCALATE',
          feedback: '验证响应解析失败，按 fail-closed 不放行；请人工确认。',
        };
      }
      return {
        passed: true,
        confidence: 0.3,
        verdict: 'APPROVE',
        feedback: '验证响应解析失败，降级通过',
      };
    }
  }
}

/** 工厂函数 */
export function createVerifierAgent(
  config?: Partial<VerifierAgentConfig>
): VerifierAgent {
  return new VerifierAgent(config);
}
