/**
 * stateMachineCatalog `source-read` 条目的机器核对（#2954 / SM-04）。
 *
 * 这些条目没有可运行时载入的锚点（只有 TS 类型联合或内联字面量），因此退而求其次：
 * 逐个状态值在 `sourceFile` 中必须能找到**带引号的字面量**。它不能证明转移逻辑，
 * 但能拦住「目录状态值改了、源码没改」或「源文件删了/改名了」的静默漂移。
 */

export interface SourceReadEntryLike {
  id: string;
  sourceFile: string;
  states: readonly string[];
  verification?: string;
}

function literalPattern(state: string): RegExp {
  const escaped = state.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`['"\`]${escaped}['"\`]`);
}

export function collectSourceReadViolations(
  entries: readonly SourceReadEntryLike[],
  readText: (sourceFile: string) => string | null
): string[] {
  const violations: string[] = [];
  for (const entry of entries) {
    if (entry.verification !== 'source-read') continue;
    const text = readText(entry.sourceFile);
    if (text === null) {
      violations.push(`${entry.id}: 源文件不存在 ${entry.sourceFile}`);
      continue;
    }
    for (const state of entry.states) {
      if (!literalPattern(state).test(text)) {
        violations.push(
          `${entry.id}: 状态 ${state} 未在 ${entry.sourceFile} 中以字面量出现`
        );
      }
    }
  }
  return violations;
}
