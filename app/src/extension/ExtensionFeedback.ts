/**
 * W6：扩展 Badcase 反馈包构建（脱敏 + 截断）。
 *
 * 复用统一敏感文本脱敏器（密钥/键值凭据/URL 凭据/长随机串），并额外屏蔽用户
 * home 绝对路径；结构化 JSON 逐值脱敏，避免文本替换破坏 JSON 语法。
 */

import { redactSensitiveText } from '@openliri/infra/security/redact/sensitiveText';

const HOME_PATTERN =
  /(?:[A-Za-z]:\\Users\\[^\\/\s"']+|\/home\/[^/\s"']+|\/Users\/[^/\s"']+)/gu;
const SENSITIVE_KEY_PATTERN =
  /^(?:token|secret|password|passwd|pwd|authorization|api[_-]?key|access[_-]?key|secret[_-]?key|auth[_-]?key|credentials?|key)$/iu;

interface RedactState {
  hit: boolean;
}

function redactString(value: string, state: RedactState): string {
  const secret = redactSensitiveText(value).text;
  const masked = secret.replace(HOME_PATTERN, '[HOME]');
  if (masked !== value) state.hit = true;
  return masked;
}

function redactValue(value: unknown, state: RedactState): unknown {
  if (typeof value === 'string') return redactString(value, state);
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, state));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = '[REDACTED]';
        state.hit = true;
      } else {
        out[key] = redactValue(entry, state);
      }
    }
    return out;
  }
  return value;
}

/** 对任意 JSON 文本做秘密 + home 路径脱敏（纯函数）。 */
export function redactExtensionFeedbackJson(raw: string): {
  json: string;
  hit: boolean;
} {
  try {
    const parsed: unknown = JSON.parse(raw);
    const state: RedactState = { hit: false };
    const sanitized = redactValue(parsed, state);
    return { json: JSON.stringify(sanitized), hit: state.hit };
  } catch {
    // @ignore-catch — 非 JSON 文本按纯文本脱敏兜底
    const state: RedactState = { hit: false };
    const text = redactString(raw, state);
    return { json: text, hit: state.hit };
  }
}

export interface ExtensionFeedbackInput {
  extensionDiagnostics: unknown;
  events: readonly unknown[];
  note?: string;
  generatedAt?: string;
  maxEvents?: number;
}

export interface ExtensionFeedbackBundle {
  json: string;
  hit: boolean;
  eventCount: number;
}

export function buildExtensionFeedbackBundle(
  input: ExtensionFeedbackInput
): ExtensionFeedbackBundle {
  const maxEvents = Math.max(1, Math.min(input.maxEvents ?? 200, 1000));
  const events = input.events.slice(0, maxEvents);
  const payload = {
    version: 1 as const,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    ...(input.note ? { note: input.note } : {}),
    eventCount: events.length,
    events,
    extensionDiagnostics: input.extensionDiagnostics,
  };
  const redacted = redactExtensionFeedbackJson(JSON.stringify(payload));
  return {
    json: redacted.json,
    hit: redacted.hit,
    eventCount: events.length,
  };
}
