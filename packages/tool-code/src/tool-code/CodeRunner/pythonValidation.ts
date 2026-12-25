/**
 * Python PTC 静态校验（opt-in；Phase 3）。
 *
 * 定位：与 TS 的 `validateCodeRunnerCode` 同形（返回 `CodeValidationResult`），
 * 但 Python 侧暂无可用的 AST 深扫 ⇒ `scanStatus` 如实记为 `skipped`（不假装通过）：
 * - `CODE_RUN_DEEP_SCAN_STRICT=true` 会因此拒绝 Python（fail-closed）；
 * - 默认非 strict 姿态下由 wrapper 的受限 builtins + 平台沙箱共同兜底。
 */

import type { CodeValidationIssue, CodeValidationResult } from './types';

const IMPORT_LINE_RE = /^\s*(?:from\s+\S+\s+import\b|import\s+\S+)/gm;
const DUNDER_RE = /\b__[A-Za-z0-9_]+\b/g;
const FORBIDDEN_NAMES_RE =
  /\b(open|eval|exec|compile|getattr|setattr|delattr|globals|locals|vars|input|breakpoint|exit|quit|os|sys|subprocess|socket|pathlib|shutil|ctypes|pickle|marshal|importlib|builtins|codecs|io|threading|multiprocessing)\b/g;

function lineOf(code: string, offset: number): number | undefined {
  const before = code.slice(0, Math.max(0, offset));
  const idx = before.lastIndexOf('\n');
  if (idx < 0) return undefined;
  return before.slice(0, idx).split('\n').length + 1;
}

function collectMatches(
  code: string,
  re: RegExp,
  kind: CodeValidationIssue['kind'],
  makeMessage: (text: string) => string
): CodeValidationIssue[] {
  const issues: CodeValidationIssue[] = [];
  const regex = new RegExp(
    re.source,
    re.flags.includes('g') ? re.flags : `${re.flags}g`
  );
  let match: RegExpExecArray | null;
  while ((match = regex.exec(code)) !== null) {
    if (match[0].length === 0) {
      regex.lastIndex += 1;
      continue;
    }
    issues.push({
      kind,
      message: makeMessage(match[0]),
      ...(lineOf(code, match.index) !== undefined
        ? { line: lineOf(code, match.index) }
        : {}),
    });
  }
  return issues;
}

export function validatePythonPtcCode(code: string): CodeValidationResult {
  const issues: CodeValidationIssue[] = [];
  issues.push(
    ...collectMatches(
      code,
      IMPORT_LINE_RE,
      'forbidden-import',
      (m) => `forbidden python import: ${m.trim()}`
    )
  );
  issues.push(
    ...collectMatches(
      code,
      DUNDER_RE,
      'forbidden-global',
      (m) => `forbidden python dunder token: ${m}`
    )
  );
  issues.push(
    ...collectMatches(
      code,
      FORBIDDEN_NAMES_RE,
      'forbidden-call',
      (m) => `forbidden python builtin/module reference: ${m}`
    )
  );
  return { ok: issues.length === 0, issues, scanStatus: 'skipped' };
}
