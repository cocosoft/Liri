/**
 * 工作流统一 evaluator 契约（#1620）
 *
 * 复用 shared evaluator seam 的判定词汇（approve/reject/escalate/unknown）与
 * VerifierAgent/AgentSwarm/AlwaysOn 的 verdict 形状：
 * - 接受 boolean / JSON 文本 / 对象（passed|pass|ok|approved|verdict|decision|achieved）
 * - 解析失败或缺失明确结论时一律 fail-closed（不通过），绝不猜通过
 * - 输出规范化 WorkflowStepEvaluationResult（passed/verdict/decision/checks/feedback/...）
 */

import { parseEvaluationEnvelope } from '@shared/utils/evaluationEnvelope';
import {
  normalizeGoalDecision,
  normalizeSwarmDecision,
  normalizeVerifierDecision,
  type EvaluationDecision,
} from '@shared/utils/evaluationSeam';

import type {
  WorkflowEvaluationCheck,
  WorkflowStepEvaluationResult,
  WorkflowStepUsage,
} from './types';

const APPROVE_TOKENS = new Set([
  'approve',
  'approved',
  'pass',
  'passed',
  'ok',
  'yes',
  'achieved',
  'success',
  'true',
]);
const REJECT_TOKENS = new Set([
  'reject',
  'rejected',
  'fail',
  'failed',
  'no',
  'not_achieved',
  'failure',
  'false',
]);
const ESCALATE_TOKENS = new Set([
  'escalate',
  'escalated',
  'unknown',
  'unverified',
  'uncertain',
]);

/** 词法归一：仅识别统一评估词汇，未知 ⇒ undefined（不猜） */
export function normalizeEvaluationDecision(
  token: unknown
): EvaluationDecision | undefined {
  if (typeof token !== 'string') return undefined;
  const normalized = token
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  if (APPROVE_TOKENS.has(normalized)) return 'approve';
  if (REJECT_TOKENS.has(normalized)) return 'reject';
  if (ESCALATE_TOKENS.has(normalized)) return 'escalate';
  return undefined;
}

/** 验收标准归一：string | string[] ⇒ 去空去重数组 */
export function normalizeEvaluationCriteria(
  value: unknown
): string[] | undefined {
  const raw = Array.isArray(value) ? value : value === undefined ? [] : [value];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  }
  return out.length > 0 ? out : undefined;
}

export function normalizeEvaluationChecks(
  value: unknown
): WorkflowEvaluationCheck[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const checks: WorkflowEvaluationCheck[] = [];
  for (const entry of value) {
    if (typeof entry === 'string') {
      const item = entry.trim();
      if (item) checks.push({ item, passed: true });
      continue;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const itemRaw =
      rec.item ?? rec.name ?? rec.label ?? rec.criterion ?? rec.check;
    const passedRaw = rec.passed ?? rec.ok ?? rec.pass ?? rec.success;
    if (typeof itemRaw !== 'string' || itemRaw.trim() === '') continue;
    if (passedRaw === undefined) continue;
    checks.push({ item: itemRaw.trim(), passed: passedRaw === true });
  }
  return checks.length > 0 ? checks : undefined;
}

function normalizeUsage(value: unknown): WorkflowStepUsage | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const rec = value as Record<string, unknown>;
  const read = (...keys: string[]): number | undefined => {
    for (const key of keys) {
      const v = rec[key];
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
    }
    return undefined;
  };
  const inputTokens = read(
    'inputTokens',
    'input_tokens',
    'promptTokens',
    'prompt_tokens'
  );
  const outputTokens = read(
    'outputTokens',
    'output_tokens',
    'completionTokens',
    'completion_tokens'
  );
  const totalTokens = read('totalTokens', 'total_tokens');
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    totalTokens === undefined
  ) {
    return undefined;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

function normalizeFeedback(rec: Record<string, unknown>): string | undefined {
  for (const key of ['feedback', 'reason', 'message', 'error', 'detail']) {
    const v = rec[key];
    if (typeof v === 'string' && v.trim() !== '') return v.trim();
  }
  return undefined;
}

function extractRawResult(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const rec = value as Record<string, unknown>;
  // ToolResult 包装：{ success:boolean, data?: T, output?: ..., metadata?: ... }
  if (typeof rec.success === 'boolean' && ('data' in rec || 'output' in rec)) {
    if (rec.success === false) {
      const feedback = normalizeFeedback(rec);
      return {
        passed: false,
        verdict: 'fail',
        decision: 'reject',
        explicit: true,
        ...(feedback ? { feedback } : {}),
      };
    }
    const inner = rec.data ?? rec.output;
    if (inner !== undefined) {
      const innerResult = extractRawResult(inner);
      const usage =
        normalizeUsage(rec.usage ?? rec.tokenUsage) ??
        (innerResult && typeof innerResult === 'object'
          ? normalizeUsage(
              (innerResult as Record<string, unknown>).usage ??
                (innerResult as Record<string, unknown>).tokenUsage
            )
          : undefined);
      if (usage && innerResult && typeof innerResult === 'object') {
        return { ...(innerResult as Record<string, unknown>), usage };
      }
      return innerResult;
    }
  }
  if ('evaluation' in rec && rec.evaluation !== undefined) {
    return rec.evaluation;
  }
  return value;
}

/**
 * 规范化任意 evaluator 返回值为 fail-closed 的统一结果。
 * - 字符串尝试解析 JSON 信封；纯词（APPROVE/REJECT/...）也接受
 * - 对象同时兼容 VerifierAgent / AgentSwarm / AlwaysOn 三种 verdict
 * - 无明确判定 ⇒ decision=unknown, passed=false（fail-closed）
 */
export function normalizeWorkflowEvaluationResult(
  raw: unknown
): WorkflowStepEvaluationResult {
  const value = extractRawResult(raw);
  if (typeof value === 'boolean') {
    return {
      passed: value,
      verdict: value ? 'approve' : 'reject',
      decision: value ? 'approve' : 'reject',
    };
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const envelope = parseEvaluationEnvelope(trimmed);
    if (envelope.ok) {
      return normalizeWorkflowEvaluationResult(envelope.value);
    }
    const tokenDecision = normalizeEvaluationDecision(trimmed);
    if (tokenDecision) {
      return {
        passed: tokenDecision === 'approve',
        verdict: trimmed,
        decision: tokenDecision,
      };
    }
    return {
      passed: false,
      verdict: 'unknown',
      decision: 'unknown',
      feedback: trimmed
        ? `评估器输出无法解析为结构化判定（fail-closed）: ${trimmed.slice(0, 200)}`
        : '评估器未返回内容（fail-closed）',
    };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      passed: false,
      verdict: 'unknown',
      decision: 'unknown',
      feedback: '评估器未返回有效判定（fail-closed）',
    };
  }

  const rec = value as Record<string, unknown>;
  const rawVerdict =
    typeof rec.verdict === 'string'
      ? rec.verdict
      : typeof rec.decision === 'string'
        ? rec.decision
        : undefined;

  let decision: EvaluationDecision | undefined;
  let explicitPassed: boolean | undefined;

  // 复用 shared evaluator seam 的规范映射（VerifierAgent / AlwaysOn / swarm）
  if (typeof rec.verdict === 'string') {
    const upper = rec.verdict.trim().toUpperCase();
    if (upper === 'APPROVE' || upper === 'REJECT' || upper === 'ESCALATE') {
      decision = normalizeVerifierDecision({
        passed: upper === 'APPROVE',
        confidence: typeof rec.confidence === 'number' ? rec.confidence : 0,
        verdict: upper,
      }).decision;
    }
  }
  if (decision === undefined && typeof rec.achieved === 'string') {
    const goal = normalizeGoalDecision({
      verdict:
        rec.achieved.trim().toLowerCase() === 'yes'
          ? 'achieved'
          : rec.achieved.trim().toLowerCase() === 'no'
            ? 'not_achieved'
            : 'unverified',
    });
    decision = goal.decision;
    if (rec.achieved.trim().toLowerCase() === 'yes') explicitPassed = true;
    else if (rec.achieved.trim().toLowerCase() === 'no') explicitPassed = false;
  }
  if (decision === undefined && typeof rec.pass === 'boolean') {
    decision = normalizeSwarmDecision({ pass: rec.pass }).decision;
  }
  if (decision === undefined) {
    decision =
      normalizeEvaluationDecision(rec.verdict) ??
      normalizeEvaluationDecision(rec.decision);
  }

  for (const key of ['passed', 'pass', 'ok', 'approved', 'success']) {
    if (typeof rec[key] === 'boolean') {
      explicitPassed = rec[key] as boolean;
      break;
    }
  }

  // 显式布尔优先；若同时存在 verdict 且相互矛盾，按 fail-closed 取拒绝
  if (explicitPassed !== undefined) {
    if (decision === undefined) {
      decision = explicitPassed ? 'approve' : 'reject';
    } else if (explicitPassed === false && decision === 'approve') {
      decision = 'reject';
    } else if (explicitPassed === true && decision === 'reject') {
      // 矛盾信号：显式 passed=false 已排除；此处 verdict 拒绝优先，不猜通过
      decision = 'reject';
    } else if (explicitPassed === true && decision === 'escalate') {
      decision = 'reject';
    }
  }

  if (decision === undefined) decision = 'unknown';
  const passed = decision === 'approve';
  const confidence =
    typeof rec.confidence === 'number' && Number.isFinite(rec.confidence)
      ? Math.max(0, Math.min(1, rec.confidence))
      : undefined;
  const checks = normalizeEvaluationChecks(rec.checks);
  const feedback = normalizeFeedback(rec);
  const criteria = normalizeEvaluationCriteria(rec.criteria);
  const usage = normalizeUsage(rec.usage ?? rec.tokenUsage);

  return {
    passed,
    verdict: rawVerdict ?? decision,
    decision,
    ...(confidence !== undefined ? { confidence } : {}),
    ...(feedback !== undefined ? { feedback } : {}),
    ...(checks !== undefined ? { checks } : {}),
    ...(criteria !== undefined ? { criteria } : {}),
    ...(usage !== undefined ? { usage } : {}),
    ...(decision === 'unknown'
      ? {
          feedback:
            feedback ??
            '评估器结论缺少可识别的 verdict/passed/pass 字段（fail-closed）',
        }
      : {}),
  };
}
