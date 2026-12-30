/**
 * W6：扩展反馈 → 学习 Badcase 候选转换（纯函数）。
 *
 * 输入为已经脱敏的本机反馈 JSON；输出字段与 LearningCandidateContent 对齐
 * （类别固定为 user_feedback），由调用方写入 LearningCandidateStore。
 */
export interface FeedbackBadcaseCandidateDraft {
  id: string;
  sessionId: string;
  turnNumber: number;
  category: 'user_feedback';
  score: number;
  evidence: string[];
  summary: string;
  input?: string;
}

export type FeedbackBadcaseBuildResult =
  | { ok: true; candidate: FeedbackBadcaseCandidateDraft }
  | { ok: false; errors: string[] };

const FEEDBACK_ID_RE = /^[A-Za-z0-9_-]{1,128}$/u;

function findUserInput(events: unknown): string | undefined {
  if (!Array.isArray(events)) return undefined;
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    const record = event as Record<string, unknown>;
    const kind =
      typeof record['type'] === 'string'
        ? record['type']
        : typeof record['kind'] === 'string'
          ? record['kind']
          : '';
    if (kind !== 'user/message' && kind !== 'user_message') continue;
    const payload =
      record['payload'] && typeof record['payload'] === 'object'
        ? (record['payload'] as Record<string, unknown>)
        : record;
    for (const key of ['content', 'text', 'message']) {
      const value = payload[key];
      if (typeof value === 'string' && value.trim()) {
        return value.trim().slice(0, 2000);
      }
    }
  }
  return undefined;
}

export function buildFeedbackBadcaseCandidate(
  feedbackId: string,
  rawJson: string
): FeedbackBadcaseBuildResult {
  if (!FEEDBACK_ID_RE.test(feedbackId)) {
    return { ok: false, errors: [`invalid feedback id: ${feedbackId}`] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, errors: ['feedback JSON invalid'] };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, errors: ['feedback JSON must be an object'] };
  }
  const record = parsed as Record<string, unknown>;
  const note =
    typeof record['note'] === 'string' && record['note'].trim()
      ? record['note'].trim().slice(0, 200)
      : '';
  const eventCount =
    typeof record['eventCount'] === 'number' &&
    Number.isFinite(record['eventCount'])
      ? Math.max(0, Math.floor(record['eventCount']))
      : Array.isArray(record['events'])
        ? record['events'].length
        : 0;
  const summary = note ? `扩展反馈：${note}` : `扩展反馈 ${feedbackId}`;
  const evidence = [`feedbackId=${feedbackId}`, `eventCount=${eventCount}`];
  if (note) evidence.push(`note=${note}`);
  const input = findUserInput(record['events']);
  return {
    ok: true,
    candidate: {
      id: `extension-feedback-${feedbackId}`,
      sessionId: `extension-feedback:${feedbackId}`,
      turnNumber: 0,
      category: 'user_feedback',
      score: 0,
      evidence,
      summary,
      ...(input ? { input } : {}),
    },
  };
}
