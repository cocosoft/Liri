/**
 * 错误子模块"接线状态"门禁（R19，P4：`error/` 导出无消费者必须标注）
 *
 * **背景**（`dev_docs/20261212/错误处理统一治理-方案-20261212.md` §4 P4）：
 * `packages/infra/src/error/**` 里存在"**存在但无人用**"的子模块 —— 静态盘点（2026-12-12）：
 *  - `APISceneClassifier`（`classifyAPIScene` 零生产消费者；仅 `setAPISceneEnvReader` 被
 *    `app/src/bootstrap/preflight.ts` 接线）；
 *  - `APIErrorMessages`（`{APIErrorMessages}` 零消费者）；
 *  - `formatter.ts#ErrorFormatter`、`safeLog.ts#SafeLogger`（零消费者）；
 *  - `ErrorClassifier`（`getErrorClassifier` / `classifyError` 零消费者；`ErrorRecoveryManager`
 *    自带**私有** `classifyError()`，**并不**消费本模块 —— 方案 §4 P4 原文此处表述有误，已订正）。
 *
 * 「存在但无人用」不是无害的：读者无法从代码判断哪套是权威实现（双轨），新增者会随手再写第三套
 * （CS01 归一化）。方案裁定（CD01–CD07 约束下**不删文件**）：要么接线，要么**显式标注未接线**
 * 并留观察期。本门禁即"标注有没有漏"的读数。
 *
 * **判据（文本级，单一问题）**：`packages/infra/src/error/**` 里的每个导出符号，
 * 若在**定义文件之外**没有任何标识符引用（排除 barrel 与注释/字符串内的提及），
 * 则其定义处必须带 `@deprecated` 标记（声明级 JSDoc 或文件头模块级）。
 *
 * **如实边界**（新增误报应修判据，不得调高基线绕过 —— CS06）：
 *  - 标识符级计数，不做 AST / 类型信息：`foo` 与 `obj.foo` 都算一次引用（宁可漏判不误杀）；
 *  - barrel（`error/index.ts` 及子目录 `index.ts`）**不参与计数** —— 转出不是消费；
 *  - 注释与字符串/模板字面量先屏蔽（`scripts/lib/jsMask.ts`）——"注释里提到"不是消费者；
 *  - `export { a, b } from '…'` 形式的**转出声明**不在扫描面内（只统计 `export <decl>`）；
 *  - 测试也算消费者（被用例覆盖即"有人用"），门禁不判"生产消费者"这一更严口径。
 *
 * **运行**：
 *  - `cd app && bun run lint:error-consumers:report`（只报告，恒 exit 0）
 *  - `cd app && bun run lint:error-consumers:check`（**门禁**：只拦新增）
 *  - `cd app && bun run lint:error-consumers:baseline`（生成/下调基线，写
 *    `.trae/architecture/error-module-consumers-baseline.json`）
 *
 * **退出码（`--check`）**：0 无新增；1 出现"无消费者且未标注"的导出；2 基线缺失/非法、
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

import { maskJs } from './lib/jsMask';
import { resolveSourceRoots } from './lib/sourceRoots';

/** 项目根（`scripts/` 的父目录）；`PYAPP_PROJECT_DIR` 覆盖用于门禁自证夹具 */
const PROJECT_ROOT = process.env.PYAPP_PROJECT_DIR
  ? resolve(process.env.PYAPP_PROJECT_DIR)
  : join(import.meta.dir, '..');

/** 被治理的模块根（单一事实源：`packages/infra/src/error`） */
const ERROR_DIR = join(PROJECT_ROOT, 'packages', 'infra', 'src', 'error');

/** 基线真源（与其它门禁基线同目录） */
const BASELINE_PATH = join(
  PROJECT_ROOT,
  '.trae',
  'architecture',
  'error-module-consumers-baseline.json'
);

/** 扫描跳过目录（依赖、产物、工具目录） */
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  '.git',
  'coverage',
  'vendor',
  'third_party',
]);

/** 扫描跳过文件（测试与声明） */
const SKIP_FILE = /\.(d|test|spec)\.tsx?$/;

/** `export <decl>` 声明（不看 `export { … }` 转出，也不看 `export default`） */
const EXPORT_DECL =
  /^[ \t]*export[ \t]+(?:declare[ \t]+)?(?:abstract[ \t]+)?(?:async[ \t]+)?(?:function|class|const|let|var|enum|interface|type)[ \t]+([A-Za-z_$][\w$]*)/gm;

/** 标识符（用于引用计数） */
const IDENT = /\b[A-Za-z_$][\w$]*/g;

interface ExportDecl {
  name: string;
  /** 1-based 行号（报告用） */
  line: number;
  /** 是否带 `@deprecated`（声明级 JSDoc 或文件头模块级） */
  deprecated: boolean;
}

interface FileReading {
  /** 导出符号数 */
  exports: number;
  /** 定义文件之外零引用的导出数 */
  unused: number;
  /** 其中已标 `@deprecated` 的个数（观察期登记） */
  deprecated: number;
  /** 零引用且未标注（棘轮判据） */
  unmarked: number;
}

const zero = (): FileReading => ({
  exports: 0,
  unused: 0,
  deprecated: 0,
  unmarked: 0,
});

function statSyncSafe(path: string) {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

/** 递归收集 `*.ts`（跳过 barrel `index.ts`） */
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
    if (st.isDirectory()) {
      walk(full, out);
      continue;
    }
    if (SKIP_FILE.test(name)) continue;
    if (name === 'index.ts') continue;
    if (!/\.tsx?$/.test(name)) continue;
    out.push(full);
  }
}

/** 被治理的模块文件（`packages/infra/src/error/**`，排除 barrel 与测试） */
function collectModuleFiles(): string[] {
  const out: string[] = [];
  if (statSyncSafe(ERROR_DIR)?.isDirectory()) walk(ERROR_DIR, out);
  return out.sort();
}

/**
 * 消费者扫描面：源码根（`app/src` + `packages/*\/src`）+ `client/src` + `app/tests` + `tests`。
 *
 * 为什么要单独补 `client/src`：`resolveSourceRoots()` 只回答"后端源码根"，前端不在其中，
 * 而前端同样可能消费 `error/` 的导出（例如 `ErrorCategory` 的同值约束）。
 */
function collectConsumerFiles(): string[] {
  const roots = resolveSourceRoots(PROJECT_ROOT).map((root) => root.path);
  for (const extra of [
    join(PROJECT_ROOT, 'client', 'src'),
    join(PROJECT_ROOT, 'app', 'tests'),
    join(PROJECT_ROOT, 'tests'),
  ]) {
    if (statSyncSafe(extra)?.isDirectory()) roots.push(extra);
  }

  const out: string[] = [];
  for (const root of roots) walkConsumers(root, out);
  return out.sort();
}

/** 消费者侧递归（barrel 仍要扫：`packages/infra/src/error/index.ts` 之外的 barrel 是真消费） */
function walkConsumers(dir: string, out: string[]): void {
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
    if (st.isDirectory()) {
      walkConsumers(full, out);
      continue;
    }
    if (!/\.tsx?$/.test(name)) continue;
    if (name === 'index.ts' && isErrorBarrel(full)) continue;
    out.push(full);
  }
}

/** 是否 `error/` 下的 barrel（转出不算消费） */
function isErrorBarrel(fullPath: string): boolean {
  const normalized = fullPath.replace(/\\/g, '/');
  const marker = '/packages/infra/src/error/';
  return normalized.includes(marker);
}

/** 单文件标识符计数（屏蔽注释与字符串后） */
function countIdents(
  masked: string,
  into?: Map<string, number>
): Map<string, number> {
  const target = into ?? new Map<string, number>();
  let match: RegExpExecArray | null;
  IDENT.lastIndex = 0;
  while ((match = IDENT.exec(masked))) {
    const name = match[0];
    target.set(name, (target.get(name) ?? 0) + 1);
  }
  return target;
}

/**
 * 判定某导出声明是否带 `@deprecated`。
 *
 * 两个层级（二者任一命中即算"已登记"）：
 *  1. **文件头模块级**：文件起始注释块（第一个 `*\/` 之前）含 `@deprecated` ⇒ 整模块未接线；
 *  2. **声明级**：声明前最近的 `/** … *\/` 注释块含 `@deprecated`。
 *
 * 为什么允许模块级：本方案的处置是"整模块未接线 ⇒ 整模块标注"，逐个符号重复写同一段
 * JSDoc 只会制造噪声，且易漏改（新增导出默认继承模块结论）。
 */
function hasDeprecatedMarker(raw: string, declIndex: number): boolean {
  const headerEnd = raw.indexOf('*/');
  const header = headerEnd === -1 ? raw.slice(0, 400) : raw.slice(0, headerEnd);
  if (headerEnd !== -1 && headerEnd < 4000 && /@deprecated\b/.test(header)) {
    return true;
  }

  const before = raw.slice(Math.max(0, declIndex - 800), declIndex);
  const blockStart = before.lastIndexOf('/**');
  if (blockStart !== -1) {
    const block = before.slice(blockStart);
    // 注释块必须在声明之前闭合（否则属于上一次声明的尾部残留）
    if (!block.includes('*/') || /@deprecated\b/.test(block)) {
      return /@deprecated\b/.test(block);
    }
  }
  const tail = before.slice(-300);
  return /^[ \t]*\/\/[^\n]*@deprecated\b/m.test(tail);
}

/** 解析一个模块文件的导出声明（含废弃标注） */
function analyzeModule(raw: string): ExportDecl[] {
  const masked = maskJs(raw);
  const decls: ExportDecl[] = [];
  EXPORT_DECL.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = EXPORT_DECL.exec(masked))) {
    const name = match[1];
    if (!name) continue;
    decls.push({
      name,
      line: masked.slice(0, match.index).split('\n').length,
      deprecated: hasDeprecatedMarker(raw, match.index),
    });
  }
  return decls;
}

/** 按引用计数挑出"零引用"的导出（`refCount` 已扣除定义文件内部引用） */
function pickUnused(
  decls: ExportDecl[],
  refCount: (name: string) => number
): ExportDecl[] {
  return decls.filter((decl) => refCount(decl.name) <= 0);
}

/**
 * 门禁自证：判据必须能**同时**说"是"和"不是"。
 *
 * 若哪天 `analyzeModule()` 退化成「永远无消费者」或「永远有消费者」，本函数立即失败
 * ⇒ `--check` 以 exit 2 阻断（AR-3：检查器不可信时不得当作通过）。
 */
function runSelfTest(): string[] {
  const failures: string[] = [];
  const expect = (label: string, actual: unknown, wanted: unknown): void => {
    if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
      failures.push(
        `${label}: 期望 ${JSON.stringify(wanted)}，实际 ${JSON.stringify(actual)}`
      );
    }
  };

  // 1. 导出声明识别
  expect(
    'function',
    analyzeModule('export function a() {}\n').map((d) => d.name),
    ['a']
  );
  expect(
    'class',
    analyzeModule('export class B {}\n').map((d) => d.name),
    ['B']
  );
  expect(
    'interface',
    analyzeModule('export interface C { x: 1 }\n').map((d) => d.name),
    ['C']
  );
  expect(
    'type',
    analyzeModule('export type D = 1;\n').map((d) => d.name),
    ['D']
  );
  expect(
    'enum',
    analyzeModule('export enum E { A }\n').map((d) => d.name),
    ['E']
  );
  expect(
    'const',
    analyzeModule('export const F = 1;\n').map((d) => d.name),
    ['F']
  );
  expect(
    'async-function',
    analyzeModule('export async function g() {}\n').map((d) => d.name),
    ['g']
  );
  expect(
    'non-export',
    analyzeModule('function h() {}\n').map((d) => d.name),
    []
  );
  expect(
    'commented-out',
    analyzeModule('// export function i() {}\n').map((d) => d.name),
    []
  );
  expect(
    'reexport-braces',
    analyzeModule("export { j } from './j';\n").map((d) => d.name),
    []
  );

  // 2. `@deprecated` 识别（声明级 / 文件头模块级）
  const declLevel =
    '/**\n * 未接线\n * @deprecated 观察期\n */\nexport function k() {}\n';
  expect(
    'deprecated-decl',
    analyzeModule(declLevel).map((d) => d.deprecated),
    [true]
  );
  const fileLevel =
    '/**\n * 模块说明\n * @deprecated 整模块未接线\n */\n\nexport function l() {}\n';
  expect(
    'deprecated-file',
    analyzeModule(fileLevel).map((d) => d.deprecated),
    [true]
  );
  expect(
    'not-deprecated',
    analyzeModule('/** 说明 */\nexport function m() {}\n').map(
      (d) => d.deprecated
    ),
    [false]
  );

  // 3. 引用计数判据
  const decls = analyzeModule(
    'export function used() {}\nexport function orphan() {}\n'
  );
  const counts = new Map<string, number>([
    ['used', 3],
    ['orphan', 0],
  ]);
  expect(
    'pick-unused',
    pickUnused(decls, (name) => counts.get(name) ?? 0).map((d) => d.name),
    ['orphan']
  );

  return failures;
}

/** `--check`：只拦新增（current > baseline ⇒ 违规）；基线缺失/非法 ⇒ fail-closed */
function runCheck(
  perFile: Record<string, FileReading>,
  totals: FileReading,
  moduleCount: number
): number {
  const selfTestFailures = runSelfTest();
  if (selfTestFailures.length > 0) {
    console.error('❌ [lint:error-consumers] 判据自证失败（检查器不可信）：');
    for (const failure of selfTestFailures) console.error(`   - ${failure}`);
    console.error(
      '   处置：修复 scripts/lint-error-module-consumers.ts 的判据，不得调高基线绕过。'
    );
    return 2;
  }

  if (moduleCount === 0 || totals.exports === 0) {
    console.error(
      `❌ [lint:error-consumers] 扫描结果为 0 个模块文件或 0 个导出符号（扫描根失效）` +
        `⇒ 按未通过处理（模块文件 ${moduleCount}，导出 ${totals.exports}）。`
    );
    return 2;
  }

  if (!existsSync(BASELINE_PATH)) {
    console.error(
      `❌ [lint:error-consumers] 基线缺失：${relative(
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
      `❌ [lint:error-consumers] 基线不可解析/结构非法 ⇒ fail-closed：${String(error)}`
    );
    return 2;
  }

  const violations: Array<{ file: string; current: number; allowed: number }> =
    [];
  for (const [file, reading] of Object.entries(perFile)) {
    const allowed = baselineFiles[file] ?? 0;
    if (reading.unmarked > allowed) {
      violations.push({ file, current: reading.unmarked, allowed });
    }
  }
  const baselineTotal = Object.values(baselineFiles).reduce(
    (sum, value) => sum + value,
    0
  );

  if (violations.length > 0) {
    console.error(
      `❌ [lint:error-consumers] 新增"零消费者且未标注"的导出 ${violations.length} 个文件` +
        `（基线合计 ${baselineTotal} → 当前 ${totals.unmarked}）：`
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
      '   处置：给该导出（或其所在模块头）加 `@deprecated` 并写明"未接线 + 替代实现"，' +
        '或把它接线到真实调用点；只有**下调**存量时才可跑 lint:error-consumers:baseline。'
    );
    return 1;
  }

  console.log(
    `✅ [lint:error-consumers] 无新增"零消费者且未标注"的导出（当前合计 ${totals.unmarked}，` +
      `基线合计 ${baselineTotal}；模块文件 ${moduleCount}，导出 ${totals.exports}）。`
  );
  if (totals.unmarked < baselineTotal) {
    console.log(
      '   提示：存量已下降，可跑 lint:error-consumers:baseline 下调基线（不自动改写）。'
    );
  }
  return 0;
}

function main(): void {
  const write = process.argv.includes('--write');
  const check = process.argv.includes('--check');
  const moduleFiles = collectModuleFiles();

  // 1) 先建全局引用计数（屏蔽注释/字符串；barrel 已在收集阶段排除）
  const globalCounts = new Map<string, number>();
  const consumerFiles = collectConsumerFiles();
  for (const file of consumerFiles) {
    let raw: string;
    try {
      raw = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    countIdents(maskJs(raw), globalCounts);
  }

  // 2) 逐模块文件判定
  const perFile: Record<string, FileReading> = {};
  const totals = zero();
  const orphans: Array<{ file: string; name: string; line: number }> = [];

  for (const file of moduleFiles) {
    const relPath = relative(PROJECT_ROOT, file).replace(/\\/g, '/');
    let raw: string;
    try {
      raw = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const decls = analyzeModule(raw);
    if (decls.length === 0) continue;

    // 定义文件内部引用不算"消费者"：把它自己那份计数扣掉（否则每个导出至少自引用 1 次）
    const ownCounts = countIdents(maskJs(raw));
    const refCount = (name: string): number =>
      (globalCounts.get(name) ?? 0) - (ownCounts.get(name) ?? 0);

    const unused = pickUnused(decls, refCount);
    if (unused.length === 0) {
      perFile[relPath] = {
        exports: decls.length,
        unused: 0,
        deprecated: 0,
        unmarked: 0,
      };
      totals.exports += decls.length;
      continue;
    }

    const deprecated = unused.filter((decl) => decl.deprecated).length;
    const reading: FileReading = {
      exports: decls.length,
      unused: unused.length,
      deprecated,
      unmarked: unused.length - deprecated,
    };
    perFile[relPath] = reading;
    totals.exports += reading.exports;
    totals.unused += reading.unused;
    totals.deprecated += reading.deprecated;
    totals.unmarked += reading.unmarked;
    for (const decl of unused) {
      if (decl.deprecated) continue;
      orphans.push({ file: relPath, name: decl.name, line: decl.line });
    }
  }

  console.log(
    '[lint:error-consumers] error/ 导出接线状态（零消费者 ⇒ 必须标 @deprecated）'
  );
  console.log(
    `扫描模块文件 ${moduleFiles.length} 个（排除 barrel 与测试）；` +
      `消费者扫描 ${consumerFiles.length} 个文件\n`
  );

  console.log(
    '文件                                        导出  零引用  已标注  未标注'
  );
  const rows = Object.entries(perFile)
    .filter(([, reading]) => reading.unused > 0)
    .sort((a, b) => b[1].unmarked - a[1].unmarked || a[0].localeCompare(b[0]));
  for (const [relPath, reading] of rows) {
    console.log(
      `${relPath.padEnd(44)} ${String(reading.exports).padStart(4)} ` +
        `${String(reading.unused).padStart(6)} ${String(reading.deprecated).padStart(6)} ` +
        `${String(reading.unmarked).padStart(6)}`
    );
  }
  console.log(
    `${'合计'.padEnd(42)} ${String(totals.exports).padStart(4)} ` +
      `${String(totals.unused).padStart(6)} ${String(totals.deprecated).padStart(6)} ` +
      `${String(totals.unmarked).padStart(6)}`
  );

  if (orphans.length > 0) {
    console.log('\n未标注的零消费者导出（按文件分组，每文件最多 8 条）：');
    const byFile = new Map<string, Array<{ name: string; line: number }>>();
    for (const item of orphans) {
      const list = byFile.get(item.file) ?? [];
      list.push({ name: item.name, line: item.line });
      byFile.set(item.file, list);
    }
    for (const [file, items] of byFile) {
      console.log(`  ${file}（${items.length}）`);
      for (const item of items.slice(0, 8)) {
        console.log(`    :${item.line}  ${item.name}`);
      }
      if (items.length > 8) console.log(`    ……另有 ${items.length - 8} 个`);
    }
  }

  if (check) {
    process.exit(runCheck(perFile, totals, moduleFiles.length));
  }

  if (write) {
    mkdirSync(dirname(BASELINE_PATH), { recursive: true });
    const baseline = {
      version: 1,
      scanner: 'scripts/lint-error-module-consumers.ts',
      plan: 'dev_docs/20261212/错误处理统一治理-方案-20261212.md',
      scope: [
        'packages/infra/src/error/**/*.ts（排除 index.ts barrel / *.test / *.d.ts）',
        '消费者面：app/src、packages/*/src、client/src、app/tests、tests',
      ],
      totals,
      note:
        'files 只登记「零消费者且未标 @deprecated」>0 的文件（值为个数）；未出现的文件即 0。' +
        '棘轮判据只看 unmarked；deprecated 属观察期登记，不受基线约束。',
      files: Object.fromEntries(
        Object.entries(perFile)
          .filter(([, reading]) => reading.unmarked > 0)
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([relPath, reading]) => [relPath, reading.unmarked])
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
      '\n提示：生成/下调基线用 --write（lint:error-consumers:baseline）；' +
        '门禁以本基线做「只减不增」棘轮。'
    );
  }

  process.exit(0);
}

main();
