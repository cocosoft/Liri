/**
 * 2026-12-26（DSH/Codex 陈旧数据治理对齐）：长期记忆索引逐条新鲜度标记。
 * 旧实现只在注入段末尾笼统写「可能已过期」，模型不知道哪条已验证/何时更新。
 */
export interface MemoryFreshnessInput {
  verifiedAt?: Date | string | null;
  updatedAt?: Date | string | null;
}

function toValidDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function formatMemoryFreshnessTag(
  input: MemoryFreshnessInput,
  now: number = Date.now()
): string {
  const verified = toValidDate(input.verifiedAt);
  const updated = toValidDate(input.updatedAt);
  const parts: string[] = [];
  if (verified) {
    parts.push(`已确认 ${verified.toISOString().slice(0, 10)}`);
  } else {
    parts.push('未验证');
  }
  if (updated) {
    const ageDays = Math.max(
      0,
      Math.floor((now - updated.getTime()) / (24 * 60 * 60 * 1000))
    );
    parts.push(
      `更新 ${updated.toISOString().slice(0, 10)}${ageDays > 0 ? `（${ageDays}天前）` : ''}`
    );
  }
  return `〔${parts.join(' · ')}〕`;
}
