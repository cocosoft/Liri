#!/usr/bin/env bun
/**
 * 废弃标记门禁（CD08/CD09，2027-01-01，#2963）
 *
 * 规则来源：`.trae/rules/code-deletion.md` CD08/CD09、`.trae/specs/deprecated-code-cleanup-20270101.md`
 *
 * 判据（fail-closed）：
 *   1. 生产源码（app/src + packages/*\/src + client/src，排除测试）中的
 *      `@deprecated`、显式中文废弃标记（已废弃/已弃用/已过时）与文件头 DEPRECATED
 *      必须能追踪；
 *   2. 新增/变更后的标记必须具备 owner、replace、removeBy|removeWhen、tracking；
 *      存量通过基线 grandfather（只拦增量，基线只减不增）；
 *   3. removeBy=YYYY-MM-DD 已过期且未续期 ⇒ exit 1；
 *   4. 基线缺失/非法、扫描根缺失 ⇒ exit 1，不得静默通过。
 *
 * 用法：
 *   cd app && bun run lint:deprecated
 *   更新存量基线：bun run ../scripts/lint-deprecated.ts --update --reason "<理由>"（reason 必填）
 * 负向自证：PYAPP_PROJECT_DIR / DEPRECATED_REPO_ROOT / DEPRECATED_BASELINE 可覆盖。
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

const repoRoot = process.env.DEPRECATED_REPO_ROOT
  ? resolve(process.env.DEPRECATED_REPO_ROOT)
  : process.env.PYAPP_PROJECT_DIR
    ? resolve(process.env.PYAPP_PROJECT_DIR)
    : resolve(import.meta.dir, '..');
const baselinePath = process.env.DEPRECATED_BASELINE
  ? resolve(process.env.DEPRECATED_BASELINE)
  : resolve(repoRoot, '.trae/architecture/deprecated-marker-baseline.json');
const registryPath = process.env.DEPRECATED_REGISTRY
  ? resolve(process.env.DEPRECATED_REGISTRY)
  : resolve(repoRoot, '.trae/architecture/deprecated-marker-registry.json');

const SKIP_DIRS = new Set(['node_modules', 'dist', '__tests__', 'tests']);
const EXTS = new Set(['.ts', '.tsx', '.js', '.jsx']);
type MarkerKind = 'jsdoc' | 'zh' | 'header';

interface Marker {
  file: string;
  line: number;
  kind: MarkerKind;
  text: string;
  context: string;
  key: string;
}

interface BaselineFile {
  version?: number;
  markers?: Record<string, number>;
  reason?: string;
  generatedAt?: string;
}

interface DeprecatedRegistryEntry {
  owner: string;
  reason: string;
  reviewBy: string;
}

const ZH_DEPRECATED_RE = /已废弃|已弃用|已过时/;
const HEADER_DEPRECATED_RE = /\bDEPRECATED\b/;
const FIELD_RES: Array<[string, RegExp]> = [
  ['owner', /(?:^|[;,*\s])owner\s*=\s*\S+/i],
  ['replace', /(?:^|[;,*\s])replace\s*=\s*\S+/i],
  ['removeBy|removeWhen', /(?:^|[;,*\s])(?:removeBy|removeWhen)\s*=\s*\S+/i],
  ['tracking', /(?:^|[;,*\s])tracking\s*=\s*\S+/i],
];

function fail(msg: string, code = 1): never {
  console.error(`❌ [lint:deprecated] ${msg}`);
  process.exit(code);
}

function collectFiles(): string[] {
  const roots = resolveSourceRootPaths(repoRoot).filter((p) => existsSync(p));
  const clientSrc = resolve(repoRoot, 'client', 'src');
  if (existsSync(clientSrc)) roots.push(clientSrc);
  if (roots.length === 0) {
    fail('扫描根缺失（app/src / packages/*/src / client/src 均不存在）');
  }

  const files: string[] = [];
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
      files.push(abs);
    }
  }
  return files;
}

function markerContext(lines: string[], index: number): string {
  const out = [lines[index] ?? ''];
  for (let j = index + 1; j < lines.length && j <= index + 8; j += 1) {
    const trimmed = (lines[j] ?? '').trim();
    if (
      trimmed === '' ||
      trimmed.startsWith('*') ||
      trimmed.startsWith('//') ||
      trimmed.startsWith('/*') ||
      trimmed.startsWith('*/')
    ) {
      out.push(lines[j] ?? '');
      continue;
    }
    break;
  }
  return out.join('\n');
}

function normalizeLine(line: string): string {
  return line.trim().replace(/\s+/g, ' ');
}

function collectMarkers(files: string[]): Marker[] {
  const markers: Marker[] = [];
  for (const abs of files) {
    const rel = relative(repoRoot, abs).split(sep).join('/');
    if (rel.startsWith('..')) continue;
    const lines = readFileSync(abs, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? '';
      const commentLike = /^\s*(?:\/\*|\*|\/\/)/.test(line);
      let kind: MarkerKind | null = null;
      if (line.includes('@deprecated')) kind = 'jsdoc';
      else if (commentLike && ZH_DEPRECATED_RE.test(line)) kind = 'zh';
      else if (commentLike && HEADER_DEPRECATED_RE.test(line)) kind = 'header';
      if (!kind) continue;
      const text = normalizeLine(line);
      const context = markerContext(lines, i);
      markers.push({
        file: rel,
        line: i + 1,
        kind,
        text,
        context,
        key: `${rel}|${kind}|${text}`,
      });
    }
  }
  return markers;
}

function missingFields(context: string): string[] {
  return FIELD_RES.filter(([, re]) => !re.test(context)).map(([name]) => name);
}

function readRemoveBy(context: string): string | null {
  const match = /(?:^|[;,*\s])removeBy\s*=\s*([^\s;*]+)/i.exec(context);
  return match?.[1] ?? null;
}

function parseBaseline(): { markers: Record<string, number>; reason: string } {
  if (!existsSync(baselinePath)) {
    fail(
      `基线不存在：${baselinePath}（CD08 存量须先以 --update --reason 收编；不得静默通过）`
    );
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
  if (
    base.version !== 1 ||
    !base.markers ||
    typeof base.markers !== 'object' ||
    Array.isArray(base.markers)
  ) {
    fail('基线缺少受支持的 version=1 / markers 字段');
  }
  if (typeof base.reason !== 'string' || base.reason.trim() === '') {
    fail('基线缺少 reason 字段（--update 必须带 --reason）');
  }
  const markers: Record<string, number> = {};
  for (const [key, value] of Object.entries(base.markers)) {
    const n = Number(value);
    if (!Number.isInteger(n) || n < 0) {
      fail(`基线 markers[${key}] 非法计数：${String(value)}`);
    }
    if (n > 0) markers[key] = n;
  }
  return { markers, reason: base.reason };
}

/**
 * 存量豁免标记的 owner / 复核到期登记（#2963 收口）。
 * 基线只证明「历史上被 grandfather」，登记说明谁负责、何时复核/删除。
 */
function loadRegistry(): Map<string, DeprecatedRegistryEntry> {
  if (!existsSync(registryPath)) {
    fail(
      `存量废弃标记登记文件不存在：${registryPath}（须为每个基线标记登记 owner/reason/reviewBy）`
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(registryPath, 'utf8'));
  } catch (err) {
    fail(`存量废弃标记登记 JSON 解析失败：${String(err)}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('存量废弃标记登记必须是 JSON 对象');
  }
  const file = raw as {
    version?: number;
    entries?: unknown;
  };
  if (
    file.version !== 1 ||
    !file.entries ||
    typeof file.entries !== 'object' ||
    Array.isArray(file.entries)
  ) {
    fail('存量废弃标记登记缺少受支持的 version=1 / entries 对象');
  }
  const entries = new Map<string, DeprecatedRegistryEntry>();
  for (const [key, value] of Object.entries(
    file.entries as Record<string, unknown>
  )) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      fail(`登记项「${key}」必须是对象`);
    }
    const record = value as Record<string, unknown>;
    const owner = typeof record.owner === 'string' ? record.owner.trim() : '';
    const reason =
      typeof record.reason === 'string' ? record.reason.trim() : '';
    const reviewBy =
      typeof record.reviewBy === 'string' ? record.reviewBy.trim() : '';
    if (!owner || !reason || !reviewBy) {
      fail(`登记项「${key}」缺少 owner/reason/reviewBy（三者均须非空）`);
    }
    if (Number.isNaN(Date.parse(reviewBy))) {
      fail(`登记项「${key}」reviewBy 非法日期：${reviewBy}`);
    }
    entries.set(key, { owner, reason, reviewBy });
  }
  return entries;
}

const files = collectFiles();
if (files.length === 0) fail('未扫描到任何源文件');
const markers = collectMarkers(files);

if (process.argv.includes('--update')) {
  const reasonArg = process.argv.find((a) => a.startsWith('--reason='));
  const reasonIdx = process.argv.indexOf('--reason');
  const reason = (
    reasonArg?.slice('--reason='.length) ??
    (reasonIdx >= 0 ? (process.argv[reasonIdx + 1] ?? '') : '')
  ).trim();
  if (!reason) {
    fail('--update 必须带 --reason "<收编理由>"（防止随手刷新基线）', 2);
  }
  const counts: Record<string, number> = {};
  for (const marker of markers) {
    counts[marker.key] = (counts[marker.key] ?? 0) + 1;
  }
  const sorted: Record<string, number> = {};
  for (const key of Object.keys(counts).sort()) sorted[key] = counts[key]!;
  const baseline: BaselineFile = {
    version: 1,
    reason,
    generatedAt: new Date().toISOString(),
    markers: sorted,
  };
  mkdirSync(dirname(baselinePath), { recursive: true });
  writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);
  console.log(
    `✅ 废弃标记存量基线已生成：${baselinePath}（标记 ${markers.length} 处）`
  );
  console.log(`   理由：${reason}`);
  process.exit(0);
}

const base = parseBaseline();
const registry = loadRegistry();
const remaining = new Map(Object.entries(base.markers));
const today = new Date().toISOString().slice(0, 10);
let grandfathered = 0;
let newCount = 0;
const violations: string[] = [];

for (const marker of markers) {
  const left = remaining.get(marker.key) ?? 0;
  if (left > 0) {
    remaining.set(marker.key, left - 1);
    grandfathered += 1;
    const entry = registry.get(marker.key);
    if (!entry) {
      violations.push(
        `${marker.file}:${marker.line} 存量废弃标记缺少 owner/到期登记（deprecated-marker-registry.json）`
      );
    } else if (entry.reviewBy < today) {
      violations.push(
        `${marker.file}:${marker.line} 存量废弃标记登记已到期（reviewBy=${entry.reviewBy}，owner=${entry.owner}）：须删除/整改或评审续期（更新登记并留理由）`
      );
    }
    continue;
  }

  newCount += 1;
  const missing = missingFields(marker.context);
  if (missing.length > 0) {
    violations.push(
      `${marker.file}:${marker.line} 新废弃标记缺少 CD08 字段 [${missing.join(', ')}]：${marker.text}`
    );
    continue;
  }
  const removeBy = readRemoveBy(marker.context);
  if (removeBy && /^\d{4}-\d{2}-\d{2}$/.test(removeBy) && removeBy < today) {
    violations.push(
      `${marker.file}:${marker.line} 废弃标记已过期 removeBy=${removeBy}（CD09：须删除或评审续期）：${marker.text}`
    );
  }
}

const shrinkable = [...remaining.values()].filter((n) => n > 0).length;

if (violations.length > 0) {
  console.error(
    `❌ [lint:deprecated] 发现 ${violations.length} 处废弃标记违规（CD08/CD09）：`
  );
  for (const v of violations) console.error(`   - ${v}`);
  console.error(
    '   新标记格式：@deprecated owner=@module/x; replace=src/new/path.ts#symbol; removeBy=2027-06-30; tracking=#issue（replace=none 可用；removeWhen=... 代替 removeBy）'
  );
  console.error(
    '   存量基线仅 run --update --reason 收编；禁止无 owner/期限/跟踪项的永久 @deprecated。'
  );
  process.exit(1);
}

if (shrinkable > 0) {
  console.log(
    `ℹ️ 基线中仍有 ${shrinkable} 处标记出现次数已被清理/变更，可用 --update --reason 下调锁定`
  );
}
console.log(
  `✅ [lint:deprecated] 通过：扫描 ${files.length} 文件，存量豁免 ${grandfathered} 处，新增合规 ${newCount} 处（当前基线 ${Object.keys(base.markers).length} 项）`
);
