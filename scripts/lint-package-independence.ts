#!/usr/bin/env bun
/**
 * lint-package-independence.ts — `packages/` 独立性门禁（P0，2026-11-30）
 *
 * 为什么需要它：`app/tsconfig.json` 的 `@modules/*` 别名同时指向 **app/src** 与 `packages/*`，
 * `packages` 里的 `import { … } from '@modules/ai'` 因此会**静默**依赖 `app/src`；
 * 静态正则门禁（R00-001）看不到这层语义 ⇒ "包可独立"只在文档里成立。
 *
 * 判据（fail-closed）：
 *   1. specifier 为 `@modules/<ns>`，且 `<ns>` 在 app tsconfig 中**落到 app/src**
 *      （值不含 `packages/`）⇒ 违规；
 *   2. 相对 specifier 解析后落在 `<repo>/app/` 下 ⇒ 违规；
 *   3. `import()` / `require()` 的**字面量**同样计入（动态导入不是豁免）；
 *   4. **类型导入同样计入**（`import type` / `export type` / `import { type X }`）——
 *      它们虽在运行期被擦除，但 L1「不含 app/src 也能 tsc」照样要求模块可解析。
 *      2026-12-01 前用 `Bun.Transpiler.scanImports`，会整条丢弃类型导入 ⇒ 漏判（已修正）。
 *
 * 基线（棘轮）：`.trae/architecture/package-independence-baseline.json` 按**文件 → 次数**锁定
 * 存量，只减不增；新增文件/新增次数 ⇒ exit 1。收编存量：
 *   `bun run scripts/lint-package-independence.ts --update --reason "<理由>"`
 *
 * 可测试性：`PYAPP_PROJECT_DIR` 可指向临时工程树（与 `lint-gate-parity` 同口径）。
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';

const REPO_ROOT = process.env.PYAPP_PROJECT_DIR
  ? resolve(process.env.PYAPP_PROJECT_DIR)
  : resolve(import.meta.dir, '..');
const PACKAGES_DIR = join(REPO_ROOT, 'packages');
const APP_DIR = join(REPO_ROOT, 'app');
const APP_TSCONFIG = join(APP_DIR, 'tsconfig.json');
const BASELINE = join(
  REPO_ROOT,
  '.trae',
  'architecture',
  'package-independence-baseline.json'
);

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'coverage']);
const SCAN_EXTS = new Set(['.ts', '.tsx']);

function fail(msg: string): never {
  console.error(`❌ [package-independence] ${msg}`);
  process.exit(1);
}

/** 去注释但**保留换行**（行号仍可对上原文） */
function stripComments(src: string): string {
  let out = '';
  let i = 0;
  let inLine = false;
  let inBlock = false;
  let quote: string | null = null;
  while (i < src.length) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (inLine) {
      if (ch === '\n') {
        inLine = false;
        out += ch;
      } else out += ' ';
      i += 1;
      continue;
    }
    if (inBlock) {
      if (ch === '*' && next === '/') {
        inBlock = false;
        out += '  ';
        i += 2;
        continue;
      }
      out += ch === '\n' ? ch : ' ';
      i += 1;
      continue;
    }
    if (quote) {
      out += ch;
      if (ch === '\\') {
        out += src[i + 1] ?? '';
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      inLine = true;
      out += '  ';
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlock = true;
      out += '  ';
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** tsconfig 允许注释 / 尾逗号 ⇒ 解析前做最小清理（只删注释与尾逗号） */
function parseTsconfig(raw: string): {
  compilerOptions?: { paths?: Record<string, string[]> };
} {
  const noComments = stripComments(raw);
  const noTrailing = noComments.replace(/,\s*([}\]])/g, '$1');
  return JSON.parse(noTrailing) as {
    compilerOptions?: { paths?: Record<string, string[]> };
  };
}

/**
 * app 命名空间：在 app tsconfig 的 `@modules/*` 映射里**不指向 packages/** 的那些。
 * 例：`@modules/ai → ai`（相对 app/src）⇒ app；`@modules/query → ../../packages/query/...` ⇒ 包自身。
 */
function loadAppNamespaces(): Set<string> {
  if (!existsSync(APP_TSCONFIG)) fail(`缺少 ${APP_TSCONFIG}`);
  const tsconfig = parseTsconfig(readFileSync(APP_TSCONFIG, 'utf-8'));
  const paths = tsconfig.compilerOptions?.paths ?? {};
  const appNs = new Set<string>();
  for (const [key, values] of Object.entries(paths)) {
    if (!key.startsWith('@modules/')) continue;
    const ns = key.slice('@modules/'.length).split('/')[0]!;
    if (!ns || ns === '*') continue;
    const first = Array.isArray(values) ? String(values[0] ?? '') : '';
    if (first === '') continue;
    if (first.includes('packages/')) continue;
    appNs.add(ns);
  }
  if (appNs.size === 0) fail('未从 app/tsconfig.json 解析出任何 app 命名空间');
  return appNs;
}

function walk(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(join(dir, entry.name), out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!SCAN_EXTS.has(entry.name.slice(entry.name.lastIndexOf('.')))) continue;
    if (entry.name.endsWith('.d.ts')) continue;
    out.push(join(dir, entry.name));
  }
}

interface Hit {
  file: string; // repo 相对路径（POSIX）
  line: number;
  spec: string;
  reason: '@modules(app)' | 'relative(app)';
}

/**
 * 提取一个文件里的所有 import specifier（含 import / export-from / `import()` / `require()`）。
 *
 * ⚠️ 为什么用 TypeScript AST，而不是 `Bun.Transpiler.scanImports`（2026-12-01 判据修正）：
 * 后者把**类型导入整条丢弃**（`import type` / `export type` 编译期被擦除）⇒ 类型级反向依赖
 * 完全不计入基线。实测 `packages/workspaces` 的 3 处 `@modules/commands` 正是类型导入，
 * 旧实现从未报出（靠人工 grep 才发现）—— 与 AR-3「检查器漏判不得当通过」同级。
 * AST 对字符串 / 注释里的示例代码同样不误判，故不会把 docs 包里的代码片段算成依赖。
 */
function collectSpecs(
  src: string,
  file: string
): Array<{ spec: string; line: number }> {
  const sf: ts.SourceFile = ts.createSourceFile(
    file,
    src,
    ts.ScriptTarget.Latest,
    /* setParentNodes */ true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const out: Array<{ spec: string; line: number }> = [];
  const lineOf = (node: ts.Node): number =>
    sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const spec = node.moduleSpecifier;
      if (spec && ts.isStringLiteral(spec)) {
        out.push({ spec: spec.text, line: lineOf(node) });
      }
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      const expr = node.moduleReference.expression;
      if (ts.isStringLiteral(expr)) {
        out.push({ spec: expr.text, line: lineOf(node) });
      }
    } else if (ts.isCallExpression(node)) {
      const isDynamicImport =
        node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire =
        ts.isIdentifier(node.expression) && node.expression.text === 'require';
      const arg = node.arguments[0];
      if (
        (isDynamicImport || isRequire) &&
        arg &&
        ts.isStringLiteralLike(arg)
      ) {
        out.push({ spec: arg.text, line: lineOf(node) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function collectHits(appNs: Set<string>): { hits: Hit[]; scanned: number } {
  if (!existsSync(PACKAGES_DIR)) fail(`缺少 packages 目录 ${PACKAGES_DIR}`);
  const files: string[] = [];
  walk(PACKAGES_DIR, files);
  const hits: Hit[] = [];
  for (const abs of files) {
    const src = readFileSync(abs, 'utf-8');
    const file = relative(REPO_ROOT, abs).split(sep).join('/');
    for (const { spec, line } of collectSpecs(src, file)) {
      if (spec.startsWith('@modules/')) {
        const ns = spec.slice('@modules/'.length).split('/')[0]!;
        if (appNs.has(ns)) {
          hits.push({ file, line, spec, reason: '@modules(app)' });
        }
        continue;
      }
      if (spec.startsWith('.')) {
        const target = resolve(dirname(abs), spec);
        if (target === APP_DIR || target.startsWith(APP_DIR + sep)) {
          hits.push({ file, line, spec, reason: 'relative(app)' });
        }
      }
    }
  }
  return { hits, scanned: files.length };
}

type Baseline = {
  version: 1;
  note: string;
  files: Record<string, number>;
  total: number;
  reason: string;
  generatedAt: string;
};

function countByFile(hits: Hit[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const h of hits) map.set(h.file, (map.get(h.file) ?? 0) + 1);
  return map;
}

function readBaseline(): Baseline | null {
  if (!existsSync(BASELINE)) return null;
  try {
    const parsed = JSON.parse(readFileSync(BASELINE, 'utf-8')) as Baseline;
    if (
      parsed.version !== 1 ||
      typeof parsed.files !== 'object' ||
      !parsed.files
    )
      fail('基线格式非法（需要 version=1 与 files 对象）');
    return parsed;
  } catch (err) {
    fail(`基线 JSON 解析失败: ${String(err)}`);
  }
}

const appNs = loadAppNamespaces();
const { hits, scanned } = collectHits(appNs);
// AR-3（2026-12-10）：扫描面为 0 ⇒ 门禁失效，不得当通过（同批修复的扫描型门禁之一）
if (scanned === 0) {
  fail(`packages 扫描面为空（0 个源文件）—— 门禁未真正执行，按失败处理`);
}
const current = countByFile(hits);

const wantUpdate = process.argv.includes('--update');
if (wantUpdate) {
  const reasonArg = process.argv.find((a) => a.startsWith('--reason='));
  const reasonIdx = process.argv.indexOf('--reason');
  const reason = (
    reasonArg?.slice('--reason='.length) ??
    (reasonIdx >= 0 ? (process.argv[reasonIdx + 1] ?? '') : '')
  ).trim();
  if (!reason) {
    console.error(
      '❌ `--update` 必须带 `--reason "<收编理由>"`（写明为什么这些反向依赖是存量/合法）。'
    );
    process.exit(2);
  }
  const files: Record<string, number> = {};
  for (const [f, n] of [...current.entries()].sort((a, b) =>
    a[0].localeCompare(b[0])
  ))
    files[f] = n;
  const baseline: Baseline = {
    version: 1,
    note: 'packages 独立性门禁基线：file → 指向 app/src 的 import 次数；只减不增。',
    files,
    total: hits.length,
    reason,
    generatedAt: new Date().toISOString(),
  };
  writeFileSync(BASELINE, `${JSON.stringify(baseline, null, 2)}\n`, 'utf-8');
  console.log(
    `✅ 基线已重生成: ${relative(REPO_ROOT, BASELINE)}（文件 ${Object.keys(files).length} · 命中 ${hits.length}）`
  );
  console.log(`   理由: ${reason}`);
  process.exit(0);
}

console.log('=== packages 独立性门禁（禁止依赖 app/src）===');
console.log(
  `app 命名空间 ${appNs.size} 个 · 扫描 packages · 命中 ${hits.length} 处 / ${current.size} 个文件`
);
console.log('----------------------------------------');

const baseline = readBaseline();
if (!baseline) {
  console.error(
    `❌ 基线不存在: ${relative(REPO_ROOT, BASELINE)}（首次生成：--update --reason "<理由>"）`
  );
  process.exit(1);
}

const regressions: Array<{ file: string; now: number; base: number }> = [];
const shrinkable: Array<{ file: string; now: number; base: number }> = [];
for (const [file, now] of current) {
  const base = baseline.files[file] ?? 0;
  if (now > base) regressions.push({ file, now, base });
}
for (const [file, base] of Object.entries(baseline.files)) {
  const now = current.get(file) ?? 0;
  if (now < base) shrinkable.push({ file, now, base });
}

if (regressions.length > 0) {
  console.error(
    `❌ 新增反向依赖（${regressions.length} 个文件；基线只减不增）:`
  );
  const regressedFiles = new Set(regressions.map((r) => r.file));
  for (const h of hits.filter((x) => regressedFiles.has(x.file)).slice(0, 12)) {
    console.error(`  - ${h.file}:${h.line}  ${h.spec}  (${h.reason})`);
  }
  console.error(
    '处置：改为依赖 `@openliri/*` 包或 kernel 端口（见 dev_docs/20261130/packages独立化改造方案.md）；'
  );
  console.error(
    '      存量收编：bun run scripts/lint-package-independence.ts --update --reason "<理由>"'
  );
  process.exit(1);
}

if (shrinkable.length > 0) {
  console.log(
    `ℹ️ 基线中 ${shrinkable.length} 个文件已减少（可 --update 下调锁定）`
  );
}
console.log('✅ 无未报备新增（棘轮维持）');
