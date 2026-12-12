#!/usr/bin/env bun
/**
 * 内嵌 Ink 分支的基线指纹（台账 2026-12-10：`app/src/ink/` 无上游同步基线）
 *
 * **为什么需要**：`app/src/ink/`（152 文件）是从 ink 源码派生、并被大幅改造的内嵌引擎
 * （`ink.tsx` 单文件 243KB）。仓库里**没有任何 fork 起点记录**，也没有差异度量手段 ⇒
 * 每次升级只能全量人工 diff，无法回答「本仓改了多少 / 能不能合并上游」。
 *
 * **本脚本做什么**：把"当前状态"固化为可复查的指纹（每文件 sha256 + 行数 + 字节数），
 * 之后任何一次改造都能用同一条命令算出「相对基线：新增 / 修改 / 删除 + 行数差」。
 *
 * **本脚本不做什么（如实）**：它**不是**上游同步门禁 —— 上游到底对应 ink 哪个 tag
 * 本地无法确证（详见清单里的 `upstream` 段），因此这里既不设"差异行数上限"，
 * 也不阻断 CI。若后续要加门禁，须按 `execution-contract.md §4` 登记
 * owner / expiresOn / retireWhen 后再进 `ci`。
 *
 * 用法：
 *   bun scripts/ink-fork-baseline.ts            # 报告相对基线的差异（默认）
 *   bun scripts/ink-fork-baseline.ts --write    # 以当前状态重写基线
 */

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const SCOPE = join(ROOT, 'app', 'src', 'ink');
const MANIFEST = join(ROOT, '.trae', 'architecture', 'ink-fork-baseline.json');
/** 与 `app/src/ink` 内实际使用的扩展名保持一致（TS/TSX） */
const EXTENSIONS = ['.ts', '.tsx'];

interface FileEntry {
  sha256: string;
  lines: number;
  bytes: number;
}

interface Manifest {
  version: number;
  scope: string;
  generatedAt: string;
  baselineCommit: string | null;
  upstream: {
    lineage: string;
    installedReference: string;
    evidence: string;
    inHouse: string;
    tagProbe: string;
    mergeGuidance: string;
  };
  summary: { files: number; lines: number; bytes: number; largest: string };
  files: Record<string, FileEntry>;
}

/** 递归收集作用域内的源文件（相对仓库根的 posix 路径 → 指纹） */
function collect(): Record<string, FileEntry> {
  const out: Record<string, FileEntry> = {};
  const walk = (dir: string): void => {
    for (const dirent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, dirent.name);
      if (dirent.isDirectory()) {
        walk(full);
        continue;
      }
      if (!EXTENSIONS.some((ext) => dirent.name.endsWith(ext))) continue;
      const buf = readFileSync(full);
      const key = relative(ROOT, full).split('\\').join('/');
      out[key] = {
        sha256: createHash('sha256').update(buf).digest('hex'),
        lines: buf.toString('utf8').split('\n').length,
        bytes: buf.byteLength,
      };
    }
  };
  walk(SCOPE);
  return out;
}

function summarize(files: Record<string, FileEntry>): Manifest['summary'] {
  const keys = Object.keys(files);
  let lines = 0;
  let bytes = 0;
  let largest = '';
  let largestBytes = -1;
  for (const key of keys) {
    lines += files[key].lines;
    bytes += files[key].bytes;
    if (files[key].bytes > largestBytes) {
      largestBytes = files[key].bytes;
      largest = key;
    }
  }
  return { files: keys.length, lines, bytes, largest };
}

function readManifest(): Manifest | null {
  try {
    return JSON.parse(readFileSync(MANIFEST, 'utf8')) as Manifest;
  } catch {
    return null;
  }
}

function headCommit(): string | null {
  try {
    const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: ROOT,
      encoding: 'utf8',
    }).trim();
    return sha || null;
  } catch {
    return null;
  }
}

const current = collect();
const wantWrite = process.argv.includes('--write');

if (wantWrite) {
  const manifest: Manifest = {
    version: 1,
    scope: 'app/src/ink',
    generatedAt: new Date().toISOString().slice(0, 10),
    baselineCommit: headCommit(),
    upstream: {
      lineage: 'ink 5–6 代际源码派生（具体 major 与 tag 未确证）',
      installedReference:
        'ink@7.0.0（app/node_modules，传递依赖，仅作同名率参照）',
      evidence:
        '① 本仓保留 ink 上游注释（issue 链接 / TODO(vadimdemedes)），确属源码派生；② 上游 v6.5.0 的 src 清单为 parse-keypress.ts / log-update.ts / render-to-screen.ts，与本仓一致；③ v8.0.0 的 src 已改为 ansi-tokenizer.ts / input-parser.ts / line-update.ts（2026-12-12 经 GitHub contents API 核对）⇒ 本仓停留在 7 之前的结构；④ 与已安装 ink@7.0.0 build 的 146 个模块名仅 30 个同名',
      inHouse:
        'termio/（9 文件）与 ink/events/input-event.ts、Button / ScrollBox / AlternateScreen / CompanionSprite 等为本仓自有 —— 上游 v6.5.0 与 v8.0.0 的 src 均无 termio 目录',
      tagProbe:
        '2026-12-12 试过「去注释后行集合 Jaccard」定位 tag（14 个同名文件 × 6 个候选 tag，原始数据取自 raw.githubusercontent.com）：v5.2.1 0.2041 / v6.5.0 0.2002 / v6.6.0 0.2001 / v6.7.0 0.1999 / v6.8.0 0.1968 / v7.0.0 0.1914 —— 全部落在 0.19–0.20 且彼此差 < 0.005，**不可区分**（本仓改造幅度过大，源码相似度法失效）⇒ 不再尝试用相似度钉 tag，需要精确基线只能人工逐文件对拍',
      mergeGuidance:
        '升级前先跑本脚本得到「相对基线的新增/修改/删除 + 行数差」，再对照上游**同代际**（5–6）同名文件人工判定；不要按 7.x/8.x 的目录结构合并（输入层与行更新模块已改名重构）',
    },
    summary: summarize(current),
    files: current,
  };
  writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  process.stdout.write(
    `✅ 已写入基线：${relative(ROOT, MANIFEST).split('\\').join('/')}` +
      `（${manifest.summary.files} 文件 / ${manifest.summary.lines} 行）\n`
  );
  process.exit(0);
}

const base = readManifest();
if (!base) {
  // AR-3：基线缺失/损坏不得当成"无差异通过"
  process.stderr.write(
    `❌ 基线缺失或不是合法 JSON：${MANIFEST}\n` +
      `   生成：bun scripts/ink-fork-baseline.ts --write\n`
  );
  process.exit(1);
}

const added = Object.keys(current).filter((k) => !(k in base.files));
const removed = Object.keys(base.files).filter((k) => !(k in current));
const modified = Object.keys(current).filter(
  (k) => k in base.files && current[k].sha256 !== base.files[k].sha256
);

let lineDelta = 0;
for (const k of added) lineDelta += current[k].lines;
for (const k of removed) lineDelta -= base.files[k].lines;
for (const k of modified) lineDelta += current[k].lines - base.files[k].lines;

const out: string[] = [];
out.push('=== 内嵌 Ink 分支：相对基线的差异 ===');
out.push(
  `基线：${base.generatedAt} @ ${base.baselineCommit ?? '<未记录提交>'} ` +
    `（${base.summary.files} 文件 / ${base.summary.lines} 行）`
);
out.push(
  `当前：${summarize(current).files} 文件 / ${summarize(current).lines} 行`
);
out.push(
  `差异：新增 ${added.length} / 修改 ${modified.length} / 删除 ${removed.length}` +
    `，行数 ${lineDelta >= 0 ? '+' : ''}${lineDelta}`
);
const list = (label: string, keys: string[]): void => {
  if (keys.length === 0) return;
  out.push(`${label}：`);
  for (const k of keys.slice(0, 40)) out.push(`  - ${k}`);
  if (keys.length > 40) out.push(`  … 其余 ${keys.length - 40} 项省略`);
};
list('新增', added);
list('修改', modified);
list('删除', removed);
if (added.length + removed.length + modified.length === 0) {
  out.push('（与基线一致：无新增 / 修改 / 删除）');
}
process.stdout.write(`${out.join('\n')}\n`);
