/**
 * #2910：长答复出站前的轻量对抗过滤。
 *
 * 复用 TurnReviewFn（turnQualityReviewer / VerifierAgent 三态：APPROVE/REJECT/ESCALATE），
 * 仅对达到长度阈值的终稿调用一次；未配置复核器/复核失败时 fail-open，保持既有出站行为。
 */
import type { TurnReviewFn } from './turnQualityReviewer';

export const LONG_RESPONSE_ADVERSARIAL_FILTER_MIN_CHARS = 4000;

export interface AdversarialFinalFilterResult {
  /** 是否触发了对抗过滤（短答复不触发） */
  evaluated: boolean;
  /** 三态结论；未触发或无结论为 null */
  verdict: 'APPROVE' | 'REJECT' | 'ESCALATE' | null;
  confidence?: number;
  reason?: string;
  /** 是否建议人工复核（REJECT/ESCALATE） */
  needsAttention: boolean;
}

export async function runAdversarialFinalFilter(input: {
  sessionId: string;
  turnNumber: number;
  text: string;
  review?: TurnReviewFn;
}): Promise<AdversarialFinalFilterResult> {
  const text = input.text ?? '';
  if (
    !input.review ||
    text.trim().length < LONG_RESPONSE_ADVERSARIAL_FILTER_MIN_CHARS
  ) {
    return { evaluated: false, verdict: null, needsAttention: false };
  }
  try {
    const review = await input.review({
      sessionId: input.sessionId,
      turnNumber: input.turnNumber,
      assistantText: text.slice(0, 8000),
    });
    if (!review) {
      return { evaluated: true, verdict: null, needsAttention: false };
    }
    const verdict =
      review.verdict === 'APPROVE' ||
      review.verdict === 'REJECT' ||
      review.verdict === 'ESCALATE'
        ? review.verdict
        : 'ESCALATE';
    return {
      evaluated: true,
      verdict,
      ...(typeof review.confidence === 'number'
        ? { confidence: review.confidence }
        : {}),
      ...(review.reason ? { reason: review.reason } : {}),
      needsAttention: verdict !== 'APPROVE',
    };
  } catch {
    // @ignore-catch — 对抗过滤为增强检查，失败 fail-open 不阻断出站
    // 对抗过滤属增强检查，失败 fail-open 不阻断出站
    return { evaluated: true, verdict: null, needsAttention: false };
  }
}
