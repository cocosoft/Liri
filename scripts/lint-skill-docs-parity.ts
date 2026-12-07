#!/usr/bin/env bun
/**
 * lint-skill-docs-parity.ts — 内置技能清单「代码 ↔ 文档」一致性门禁（2026-12-08）
 *
 * 背景：`BundledSkillLoader` 新增 `doc-workflow` 后，两份文档仍写「10 个」，
 * 违反 `project_rules §1.15-8`；而 CI 没有任何判据能发现这类漂移。
 *
 * 判据（fail-closed）：
 *   1. 从 `BundledSkillLoader.ts` 的 `const bundledSkills` 数组中解析 `name:`；
 *   2. 两份文档必须包含 `<!-- SKILL_LIST: a,b,c -->` 标记；
 *   3. 标记中的顺序与集合必须与代码一致；缺失/多余/顺序不同 ⇒ exit 1。
 *
 * 用法：`bun run scripts/lint-skill-docs-parity.ts`
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = process.env.PYAPP_PROJECT_DIR
  ? resolve(process.env.PYAPP_PROJECT_DIR)
  : resolve(import.meta.dir, '..');

const LOADER = join(
  ROOT,
  'packages',
  'skills',
  'src',
  'skills',
  'loaders',
  'sources',
  'BundledSkillLoader.ts'
);
const DOCS = [
  join(ROOT, 'app', 'docs', 'SKILLS.md'),
  join(ROOT, 'app', 'docs', '插件系统', 'skills.md'),
];

function fail(msg: string): never {
  console.error(`❌ [skills-parity] ${msg}`);
  process.exit(1);
}

if (!existsSync(LOADER)) fail(`缺少 ${LOADER}`);
for (const doc of DOCS) {
  if (!existsSync(doc)) fail(`缺少文档 ${doc}`);
}

const source = readFileSync(LOADER, 'utf-8');
const arrayStart = source.indexOf('const bundledSkills');
const arrayEnd = source.indexOf('\n];', arrayStart);
if (arrayStart < 0 || arrayEnd < 0) {
  fail('未找到 `const bundledSkills` 数组边界');
}
const arraySource = source.slice(arrayStart, arrayEnd);

const codeNames = [
  ...arraySource.matchAll(/^\s{4}name:\s*'([a-z0-9-]+)',\s*$/gm),
].map((m) => m[1]!);

if (codeNames.length === 0) {
  fail('未从 `bundledSkills` 解析到任何 `name:`');
}
const duplicates = codeNames.filter((n, i) => codeNames.indexOf(n) !== i);
if (duplicates.length > 0) {
  fail(`内置技能名重复：${[...new Set(duplicates)].join(', ')}`);
}

const MARKER = /<!--\s*SKILL_LIST:\s*([^>]*?)\s*-->/;
for (const doc of DOCS) {
  const text = readFileSync(doc, 'utf-8');
  const match = MARKER.exec(text);
  if (!match) {
    fail(`${doc} 缺少 \`<!-- SKILL_LIST: ${codeNames.join(',')} -->\` 标记`);
  }
  const docNames = match[1]!
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const missing = codeNames.filter((n) => !docNames.includes(n));
  const extra = docNames.filter((n) => !codeNames.includes(n));
  const orderMismatch =
    missing.length === 0 &&
    extra.length === 0 &&
    codeNames.join(',') !== docNames.join(',');

  if (missing.length || extra.length || orderMismatch) {
    console.error(`\n文档：${doc}`);
    if (missing.length) console.error(`  缺少：${missing.join(', ')}`);
    if (extra.length) console.error(`  多余：${extra.join(', ')}`);
    if (orderMismatch) {
      console.error(`  代码顺序：${codeNames.join(',')}`);
      console.error(`  文档顺序：${docNames.join(',')}`);
    }
    fail('内置技能清单不一致（请同步文档 SKILL_LIST 标记）');
  }
}

console.log(
  `✅ [skills-parity] 内置技能清单一致：${codeNames.length} 个（代码 ↔ 2 份文档）`
);
