/**
 * 评估输出结构化信封解析（#1620 统一 evaluator seam，2026-12-28）
 *
 * 统一 VerifierAgent / AlwaysOn goalEvaluator 等评估器对模型输出的 JSON 提取与解析：
 * - 容忍代码块围栏与前后说明文字；
 * - 仅接受 JSON 对象（数组/基本类型视为 not-object）；
 * - 解析失败返回稳定 failure reason（no-json / invalid-json / not-object），
 *   由各评估器按自身 fail-closed 策略处理（不在此处臆造通过）。
 */

export type EvaluationEnvelopeFailureReason =
  | 'no-json'
  | 'invalid-json'
  | 'not-object';

export type EvaluationEnvelopeParseResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; reason: EvaluationEnvelopeFailureReason };

/**
 * 提取文本中所有括号平衡的顶层 JSON 对象候选（容忍前后说明文字/代码块）。
 * 处理字符串内的引号/转义与嵌套花括号，避免贪心正则跨对象匹配。
 */
export function extractJsonObjectCandidates(text: string): string[] {
  const candidates: string[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{') continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let j = i; j < text.length; j++) {
      const ch = text[j];
      if (inString) {
        if (escaped) {
          escaped = false;
          continue;
        }
        if (ch === '\\') {
          escaped = true;
          continue;
        }
        if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === '{') {
        depth++;
        continue;
      }
      if (ch === '}') {
        depth--;
        if (depth === 0) {
          candidates.push(text.slice(i, j + 1));
          i = j;
          break;
        }
      }
    }
  }
  return candidates;
}

/** 从文本中取出第一个平衡的 JSON 对象子串（容忍前后说明文字/代码块） */
export function extractFirstJsonObject(text: string): string | null {
  return extractJsonObjectCandidates(text)[0] ?? null;
}

export interface ParsedEvaluationEnvelopeObjects {
  /** 所有成功解析的 JSON 对象（保持出现顺序） */
  objects: Record<string, unknown>[];
  /** 是否至少发现一个括号平衡的候选（即使 JSON 非法） */
  sawCandidate: boolean;
}

/**
 * 扫描文本中的全部 JSON 对象候选并解析（#1620 统一解析器）：
 * 供需要"多候选取最后一个有效结论"的评估器（AgentSwarm verifier）复用，
 * 避免各消费方各自实现 `extractJsonObjectCandidates` + `JSON.parse` 循环。
 */
export function parseEvaluationEnvelopeObjects(
  text: string
): ParsedEvaluationEnvelopeObjects {
  if (typeof text !== 'string' || text.trim().length === 0) {
    return { objects: [], sawCandidate: false };
  }
  const candidates = extractJsonObjectCandidates(text);
  const objects: Record<string, unknown>[] = [];
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        objects.push(parsed as Record<string, unknown>);
      }
    } catch {
      // @ignore-catch — 当前候选无法解析 ⇒ 继续尝试下一个候选
    }
  }
  return { objects, sawCandidate: candidates.length > 0 };
}

/**
 * 解析模型输出里的结构化 JSON 对象信封。
 *
 * 候选顺序：代码围栏内文本 → 首个平衡对象 → 去空白后的整段文本。
 */
export function parseEvaluationEnvelope(
  text: string
): EvaluationEnvelopeParseResult {
  if (typeof text !== 'string' || text.trim().length === 0) {
    return { ok: false, reason: 'no-json' };
  }
  const trimmed = text.trim();
  const candidates: string[] = [];
  // 收集所有代码围栏内容（issue #2366：首个围栏为数组时继续尝试后续候选）
  const fencedRegex = /```(?:[A-Za-z0-9_-]+)?\s*\n?([\s\S]*?)\n?```/g;
  for (const match of trimmed.matchAll(fencedRegex)) {
    const content = match[1]?.trim();
    if (content) candidates.push(content);
  }
  // issue #2447：尝试文本中所有平衡 JSON 对象候选，而非仅首个
  candidates.push(...extractJsonObjectCandidates(trimmed));
  if (trimmed.startsWith('{')) {
    candidates.push(trimmed);
  }

  let sawJsonCandidate = false;
  let sawInvalidJson = false;
  let sawNonObject = false;
  for (const candidate of [...new Set(candidates)]) {
    if (!candidate) continue;
    sawJsonCandidate = true;
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (Array.isArray(parsed) || !parsed || typeof parsed !== 'object') {
        sawNonObject = true;
        continue;
      }
      return { ok: true, value: parsed as Record<string, unknown> };
    } catch {
      // @ignore-catch — 候选解析失败继续尝试其它候选
      sawInvalidJson = true;
      continue;
    }
  }
  if (sawInvalidJson) {
    return { ok: false, reason: 'invalid-json' };
  }
  if (sawNonObject) {
    return { ok: false, reason: 'not-object' };
  }
  return {
    ok: false,
    reason: sawJsonCandidate ? 'invalid-json' : 'no-json',
  };
}
