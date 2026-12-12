/**
 * 工具失败归因门禁（R18，P3：`success:false` ⇒ 必带 `failureKind`）
 *
 * **背景**（`dev_docs/20261212/错误处理统一治理-方案-20261212.md` §4 P3 / §7-D2）：
 * `failureKind` 是失败分型的**唯一事实源**（`packages/infra/.../ToolResult.ts` 的
 * `TOOL_FAILURE_KINDS`），`classifyTurn()` 靠它区分「安全拦截 / 环境阻塞 / 事实性不存在 /
 * 中止」；缺省时 `buildExecutedToolResultEntry()` 只能兜底成 `tool_error`
 * ⇒ 熔断分型把「环境阻塞」当「无效轮次」，把「目标不存在」当「工具故障」。
 * 静态盘点（2026-12-12）：53 个工具返回 `success:false`，其中 **43 个文件零归因**。
 *
 * **本脚本的职责（单一）**：回答「每个 `success:false` 的对象字面量有没有 `failureKind`」，
 * 把答案落成逐文件基线，供棘轮门禁消费。**不做的**：不改工具类型定义（裁定 §7-D2 = 门禁层，
 * 不做类型层强制），不判断取值语义是否贴切（那属评审）。
 *
 * **判据**（文本级，含两问）：
 *  1. 对象字面量内含 `success: false` ⇒ 同一字面量必须含 `failureKind`（属性或简写）；
 *  2. `failureKind` 的**字面量取值**必须在 `TOOL_FAILURE_KINDS` 内（越界即违规，
 *     取值表只从 infra 引入，禁止在此复制第二份清单 —— R02/CS01）。
 *
 * **豁免（`@tool-failure-exempt <原因>`）**：文本级判定分不清「ToolResult 信封」与
 * 「业务 data 载荷」（`createToolResult(data, options)` 的 data、驱动/生成器的中间结果类型）。
 * 后者不是归因位，须在字面量起始行的**上一行**或同段内显式标注**非空原因**；空原因按零归因处理。
 *
 * **如实边界**：不解析 AST、不做类型信息。已知漏判 / 例外（**新增误报应修判据，不得调高基线**，CS06）：
 *  - `spread`（`{ success:false, ...base }`）不视为已归因 —— 静态无法证明 `base` 带分类；
 *  - 类型位置（`interface X { success: false }` / `success: false;`）不计入；
 *  - `failureKind` 取值为变量 / 三元表达式时不做取值校验（只查字面量）；
 *  - 扫描面 = `packages/tool-<domain>/src` 与 `app/src/tools` 下的 `*Tool.{ts,tsx}`；
 *    **共享 helper**（如 `projectToolGuidance.ts`，非 `*Tool` 命名）不在扫描面内，
 *    其失败构造由调用方（`*Tool` 文件）在本门禁下间接保证。
 *
 * **运行**：
 *  - `cd app && bun run lint:tool-failure:report`（只报告，恒 exit 0）
 *  - `cd app && bun run lint:tool-failure:check`（**门禁**：只拦新增）
 *  - `cd app && bun run lint:tool-failure:baseline`（生成/下调基线，写
 *    `.trae/architecture/tool-failure-attribution-baseline.json`）
 *
 * **退出码（`--check`）**：0 无回归；1 出现零归因失败出口或越界取值；2 基线缺失/非法、
 * 扫描根失效或判据自证失败（fail-closed，AR-3）。
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

import { TOOL_FAILURE_KINDS } from '../packages/infra/src/utils/toolContract/ToolResult';
import { maskJs, matchBrace } from './lib/jsMask';
import { resolveSourceRoots } from './lib/sourceRoots';

/** 项目根（`scripts/` 的父目录）；`PYAPP_PROJECT_DIR` 覆盖用于门禁自证夹具 */
const PROJECT_ROOT = process.env.PYAPP_PROJECT_DIR
  ? resolve(process.env.PYAPP_PROJECT_DIR)
  : join(import.meta.dir, '..');

/** 基线真源（与 `error-handling-baseline.json` 同目录） */
const BASELINE_PATH = join(
  PROJECT_ROOT,
  '.trae',
  'architecture',
  'tool-failure-attribution-baseline.json'
);

/** 扫描跳过目录（测试、构建产物、第三方） */
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  '.git',
  'coverage',
  'vendor',
  'third_party',
  'tests',
  '__tests__',
  'test',
  '__mocks__',
]);

/** 扫描跳过文件（测试与声明） */
const SKIP_FILE = /\.(d|test|spec)\.tsx?$/;

/** 工具实现文件命名约定（R16：工具实现落 `packages/tool-*`，文件为 `<Xxx>Tool.ts`） */
const TOOL_FILE = /Tool\.tsx?$/;

/** 合法取值表（唯一事实源：infra 的 `TOOL_FAILURE_KINDS`） */
const ALLOWED_KINDS = new Set<string>(TOOL_FAILURE_KINDS);

interface FileReading {
  /** `success:false` 的对象字面量总数（排除 data 载荷与类型位置） */
  failureReturns: number;
  /** 同一字面量内带 `failureKind` 的个数 */
  attributed: number;
  /** 经 `@tool-failure-exempt` 显式登记「不是 ToolResult 信封」的个数 */
  exempt: number;
  /** 零归因（棘轮判据） */
  unattributed: number;
  /** `failureKind` 字面量取值越界 */
  invalidKind: number;
}

interface Offender {
  file: string;
  line: number;
  snippet: string;
}

const zero = (): FileReading => ({
  failureReturns: 0,
  attributed: 0,
  exempt: 0,
  unattributed: 0,
  invalidKind: 0,
});

/** 收集扫描文件：`packages/tool-<domain>/src` 与 `app/src/tools` 下的 `*Tool.ts(x)` */
function collectFiles(): string[] {
  const out: string[] = [];
  for (const root of resolveSourceRoots(PROJECT_ROOT)) {
    if (root.name.startsWith('tool')) {
      walk(root.path, out);
      continue;
    }
    if (root.name === 'app') {
      const toolsDir = join(root.path, 'tools');
      if (statSyncSafe(toolsDir)?.isDirectory()) walk(toolsDir, out);
    }
  }
  return out.sort();
}

function statSyncSafe(path: string) {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

function walk(dir: string, out: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    const st = statSyncSafe(full);
    if (!st) continue;
    if (st.isDirectory()) walk(full, out);
    else if (TOOL_FILE.test(name) && !SKIP_FILE.test(name)) out.push(full);
  }
}

/** 从 `index` 向前找最近的未配对 `{`（即所属块的起点） */
function enclosingBrace(masked: string, index: number): number {
  let depth = 0;
  for (let i = index - 1; i >= 0; i--) {
    if (masked[i] === '}') depth++;
    else if (masked[i] === '{') {
      if (depth === 0) return i;
      depth--;
    }
  }
  return -1;
}

/**
 * 判定该 `{` 是否**对象字面量**（而非代码块 / 类型成员块）。
 *
 * 依据前一个非空白字符：`( , = : [ ?` 或 `return` / `yield` 之后 ⇒ 字面量；
 * `)` / `else` / `try` / `>`（箭头函数体）⇒ 代码块。类型成员块（`interface X {`）的
 * 前导是标识符 ⇒ 自然归为「块」，不参与判定。
 */
function looksLikeObjectLiteral(masked: string, openIndex: number): boolean {
  let i = openIndex - 1;
  while (i >= 0 && /\s/.test(masked[i]!)) i--;
  if (i < 0) return false;
  const ch = masked[i]!;
  if ('(,=:[?'.includes(ch)) return true;
  const before = masked.slice(Math.max(0, i - 11), i + 1);
  return /\b(return|yield)$/.test(before);
}

/** 判定 `success: false` 之后是否紧跟 `;`（类型成员写法，非对象字面量属性） */
function followedBySemicolon(masked: string, endOfFalse: number): boolean {
  let i = endOfFalse;
  while (i < masked.length && /\s/.test(masked[i]!)) i++;
  return masked[i] === ';';
}

/**
 * 判定该字面量是否为 `createToolResult(data, options)` 的**第一个参数**。
 *
 * 为什么必须排除：`createToolResult` 的第一参是**业务 data 载荷**（如浏览器驱动自己的
 * `{success:false,message}`），第二参才是 `ToolResult` 信封 —— 信封的 `failureKind` 才是
 * 归因位。不排除会把「data 载荷」误判成零归因失败出口（实测 `BrowserTool` 4 处）。
 */
function isCreateToolResultData(masked: string, openIndex: number): boolean {
  let depth = 0;
  for (let i = openIndex - 1; i >= 0; i--) {
    const ch = masked[i];
    if (ch === ')' || ch === '}' || ch === ']') depth++;
    else if (ch === '(' || ch === '{' || ch === '[') {
      if (depth === 0) {
        if (ch !== '(') return false;
        const callee = masked.slice(Math.max(0, i - 24), i);
        if (!/\bcreateToolResult\s*$/.test(callee)) return false;
        const between = masked.slice(i + 1, openIndex);
        let nested = 0;
        for (const c of between) {
          if (c === '(' || c === '{' || c === '[') nested++;
          else if (c === ')' || c === '}' || c === ']') nested--;
          else if (c === ',' && nested === 0) return false;
        }
        return true;
      }
      depth--;
    }
  }
  return false;
}

/**
 * 判定该字面量是否带 `@tool-failure-exempt <原因>` 豁免标注。
 *
 * 只接受**原因非空**的标注（空原因 = 未登记，按零归因处理）。标注位置：字面量起始行
 * 的**上一行**，或从起始行到 `success:` 行的**同一行内注释** —— 足够局部，评审一眼可见。
 *
 * 为什么需要豁免：本门禁是**文本级**判定，无法区分「ToolResult 信封」与「业务 data 载荷」
 * （如 `createToolResult(data, options)` 的 data、驱动/生成器自己的中间结果类型）。
 * 这类字面量的 `success:false` 不是归因位，归因在**上层信封**（此时上层信封由本门禁覆盖）。
 */
function hasExemptAnnotation(
  raw: string,
  openIndex: number,
  matchIndex: number
): boolean {
  const braceLineStart = raw.lastIndexOf('\n', openIndex) + 1;
  const prevLineStart =
    braceLineStart === 0 ? 0 : raw.lastIndexOf('\n', braceLineStart - 2) + 1;
  const successLineEnd = raw.indexOf('\n', matchIndex);
  const slice = raw.slice(
    prevLineStart,
    successLineEnd === -1 ? raw.length : successLineEnd
  );
  const match = /@tool-failure-exempt[ \t]*[:：]?[ \t]*(\S[^\n]*)/.exec(slice);
  return Boolean(match && match[1] && match[1].trim().length > 0);
}

function scanSource(
  raw: string,
  relPath: string,
  offenders: Offender[],
  maxOffenders: number
): FileReading {
  const masked = maskJs(raw);
  const reading = zero();

  const re = /\bsuccess\s*:\s*false\b/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(masked))) {
    if (followedBySemicolon(masked, match.index + match[0].length)) continue;
    const openIndex = enclosingBrace(masked, match.index);
    if (openIndex === -1) continue;
    if (!looksLikeObjectLiteral(masked, openIndex)) continue;
    if (isCreateToolResultData(masked, openIndex)) continue;
    const block = matchBrace(masked, openIndex);
    if (!block) continue;

    reading.failureReturns++;
    if (/\bfailureKind\b/.test(block.body)) {
      reading.attributed++;
      continue;
    }
    if (hasExemptAnnotation(raw, openIndex, match.index)) {
      reading.exempt++;
      continue;
    }
    reading.unattributed++;
    if (offenders.length < maxOffenders) {
      const lineNo = masked.slice(0, match.index).split('\n').length;
      const lineStart = masked.lastIndexOf('\n', match.index) + 1;
      const lineEnd = masked.indexOf('\n', match.index);
      offenders.push({
        file: relPath,
        line: lineNo,
        snippet: raw
          .slice(lineStart, lineEnd === -1 ? raw.length : lineEnd)
          .trim()
          .slice(0, 110)
          .replace(/\s+/g, ' '),
      });
    }
  }

  // 取值越界：只看字面量（字符串），变量 / 三元 / 简写不在此判定
  const kindRe = /\bfailureKind\s*:\s*/g;
  let kindMatch: RegExpExecArray | null;
  while ((kindMatch = kindRe.exec(masked))) {
    const valueStart = kindMatch.index + kindMatch[0].length;
    const quote = masked[valueStart];
    if (quote !== '"' && quote !== "'" && quote !== '`') continue;
    const valueEnd = raw.indexOf(quote, valueStart + 1);
    if (valueEnd === -1) continue;
    const value = raw.slice(valueStart + 1, valueEnd);
    if (!ALLOWED_KINDS.has(value)) {
      reading.invalidKind++;
      if (offenders.length < maxOffenders) {
        offenders.push({
          file: relPath,
          line: masked.slice(0, kindMatch.index).split('\n').length,
          snippet: `failureKind: '${value}'（未在 TOOL_FAILURE_KINDS 内）`,
        });
      }
    }
  }

  return reading;
}

/**
 * 门禁自证：判据必须能**同时**说"是"和"不是"。
 *
 * 若哪天 `scanSource()` 退化成「永远归因」或「永远零归因」，本函数立即失败
 * ⇒ `--check` 以 exit 2 阻断（AR-3：检查器不可信时不得当作通过）。
 */
function runSelfTest(): string[] {
  const cases: Array<{
    name: string;
    src: string;
    expect: Partial<FileReading>;
  }> = [
    {
      name: 'inline-attributed',
      src: "function f(){ return { success: false, error: 'x', failureKind: 'tool_error' }; }",
      expect: { failureReturns: 1, attributed: 1, unattributed: 0 },
    },
    {
      name: 'inline-unattributed',
      src: "function f(){ return { success: false, error: 'x' }; }",
      expect: { failureReturns: 1, attributed: 0, unattributed: 1 },
    },
    {
      name: 'multiline-attributed',
      src: "function f(){\n  return {\n    success: false,\n    failureKind: 'not_found',\n  };\n}",
      expect: { failureReturns: 1, attributed: 1, unattributed: 0 },
    },
    {
      name: 'helper-call-shorthand',
      src: 'function f(){ return createToolResult(null, { success: false, error: m, failureKind }); }',
      expect: { failureReturns: 1, attributed: 1 },
    },
    {
      name: 'type-position-semicolon',
      src: 'interface R { success: false; error: string }',
      expect: { failureReturns: 0 },
    },
    {
      name: 'comment-only',
      src: '// 此前各处只回 `{success:false,error}`，无 failureKind\nconst a = 1;',
      expect: { failureReturns: 0 },
    },
    {
      name: 'success-true',
      src: 'function f(){ return { success: true, data: 1 }; }',
      expect: { failureReturns: 0 },
    },
    {
      name: 'invalid-kind',
      src: "function f(){ return { success: false, failureKind: 'bogus' }; }",
      expect: { failureReturns: 1, attributed: 1, invalidKind: 1 },
    },
    {
      name: 'valid-kind-no-false',
      src: "function f(){ return { ok: false, failureKind: 'safety_blocked' }; }",
      expect: { failureReturns: 0, invalidKind: 0 },
    },
    {
      name: 'exempt-with-reason',
      src: "// @tool-failure-exempt 中间结果，信封在调用方组装\nfunction f(){ return { success: false, error: 'x' }; }",
      expect: { failureReturns: 1, exempt: 1, unattributed: 0 },
    },
    {
      name: 'exempt-without-reason',
      src: "// @tool-failure-exempt\nfunction f(){ return { success: false, error: 'x' }; }",
      expect: { failureReturns: 1, exempt: 0, unattributed: 1 },
    },
    {
      name: 'string-braces',
      src: "function f(){ const s = '{ success: false }'; return { success: false, failureKind: 'tool_error' }; }",
      expect: { failureReturns: 1, attributed: 1, unattributed: 0 },
    },
  ];

  const failures: string[] = [];
  for (const item of cases) {
    const reading = scanSource(item.src, `selftest/${item.name}.ts`, [], 0);
    for (const [key, expected] of Object.entries(item.expect)) {
      const actual = reading[key as keyof FileReading];
      if (actual !== expected) {
        failures.push(`${item.name}: ${key} 期望 ${expected}，实际 ${actual}`);
      }
    }
  }
  return failures;
}

/** `--check`：只拦新增（current > baseline ⇒ 违规）；基线缺失/非法 ⇒ fail-closed */
function runCheck(
  perFile: Record<string, FileReading>,
  totals: FileReading,
  fileCount: number
): number {
  const selfTestFailures = runSelfTest();
  if (selfTestFailures.length > 0) {
    console.error('❌ [lint:tool-failure] 判据自证失败（检查器不可信）：');
    for (const failure of selfTestFailures) console.error(`   - ${failure}`);
    console.error(
      '   处置：修复 scripts/lint-tool-failure-attribution.ts 的判据，不得调高基线绕过。'
    );
    return 2;
  }

  if (fileCount === 0 || totals.failureReturns === 0) {
    console.error(
      `❌ [lint:tool-failure] 扫描结果为 0 个工具文件或 0 个失败字面量（扫描根失效）` +
        `⇒ 按未通过处理（工具文件 ${fileCount}，失败字面量 ${totals.failureReturns}）。`
    );
    return 2;
  }

  if (!existsSync(BASELINE_PATH)) {
    console.error(
      `❌ [lint:tool-failure] 基线缺失：${relative(
        PROJECT_ROOT,
        BASELINE_PATH
      )} ⇒ fail-closed。`
    );
    return 2;
  }

  let baselineFiles: Record<string, number>;
  try {
    const parsed = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as {
      version?: unknown;
      files?: unknown;
    };
    if (
      parsed.version !== 1 ||
      typeof parsed.files !== 'object' ||
      parsed.files === null
    ) {
      throw new Error('version 或 files 结构非法');
    }
    baselineFiles = {};
    for (const [file, value] of Object.entries(
      parsed.files as Record<string, unknown>
    )) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw new Error(`files["${file}"] 不是非负数字`);
      }
      baselineFiles[file] = value;
    }
  } catch (error) {
    console.error(
      `❌ [lint:tool-failure] 基线不可解析/结构非法 ⇒ fail-closed：${String(error)}`
    );
    return 2;
  }

  const violations: Array<{ file: string; current: number; allowed: number }> =
    [];
  for (const [file, reading] of Object.entries(perFile)) {
    const allowed = baselineFiles[file] ?? 0;
    if (reading.unattributed > allowed) {
      violations.push({ file, current: reading.unattributed, allowed });
    }
  }
  const invalid = Object.entries(perFile).filter(
    ([, reading]) => reading.invalidKind > 0
  );

  const baselineTotal = Object.values(baselineFiles).reduce(
    (sum, value) => sum + value,
    0
  );

  if (violations.length > 0 || invalid.length > 0) {
    if (violations.length > 0) {
      console.error(
        `❌ [lint:tool-failure] 新增零归因失败出口 ${violations.length} 个文件` +
          `（基线合计 ${baselineTotal} → 当前 ${totals.unattributed}）：`
      );
      for (const item of violations.slice(0, 20)) {
        console.error(
          `   - ${item.file}：${item.current}（基线 ${item.allowed}）`
        );
      }
      if (violations.length > 20) {
        console.error(`   ……另有 ${violations.length - 20} 个文件`);
      }
    }
    if (invalid.length > 0) {
      console.error(
        `❌ [lint:tool-failure] failureKind 取值越界 ${invalid.length} 个文件` +
          `（合法取值见 packages/infra/.../ToolResult.ts 的 TOOL_FAILURE_KINDS）：`
      );
      for (const [file, reading] of invalid.slice(0, 20)) {
        console.error(`   - ${file}：${reading.invalidKind} 处`);
      }
    }
    console.error(
      '   处置：在失败返回的对象字面量里补 `failureKind`（取值必须是 TOOL_FAILURE_KINDS 之一）；' +
        '只有**下调**存量时才可跑 lint:tool-failure:baseline。'
    );
    return 1;
  }

  console.log(
    `✅ [lint:tool-failure] 无新增零归因失败出口（当前合计 ${totals.unattributed}，` +
      `基线合计 ${baselineTotal}；工具文件 ${fileCount}，失败字面量 ${totals.failureReturns}）。`
  );
  if (totals.unattributed < baselineTotal) {
    console.log(
      '   提示：存量已下降，可跑 lint:tool-failure:baseline 下调基线（不自动改写）。'
    );
  }
  return 0;
}

/** 文件所属包（`packages/tool-media/...` ⇒ `tool-media`；`app/src/tools/...` ⇒ `app`） */
function packageOf(relPath: string): string {
  const parts = relPath.split('/');
  if (parts[0] === 'packages' && parts.length > 2) return parts[1]!;
  return parts[0]!;
}

function main(): void {
  const write = process.argv.includes('--write');
  const check = process.argv.includes('--check');
  const files = collectFiles();
  const perFile: Record<string, FileReading> = {};
  const offenders: Offender[] = [];
  const totals = zero();

  for (const file of files) {
    const relPath = relative(PROJECT_ROOT, file).replace(/\\/g, '/');
    const reading = scanSource(
      readFileSync(file, 'utf8'),
      relPath,
      offenders,
      40
    );
    if (reading.failureReturns === 0 && reading.invalidKind === 0) continue;
    perFile[relPath] = reading;
    for (const key of Object.keys(totals) as (keyof FileReading)[]) {
      totals[key] += reading[key];
    }
  }

  console.log(
    '[lint:tool-failure] 工具失败归因扫描（success:false ⇒ failureKind）'
  );
  console.log(
    `扫描工具文件 ${files.length} 个；含失败字面量的文件 ${
      Object.keys(perFile).length
    } 个\n`
  );

  console.log('包                失败字面量  已归因  豁免  零归因  取值越界');
  const packages = [...new Set(Object.keys(perFile).map(packageOf))].sort();
  for (const pkg of packages) {
    const sum = zero();
    for (const [relPath, reading] of Object.entries(perFile)) {
      if (packageOf(relPath) !== pkg) continue;
      for (const key of Object.keys(sum) as (keyof FileReading)[]) {
        sum[key] += reading[key];
      }
    }
    console.log(
      `${pkg.padEnd(18)} ${String(sum.failureReturns).padStart(9)} ` +
        `${String(sum.attributed).padStart(7)} ${String(sum.exempt).padStart(5)} ` +
        `${String(sum.unattributed).padStart(7)} ${String(sum.invalidKind).padStart(9)}`
    );
  }
  console.log(
    `${'合计'.padEnd(17)} ${String(totals.failureReturns).padStart(9)} ` +
      `${String(totals.attributed).padStart(7)} ${String(totals.exempt).padStart(5)} ` +
      `${String(totals.unattributed).padStart(7)} ${String(totals.invalidKind).padStart(9)}`
  );

  const ranked = Object.entries(perFile)
    .filter(([, reading]) => reading.unattributed > 0)
    .sort((a, b) => b[1].unattributed - a[1].unattributed)
    .slice(0, 20);
  if (ranked.length > 0) {
    console.log('\n零归因最多的文件（前 20）:');
    for (const [relPath, reading] of ranked) {
      console.log(
        `  ${relPath}  零归因 ${reading.unattributed}/${reading.failureReturns}`
      );
    }
    console.log('\n零归因样本（前 40，供逐条判定）：');
    for (const item of offenders
      .filter((o) => !o.snippet.includes('未在 TOOL_FAILURE_KINDS'))
      .slice(0, 40)) {
      console.log(`  ${item.file}:${item.line}  ${item.snippet}`);
    }
  }

  if (check) {
    process.exit(runCheck(perFile, totals, files.length));
  }

  if (write) {
    mkdirSync(dirname(BASELINE_PATH), { recursive: true });
    const baseline = {
      version: 1,
      scanner: 'scripts/lint-tool-failure-attribution.ts',
      plan: 'dev_docs/20261212/错误处理统一治理-方案-20261212.md',
      scope: [
        'packages/tool-*/src/**/*Tool.{ts,tsx}',
        'app/src/tools/**/*Tool.{ts,tsx}',
        '（跳过 tests/__tests__/dist 与 *.test/*.spec/*.d.ts）',
      ],
      totals,
      note:
        'files 只登记零归因（unattributed）>0 的文件（值为零归因数）；未出现的文件即 0。' +
        '棘轮判据只看 unattributed；invalidKind 无基线（存量须为 0）。',
      files: Object.fromEntries(
        Object.entries(perFile)
          .filter(([, reading]) => reading.unattributed > 0)
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([relPath, reading]) => [relPath, reading.unattributed])
      ),
    };
    writeFileSync(
      BASELINE_PATH,
      `${JSON.stringify(baseline, null, 2)}\n`,
      'utf8'
    );
    console.log(`\n基线已写入 ${relative(PROJECT_ROOT, BASELINE_PATH)}`);
  } else {
    console.log(
      '\n提示：生成/下调基线用 --write（lint:tool-failure:baseline）；' +
        '门禁以本基线做「只减不增」棘轮。'
    );
  }

  process.exit(0);
}

main();
