#!/usr/bin/env bun
/**
 * Feature flag 登记/消费方门禁（FF-3，#2957）
 *
 * 规则来源：`.trae/specs/core-skeleton-independent-findings-hardening-20270101.md` §4、
 * `.trae/specs/core-skeleton-escape-audit-20270101.md`（feature flag 死配置扫描）。
 *
 * 判据（fail-closed）：
 *   1. 扫描 `packages/kernel/src/core/featureFlags.ts` 中 `FEATURE_FLAGS` 默认表的
 *      `FLAG: true|false` 条目；
 *   2. 存量 181 个 flag 收编基线 `.trae/architecture/feature-flag-consumer-baseline.json`
 *      （只减不增）；
 *   3. 非基线新增 flag 必须在生产源码（app/src + packages/*\/src + client/src，
 *      排除定义文件与测试）中有消费方引用（精确标识符/字符串 token）；否则 exit 1；
 *   4. 基线缺失/非法、扫描根缺失 ⇒ exit 1；
 *   5. `--update` 必须带 `--reason`，防止随手刷新基线。
 *
 * 用法：cd app && bun run lint:feature-flags
 * 更新基线：bun run ../scripts/lint-feature-flags.ts --update --reason "<理由>"
 * 负向自证：PYAPP_PROJECT_DIR / FEATURE_FLAG_BASELINE 可覆盖。
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { resolveSourceRootPaths } from './lib/sourceRoots';

const repoRoot = process.env.FEATURE_FLAG_REPO_ROOT
  ? resolve(process.env.FEATURE_FLAG_REPO_ROOT)
  : process.env.PYAPP_PROJECT_DIR
    ? resolve(process.env.PYAPP_PROJECT_DIR)
    : resolve(import.meta.dir, '..');
const flagsFile = resolve(repoRoot, 'packages/kernel/src/core/featureFlags.ts');
const baselinePath = process.env.FEATURE_FLAG_BASELINE
  ? resolve(process.env.FEATURE_FLAG_BASELINE)
  : resolve(repoRoot, '.trae/architecture/feature-flag-consumer-baseline.json');
const SKIP_DIRS = new Set(['node_modules', 'dist', '__tests__', 'tests']);
const EXTS = new Set(['.ts', '.tsx', '.js', '.jsx']);

interface BaselineFile {
  version?: number;
  reason?: string;
  flags?: unknown;
}

function fail(msg: string, code = 1): never {
  console.error(`❌ [lint:feature-flags] ${msg}`);
  process.exit(code);
}

function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

function collectDefaultFlags(): Map<string, 'true' | 'false'> {
  if (!existsSync(flagsFile)) {
    fail(`flag 定义文件缺失：packages/kernel/src/core/featureFlags.ts`);
  }
  const text = readFileSync(flagsFile, 'utf8');
  const flags = new Map<string, 'true' | 'false'>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s{2}([A-Z][A-Z0-9_]+):\s*(true|false)\b/.exec(line);
    if (m && !flags.has(m[1]!)) flags.set(m[1]!, m[2] as 'true' | 'false');
  }
  if (flags.size === 0) fail('未解析到任何 FEATURE_FLAGS 默认条目（解析失败）');
  return flags;
}

function collectConsumers(): Set<string> {
  const roots = resolveSourceRootPaths(repoRoot).filter((p) => existsSync(p));
  const clientSrc = resolve(repoRoot, 'client', 'src');
  if (existsSync(clientSrc)) roots.push(clientSrc);
  if (roots.length === 0) {
    fail('扫描根缺失（app/src / packages/*/src / client/src 均不存在）');
  }
  const flagsAbs = resolve(flagsFile);
  const consumers = new Set<string>();
  const stack = [...roots];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(abs);
        continue;
      }
      const dot = entry.name.lastIndexOf('.');
      if (dot < 0 || !EXTS.has(entry.name.slice(dot))) continue;
      if (entry.name.endsWith('.d.ts')) continue;
      if (/\.test\.[tj]sx?$/.test(entry.name)) continue;
      if (resolve(abs) === flagsAbs) continue;
      const rel = relative(repoRoot, abs).split(sep).join('/');
      if (rel.startsWith('..')) continue;
      const text = stripComments(readFileSync(abs, 'utf8'));
      for (const m of text.matchAll(/\b[A-Z][A-Z0-9_]{2,}\b/g)) {
        consumers.add(m[0]);
      }
    }
  }
  // TOOL_FLAG_MAP 的目标由 ToolFeatureFlags 遍历 TOOL_FLAG_KEYS 后经 getToolFlag 动态消费；
  // 定义文件整体被排除在文本扫描外，需单独把映射目标计入消费方（否则工具开关全部误报 dead）。
  const flagsText = readFileSync(flagsFile, 'utf8');
  const toolMap = /const TOOL_FLAG_MAP[\s\S]*?=\s*\{([\s\S]*?)\n\};/.exec(
    flagsText
  );
  if (toolMap) {
    for (const m of toolMap[1]!.matchAll(/:\s*'([A-Z][A-Z0-9_]+)'/g)) {
      consumers.add(m[1]!);
    }
  }
  return consumers;
}

function loadBaseline(): { flags: Set<string>; reason: string } {
  if (!existsSync(baselinePath)) {
    fail(`基线不存在：${baselinePath}（首次请用 --update --reason 收编存量）`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(baselinePath, 'utf8'));
  } catch (err) {
    fail(`基线 JSON 解析失败：${String(err)}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('基线必须是 JSON 对象');
  }
  const base = raw as BaselineFile;
  if (base.version !== 1 || !Array.isArray(base.flags)) {
    fail('基线缺少受支持的 version=1 / flags 数组');
  }
  if (typeof base.reason !== 'string' || base.reason.trim() === '') {
    fail('基线缺少 reason 字段（--update 必须带 --reason）');
  }
  const flags = new Set<string>();
  for (const item of base.flags) {
    if (typeof item !== 'string' || !/^[A-Z][A-Z0-9_]+$/.test(item)) {
      fail(`基线 flags 含非法项：${String(item)}`);
    }
    flags.add(item);
  }
  return { flags, reason: base.reason };
}

const defaults = collectDefaultFlags();
const consumers = collectConsumers();

if (process.argv.includes('--update')) {
  const reasonArg = process.argv.find((a) => a.startsWith('--reason='));
  const reasonIdx = process.argv.indexOf('--reason');
  const reason = (
    reasonArg?.slice('--reason='.length) ??
    (reasonIdx >= 0 ? (process.argv[reasonIdx + 1] ?? '') : '')
  ).trim();
  if (!reason) {
    fail('--update 必须带 --reason "<收编理由>"', 2);
  }
  const flags = [...defaults.keys()].sort();
  const deadFlags = flags.filter((f) => !consumers.has(f));
  const baseline: BaselineFile & { deadFlags: string[]; generatedAt: string } =
    {
      version: 1,
      reason,
      generatedAt: new Date().toISOString(),
      flags,
      deadFlags,
    };
  mkdirSync(dirname(baselinePath), { recursive: true });
  writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);
  console.log(
    `✅ 基线已生成：${baselinePath}（flags ${flags.length}，无精确消费方 ${deadFlags.length}）`
  );
  console.log(`   理由：${reason}`);
  process.exit(0);
}

const base = loadBaseline();
let newCompliant = 0;
let grandfathered = 0;
let deadExisting = 0;
const violations: string[] = [];

for (const [flag, def] of defaults) {
  const consumed = consumers.has(flag);
  if (base.flags.has(flag)) {
    grandfathered += 1;
    if (!consumed) deadExisting += 1;
    continue;
  }
  if (consumed) {
    newCompliant += 1;
    continue;
  }
  violations.push(
    `新增 feature flag「${flag}」（默认 ${def}）在源码中无消费方/引用`
  );
}

if (violations.length > 0) {
  console.error(
    `❌ [lint:feature-flags] 发现 ${violations.length} 个未登记且无消费方的 flag：`
  );
  for (const v of violations) console.error(`   - ${v}`);
  console.error(
    "   处置：在源码中接入消费方（feature('FLAG')/映射/默认配置），或确认需保留则 --update --reason 登记。"
  );
  console.error('   禁止新增无 owner/无消费方的死开关；存量基线只减不增。');
  process.exit(1);
}

console.log(
  `✅ [lint:feature-flags] 通过：默认 flags ${defaults.size}，存量基线 ${grandfathered}，新增合规 ${newCompliant}，无消费方存量 ${deadExisting}（仅基线豁免，待清理）`
);
