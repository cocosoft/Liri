/**
 * 错误处理统一治理 · catch 出口扫描（E1，P0：**只报告**）
 *
 * **背景**（`dev_docs/20261212/错误处理统一治理-方案-20261212.md` §1）：
 * `project_rules.md §1.9` 要求「所有 catch 块必须通过 `handleError()` 统一处理」，
 * 非关键路径须标 `@ignore-catch` 并写明原因；但全仓**没有任何自动检查** ⇒ 该规范
 * 只能靠人工自觉，实测约三成 catch 既不处理也不标注（静默吞异常）。
 *
 * **本脚本的职责（单一）**：回答「每个 catch 块把错误交给了谁」，把答案落成
 * 逐文件基线，供 P1 棘轮门禁消费。**P0 不阻断**：默认 `--report` 恒 `exit 0`，
 * 仅 `--write` 生成/下调基线。
 *
 * **出口判据（互斥，按优先级）**：
 *  1. `reported`   —— 统一入口 / 日志 / 前端错误态：`handleError`、`handleClientError`、
 *     `sendError`、`sendApiError`、`reportError`、`safeLog`、`logError`、`logger.*`、`console.*`、
 *     以及**本地包装函数**（函数体内调用了前三者，如 `rbac.ts` 的 `failure()`）、
 *     前端 `set({ error })` / `setError` / toast；
 *  2. `rethrow`    —— `throw` / `reject` / Node 风格 `callback(err)`（把错误交还调用方）；
 *  3. `structured` —— `return { ... error / success:false / ok:false }`（结构化传播，不是吞掉）；
 *  4. `ignore`     —— `@ignore-catch` 标注（规范允许的显式忽略）；
 *  5. `silent`     —— 以上皆非 ⇒ **违规**（既不处理、也不传播、也不标注）。
 *
 * **如实边界**：文本级判定，不做类型信息。已知漏判：跨文件 helper（本文件内未定义）、
 * 计算属性调用（`handlers[action](err)`）、类方法包装器（仅识别 `function` 与
 * `const/let` 箭头/函数表达式）。基线读数用于**棘轮**而非「合规证明」，新增误报
 * 应修判据，不得直接调高基线绕过。
 *
 * **运行**：
 *  - `cd app && bun run lint:error-handling:report`（只报告，恒 exit 0）
 *  - `cd app && bun run lint:error-handling:check`（**门禁**：只拦新增）
 *  - `cd app && bun run lint:error-handling:baseline`（生成/下调基线，写
 *    `.trae/architecture/error-handling-baseline.json`）
 *
 * **退出码（`--check`）**：0 无回归；1 出现新增静默 catch；2 基线缺失/非法、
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

import { matchBrace, maskJs } from './lib/jsMask';
import { resolveSourceRootPaths } from './lib/sourceRoots';

/**
 * 项目根（`scripts/` 的父目录）。
 * `PYAPP_PROJECT_DIR` 覆盖用于**门禁自证**（临时夹具根），与其它门禁同口径。
 */
const PROJECT_ROOT = process.env.PYAPP_PROJECT_DIR
  ? resolve(process.env.PYAPP_PROJECT_DIR)
  : join(import.meta.dir, '..');

/** 基线真源（与 `timer-unref-baseline.json` / `hardcode-gate-baseline.json` 同目录） */
const BASELINE_PATH = join(
  PROJECT_ROOT,
  '.trae',
  'architecture',
  'error-handling-baseline.json'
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

/** 统一入口（直接调用即视为已上报） */
const UNIFIED_ENTRY =
  /\b(handleError|handleClientError|sendError|sendApiError|reportError|safeLog|logError)\s*\(/;

/** 日志出口 */
const LOG_ENTRY =
  /\b(?:[A-Za-z_$][\w$]*(?:Logger|logger)|logger|console|log)\.\w+\s*\(|\b(?:log[A-Z][A-Za-z0-9_$]*|[A-Za-z0-9_$]*Log)\s*\(|\bthis\.(?:log|logger)[A-Za-z0-9_$]*\s*\(|\blog\s*\(/;

/** 前端错误态 */
const CLIENT_STATE =
  /(set\w*Error|setError|showToast|addToast|showNotification|toast|notification|message\.error|set\s*\(\s*\{[^}]*\berror\s*:|this\.error\s*=|errorMsg\s*=|errorMessage\s*=)/;

/** 结构化失败返回（错误被交给调用方，不算静默吞掉） */
const STRUCTURED_RETURN =
  /\breturn\s*\{[^}]*\b(error|errors|success\s*:\s*false|ok\s*:\s*false|valid\s*:\s*false|skippedReason)\b/;

/** 结构化失败返回（含一层嵌套对象后声明 error/errors 字段） */
const STRUCTURED_NESTED_RETURN =
  /\breturn\s*\{[^{}]*\{[^{}]*\}[^{}]*\b(?:errors?)\s*:/;

/** 失败变量赋值（在 catch 中记录错误，随后作为结果字段返回） */
const STRUCTURED_ERROR_ASSIGN = /\berror\s*=(?!\s*(?:null|undefined)\b)/;

/** CLI 文本结果（return { type:'text', value: ... }） */
const STRUCTURED_CLI_RESULT_RETURN = /\breturn\s*\{[^}]*\bvalue\s*:/;

/** 结构化结果写入（如 catch 将失败转成 { name, level, message } 诊断对象） */
const STRUCTURED_RESULT_WRITER =
  /\b(?:addResult|recordResult|addDiagnostic|pushResult)\s*\(\s*\{[^}]*\b(?:message|name|level|status)\b/;

/** 结构化结果数组写入（如 catch 将失败项 push 到 results） */
const STRUCTURED_PUSH =
  /\.push\s*\(\s*\{[^}]*(?:\b(?:error|errors|severity)\b|\b(?:ok|success|valid)\s*:\s*false\b)[^}]*\}/;

/** 失败集合写入（errors/failedIds/failures/issues/warnings 等数组累积失败信息） */
const FAILURE_COLLECTION_PUSH =
  /\b(?:errors|failures|failed[A-Za-z0-9_$]*|issues|warnings)\.push\s*\(/;

/** 结构化 HTTP 错误响应（res.end(JSON.stringify({ success:false/error }))） */
const STRUCTURED_RESPONSE =
  /\bJSON\.stringify\s*\(\s*\{[^}]*\b(?:success\s*:\s*false\b|ok\s*:\s*false\b|valid\s*:\s*false\b|error\s*:)/;

/** 结构化 HTTP 错误响应辅助函数（json(res, 4xx/5xx, { error })） */
const STRUCTURED_HTTP_HELPER_RESPONSE =
  /\bjson\s*\(\s*res\s*,\s*[45]\d{2}\s*,\s*\{[^}]*\berror\s*:/;

/** Node 风格回调错误传递（callback(err)/cb(error)/done(e)） */
const CALLBACK_ERROR_ENTRY =
  /\b(?:callback|cb|done)\s*(?:\?\.\s*)?\(\s*(?:err|error|e)\b(?!\s*\.)/;

interface FileReading {
  catchTotal: number;
  reported: number;
  rethrow: number;
  structured: number;
  ignoreCatch: number;
  silent: number;
}

interface Offender {
  file: string;
  line: number;
  snippet: string;
}

const zero = (): FileReading => ({
  catchTotal: 0,
  reported: 0,
  rethrow: 0,
  structured: 0,
  ignoreCatch: 0,
  silent: 0,
});

/** 收集源码文件（`app/src` + `packages/<pkg>/src` + `client/src`） */
function collectFiles(): string[] {
  const roots = resolveSourceRootPaths(PROJECT_ROOT);
  const clientSrc = join(PROJECT_ROOT, 'client', 'src');
  if (statSyncSafe(clientSrc)?.isDirectory()) roots.push(clientSrc);

  const out: string[] = [];
  for (const root of roots) walk(root, out);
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
    else if (/\.(ts|tsx)$/.test(name) && !SKIP_FILE.test(name)) out.push(full);
  }
}

/**
 * 收集本文件内「包装统一入口」的函数名。
 *
 * 只为消除误报：`catch (e) { return failure(e, ...) }` 其中 `failure()` 内部已调
 * `handleError` ⇒ 该 catch 实际已上报。仅识别 `function NAME(` 与 `const NAME = (...)`
 * 两种形态（类方法见文件头「如实边界」）。
 */
function collectWrapperNames(masked: string): Set<string> {
  const names = new Set<string>();
  const header =
    /(?:function\s+(\w+)\s*\(|(?:const|let)\s+(\w+)\s*=\s*(?:async\s*)?(?:\(|function\b))/g;
  let match: RegExpExecArray | null;
  while ((match = header.exec(masked))) {
    const name = match[1] ?? match[2];
    if (!name) continue;
    const parenIndex = masked.indexOf('(', match.index);
    const openIndex = masked.indexOf('{', parenIndex);
    if (openIndex === -1) continue;
    const block = matchBrace(masked, openIndex);
    if (!block) continue;
    if (UNIFIED_ENTRY.test(block.body)) names.add(name);
  }
  return names;
}

/** 判定 catch 块归类 */
function classify(
  maskedBody: string,
  rawBody: string,
  before: string,
  wrappers: Set<string>
): keyof Omit<FileReading, 'catchTotal'> {
  const statements = maskedBody.trim();
  const hasIgnore =
    /@ignore-catch/.test(rawBody) || /@ignore-catch/.test(before);
  if (statements.length === 0) return hasIgnore ? 'ignoreCatch' : 'silent';
  if (UNIFIED_ENTRY.test(statements)) return 'reported';
  if (LOG_ENTRY.test(statements) || CLIENT_STATE.test(statements))
    return 'reported';
  if (
    /\b(throw|reject)\b/.test(statements) ||
    CALLBACK_ERROR_ENTRY.test(statements)
  )
    return 'rethrow';
  if (STRUCTURED_RETURN.test(statements)) return 'structured';
  if (STRUCTURED_NESTED_RETURN.test(statements)) return 'structured';
  if (STRUCTURED_ERROR_ASSIGN.test(statements)) return 'structured';
  if (STRUCTURED_CLI_RESULT_RETURN.test(statements)) return 'structured';
  if (STRUCTURED_RESULT_WRITER.test(statements)) return 'structured';
  if (STRUCTURED_PUSH.test(statements)) return 'structured';
  if (FAILURE_COLLECTION_PUSH.test(statements)) return 'structured';
  if (STRUCTURED_RESPONSE.test(statements)) return 'structured';
  if (STRUCTURED_HTTP_HELPER_RESPONSE.test(statements)) return 'structured';
  for (const name of wrappers) {
    if (new RegExp(`\\b${name}\\s*\\(`).test(statements)) return 'reported';
  }
  if (hasIgnore) return 'ignoreCatch';
  return 'silent';
}

/** 扫描源码文本（单文件；测试与自证直接复用） */
function scanSource(
  raw: string,
  relPath: string,
  offenders: Offender[],
  maxOffenders: number
): FileReading {
  const src = maskJs(raw);
  const wrappers = collectWrapperNames(src);
  const reading = zero();

  const re = /\bcatch\b/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(src))) {
    const lineStart = src.lastIndexOf('\n', match.index) + 1;
    const lineText = src.slice(lineStart, match.index);
    if (/^\s*(\/\/|\*|\/\*)/.test(lineText)) continue;

    let i = match.index + 'catch'.length;
    while (i < src.length && /\s/.test(src[i])) i++;
    if (src[i] === '(') {
      let depth = 0;
      for (; i < src.length; i++) {
        if (src[i] === '(') depth++;
        else if (src[i] === ')') {
          depth--;
          if (depth === 0) {
            i++;
            break;
          }
        }
      }
    }
    while (i < src.length && /\s/.test(src[i])) i++;
    if (src[i] !== '{') continue;

    const block = matchBrace(src, i);
    if (!block) continue;
    re.lastIndex = block.end;

    const lineNo = src.slice(0, match.index).split('\n').length;
    const before = raw.slice(0, lineStart).split('\n').slice(-3).join('\n');
    const rawBody = raw.slice(i + 1, block.end - 1);
    const kind = classify(block.body, rawBody, before, wrappers);

    reading.catchTotal++;
    reading[kind]++;
    if (kind === 'silent' && offenders.length < maxOffenders) {
      offenders.push({
        file: relPath,
        line: lineNo,
        snippet: rawBody.trim().slice(0, 80).replace(/\s+/g, ' '),
      });
    }
  }

  return reading;
}

/** 扫描单文件（读盘） */
function scanFile(
  file: string,
  relPath: string,
  offenders: Offender[],
  maxOffenders: number
): FileReading {
  return scanSource(
    readFileSync(file, 'utf8'),
    relPath,
    offenders,
    maxOffenders
  );
}

/**
 * 门禁自证：判据必须能**同时**说"是"和"不是"。
 *
 * 若哪天 `classify()` 退化成「永远 reported」或永远 silent，本函数立即失败
 * ⇒ `--check` 以 exit 2 阻断（AR-3：检查器不可信时不得当作通过）。
 */
function runSelfTest(): string[] {
  const cases: Array<{
    name: string;
    src: string;
    expect: Partial<FileReading>;
  }> = [
    {
      name: 'silent',
      src: 'function f(){ try { a(); } catch (e) { return null; } }',
      expect: { catchTotal: 1, silent: 1 },
    },
    {
      name: 'reported-handleError',
      src: 'function f(){ try { a(); } catch (e) { handleError(e, {}); } }',
      expect: { catchTotal: 1, reported: 1 },
    },
    {
      name: 'reported-sendApiError',
      src: 'function f(res){ try { a(); } catch (e) { sendApiError(res, { status: 500 }); } }',
      expect: { catchTotal: 1, reported: 1 },
    },
    {
      name: 'reported-logger',
      src: 'function f(){ try { a(); } catch (e) { logger.warn(e); } }',
      expect: { catchTotal: 1, reported: 1 },
    },
    {
      name: 'reported-prefixed-logger',
      src: 'function f(){ try { a(); } catch (e) { storeLogger.warn(e); } }',
      expect: { catchTotal: 1, reported: 1 },
    },
    {
      name: 'reported-log-helper',
      src: 'function f(){ try { a(); } catch (e) { logForDebugging(e); } }',
      expect: { catchTotal: 1, reported: 1 },
    },
    {
      name: 'reported-suffixed-log-helper',
      src: 'function f(){ try { a(); } catch (e) { cg3Log("m", "warn", "x", { error: e }); } }',
      expect: { catchTotal: 1, reported: 1 },
    },
    {
      name: 'reported-this-log-helper',
      src: 'class C { log(...args){ console.error(...args); } run(){ try { a(); } catch (e) { this.log("error", e); } } }',
      expect: { catchTotal: 1, reported: 1 },
    },
    {
      name: 'reported-local-log-helper',
      src: 'function log(level, msg, e){ console.error(level, msg, e); } function f(){ try { a(); } catch (e) { log("error", "failed", e); } }',
      expect: { catchTotal: 1, reported: 1 },
    },
    {
      name: 'reported-showNotification',
      src: 'function f(){ try { a(); } catch (e) { showNotification(String(e), "error"); } }',
      expect: { catchTotal: 1, reported: 1 },
    },
    {
      name: 'reported-wrapper',
      src: 'function failure(e){ handleError(e, {}); } function f(){ try { a(); } catch (e) { return failure(e); } }',
      expect: { catchTotal: 1, reported: 1 },
    },
    {
      name: 'ignore-catch',
      src: 'function f(){ try { a(); } catch (e) { /* @ignore-catch — 探测失败可忽略 */ } }',
      expect: { catchTotal: 1, ignoreCatch: 1 },
    },
    {
      name: 'rethrow',
      src: 'function f(){ try { a(); } catch (e) { throw e; } }',
      expect: { catchTotal: 1, rethrow: 1 },
    },
    {
      name: 'rethrow-node-callback',
      src: 'function f(callback){ try { a(); } catch (e) { callback?.(e); } }',
      expect: { catchTotal: 1, rethrow: 1 },
    },
    {
      name: 'silent-callback-null-first-arg',
      src: 'function f(callback){ try { a(); } catch (e) { callback?.(null, []); } }',
      expect: { catchTotal: 1, silent: 1 },
    },
    {
      name: 'structured',
      src: 'function f(){ try { a(); } catch (e) { return { success: false, error: e }; } }',
      expect: { catchTotal: 1, structured: 1 },
    },
    {
      name: 'structured-nested-error-return',
      src: 'function f(){ try { a(); } catch (e) { return { settings: {}, errors: [{ message: String(e) }] }; } }',
      expect: { catchTotal: 1, structured: 1 },
    },
    {
      name: 'structured-result-writer',
      src: 'function f(){ try { a(); } catch (e) { this.addResult({ name: "x", level: 2, message: "failed" }); } }',
      expect: { catchTotal: 1, structured: 1 },
    },
    {
      name: 'structured-push-failure',
      src: 'function f(){ try { a(); } catch (e) { results.push({ id: "x", ok: false, error: String(e) }); } }',
      expect: { catchTotal: 1, structured: 1 },
    },
    {
      name: 'structured-valid-false-return',
      src: 'function f(){ try { a(); } catch (e) { return { valid: false, errors: [String(e)] }; } }',
      expect: { catchTotal: 1, structured: 1 },
    },
    {
      name: 'structured-http-error-response',
      src: 'function f(res){ try { a(); } catch (e) { res.end(JSON.stringify({ success: false, error: String(e) })); } }',
      expect: { catchTotal: 1, structured: 1 },
    },
    {
      name: 'structured-http-error-envelope',
      src: 'function f(res){ try { a(); } catch (e) { res.end(JSON.stringify({ error: { message: String(e) } })); } }',
      expect: { catchTotal: 1, structured: 1 },
    },
    {
      name: 'structured-http-helper-error-response',
      src: 'function f(res){ try { a(); } catch (e) { json(res, 500, { error: String(e) }); } }',
      expect: { catchTotal: 1, structured: 1 },
    },
    {
      name: 'structured-failure-collection-push',
      src: 'function f(){ const errors=[]; try { a(); } catch (e) { errors.push(String(e)); } return errors; }',
      expect: { catchTotal: 1, structured: 1 },
    },
    {
      name: 'structured-issue-collection-push',
      src: 'function f(){ const issues=[]; try { a(); } catch (e) { issues.push(String(e)); } return { ok: issues.length === 0, issues }; }',
      expect: { catchTotal: 1, structured: 1 },
    },
    {
      name: 'structured-skipped-reason-return',
      src: 'function f(){ try { a(); } catch (e) { return { skippedReason: String(e) }; } }',
      expect: { catchTotal: 1, structured: 1 },
    },
    {
      name: 'structured-error-variable-assign',
      src: 'let error; function f(){ try { a(); } catch (e) { error = String(e); } return { error }; }',
      expect: { catchTotal: 1, structured: 1 },
    },
    {
      name: 'silent-error-reset',
      src: 'let error; function f(){ try { a(); } catch (e) { error = null; } }',
      expect: { catchTotal: 1, silent: 1 },
    },
    {
      name: 'structured-cli-error-text',
      src: 'function f(){ try { a(); } catch (e) { return { type: "text", value: `Error: ${e}` }; } }',
      expect: { catchTotal: 1, structured: 1 },
    },
    {
      name: 'silent-result-without-structured-object',
      src: 'function f(){ try { a(); } catch (e) { this.addResult(e); } }',
      expect: { catchTotal: 1, silent: 1 },
    },
    {
      name: 'silent-push-without-structured-object',
      src: 'function f(){ try { a(); } catch (e) { results.push(e); } }',
      expect: { catchTotal: 1, silent: 1 },
    },
    {
      name: 'string-braces',
      src: 'function f(){ try { a("{ not a block }"); } catch (e) { handleError(e, {}); } }',
      expect: { catchTotal: 1, reported: 1, silent: 0 },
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
  totals: FileReading
): number {
  const selfTestFailures = runSelfTest();
  if (selfTestFailures.length > 0) {
    console.error('❌ [lint:error-handling] 判据自证失败（检查器不可信）：');
    for (const failure of selfTestFailures) console.error(`   - ${failure}`);
    console.error(
      '   处置：修复 scripts/lint-error-handling.ts 的判据，不得调高基线绕过。'
    );
    return 2;
  }

  if (totals.catchTotal === 0) {
    console.error(
      '❌ [lint:error-handling] 扫描结果为 0 个 catch（扫描根失效）⇒ 按未通过处理。'
    );
    return 2;
  }

  if (!existsSync(BASELINE_PATH)) {
    console.error(
      `❌ [lint:error-handling] 基线缺失：${relative(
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
      `❌ [lint:error-handling] 基线不可解析/结构非法 ⇒ fail-closed：${String(
        error
      )}`
    );
    return 2;
  }

  const violations: Array<{ file: string; current: number; allowed: number }> =
    [];
  for (const [file, reading] of Object.entries(perFile)) {
    const allowed = baselineFiles[file] ?? 0;
    if (reading.silent > allowed) {
      violations.push({ file, current: reading.silent, allowed });
    }
  }

  const baselineTotal = Object.values(baselineFiles).reduce(
    (sum, value) => sum + value,
    0
  );
  if (violations.length > 0) {
    console.error(
      `❌ [lint:error-handling] 新增静默 catch ${violations.length} 个文件（基线合计 ${baselineTotal} → 当前 ${totals.silent}）：`
    );
    for (const item of violations.slice(0, 20)) {
      console.error(
        `   - ${item.file}：${item.current}（基线 ${item.allowed}）`
      );
    }
    if (violations.length > 20) {
      console.error(`   ……另有 ${violations.length - 20} 个文件`);
    }
    console.error(
      '   处置：调 handleError / 显式重抛 / 标注 @ignore-catch 并写明原因；' +
        '只有**下调**存量时才可跑 lint:error-handling:baseline。'
    );
    return 1;
  }

  console.log(
    `✅ [lint:error-handling] 无新增静默 catch（当前合计 ${totals.silent}，基线合计 ${baselineTotal}）。`
  );
  if (totals.silent < baselineTotal) {
    console.log(
      '   提示：存量已下降，可跑 lint:error-handling:baseline 下调基线（不自动改写）。'
    );
  }
  return 0;
}

function pct(part: number, total: number): string {
  return total === 0 ? '0.0%' : `${((part / total) * 100).toFixed(1)}%`;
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
    const reading = scanFile(file, relPath, offenders, 30);
    if (reading.catchTotal === 0) continue;
    perFile[relPath] = reading;
    for (const key of Object.keys(totals) as (keyof FileReading)[]) {
      totals[key] += reading[key];
    }
  }

  const covered =
    totals.reported + totals.rethrow + totals.structured + totals.ignoreCatch;
  const layerOf = (relPath: string): string =>
    relPath.startsWith('app/')
      ? 'app'
      : relPath.startsWith('client/')
        ? 'client'
        : 'packages';

  console.log('[lint:error-handling] 错误处理 catch 出口扫描');
  console.log(
    `扫描文件 ${files.length} 个；含 catch 的文件 ${Object.keys(perFile).length} 个\n`
  );

  console.log('区域       catch   已上报  重抛  结构化  @ignore  静默');
  for (const layer of ['app', 'client', 'packages']) {
    const sum = zero();
    for (const [relPath, reading] of Object.entries(perFile)) {
      if (layerOf(relPath) !== layer) continue;
      for (const key of Object.keys(sum) as (keyof FileReading)[]) {
        sum[key] += reading[key];
      }
    }
    if (sum.catchTotal === 0) continue;
    console.log(
      `${layer.padEnd(10)} ${String(sum.catchTotal).padStart(5)} ` +
        `${String(sum.reported).padStart(7)} ${String(sum.rethrow).padStart(5)} ` +
        `${String(sum.structured).padStart(6)} ${String(sum.ignoreCatch).padStart(7)} ` +
        `${String(sum.silent).padStart(5)}`
    );
  }
  console.log(
    `${'合计'.padEnd(9)} ${String(totals.catchTotal).padStart(5)} ` +
      `${String(totals.reported).padStart(7)} ${String(totals.rethrow).padStart(5)} ` +
      `${String(totals.structured).padStart(6)} ${String(totals.ignoreCatch).padStart(7)} ` +
      `${String(totals.silent).padStart(5)}`
  );
  console.log(
    `\n有效出口覆盖率 ${pct(covered, totals.catchTotal)}` +
      `（已上报 ${pct(totals.reported, totals.catchTotal)} / ` +
      `重抛 ${pct(totals.rethrow, totals.catchTotal)} / ` +
      `结构化 ${pct(totals.structured, totals.catchTotal)} / ` +
      `@ignore-catch ${pct(totals.ignoreCatch, totals.catchTotal)}）`
  );

  const ranked = Object.entries(perFile)
    .filter(([, reading]) => reading.silent > 0)
    .sort((a, b) => b[1].silent - a[1].silent)
    .slice(0, 15);
  if (ranked.length > 0) {
    console.log('\n静默 catch 最多的文件（前 15）:');
    for (const [relPath, reading] of ranked) {
      console.log(
        `  ${relPath}  silent=${reading.silent}/${reading.catchTotal}`
      );
    }
    console.log('\n静默样本（前 30，供逐条判定是否误报）:');
    for (const item of offenders.slice(0, 30)) {
      console.log(`  ${item.file}:${item.line}  ${item.snippet}`);
    }
  }

  if (check) {
    process.exit(runCheck(perFile, totals));
  }

  if (write) {
    mkdirSync(dirname(BASELINE_PATH), { recursive: true });
    const baseline = {
      version: 1,
      scanner: 'scripts/lint-error-handling.ts',
      plan: 'dev_docs/20261212/错误处理统一治理-方案-20261212.md',
      scope: [
        'app/src',
        'client/src',
        'packages/*/src',
        '（跳过 tests/__tests__/dist/vendor/third_party 与 *.test/*.spec/*.d.ts）',
      ],
      totals,
      note: 'files 只登记 silent>0 的文件（值为静默 catch 数）；未出现的文件即 0。棘轮判据只看 silent。',
      files: Object.fromEntries(
        Object.entries(perFile)
          .filter(([, reading]) => reading.silent > 0)
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([relPath, reading]) => [relPath, reading.silent])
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
      '\n提示：生成/下调基线用 --write（lint:error-handling:baseline）；' +
        'P1 起以本基线做「只减不增」棘轮。'
    );
  }

  process.exit(0);
}

main();
