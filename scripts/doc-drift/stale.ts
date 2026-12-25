/**
 * 文档过期预警（Phase 2）。
 *
 * 依据 `.trae/docs/doc-ownership.json` 中登记的 `sources`，比较文档与来源路径的
 * 最近提交时间：来源比文档新 ⇒ 提示“疑似过期”（默认仅告警；`--release` 阻断）。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isFile, REPO_ROOT, toPosix } from './core';

interface OwnershipEntry {
  doc: string;
  sources: string[];
  owner?: string;
}

const OWNERSHIP_FILE = '.trae/docs/doc-ownership.json';

function lastCommitTs(root: string, paths: string[]): number | null {
  if (paths.length === 0) return null;
  try {
    const out = execFileSync(
      'git',
      ['log', '-1', '--format=%ct', '--', ...paths],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    ).trim();
    const n = Number(out);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

export function findStaleDocs(
  root: string = REPO_ROOT
): Array<{ doc: string; owner?: string; sourceTs: number; docTs: number }> {
  const path = join(root, OWNERSHIP_FILE);
  if (!isFile(path)) return [];
  let entries: OwnershipEntry[];
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    entries = Array.isArray(parsed) ? (parsed as OwnershipEntry[]) : [];
  } catch {
    return [];
  }
  const stale: Array<{
    doc: string;
    owner?: string;
    sourceTs: number;
    docTs: number;
  }> = [];
  for (const entry of entries) {
    if (!entry?.doc || !Array.isArray(entry.sources)) continue;
    if (!existsSync(join(root, entry.doc))) continue;
    const docTs = lastCommitTs(root, [entry.doc]);
    const sourceTs = lastCommitTs(root, entry.sources);
    if (docTs === null || sourceTs === null) continue;
    if (sourceTs > docTs) {
      stale.push({
        doc: toPosix(entry.doc),
        ...(entry.owner ? { owner: entry.owner } : {}),
        sourceTs,
        docTs,
      });
    }
  }
  return stale;
}

function main(argv: string[]): number {
  const release = argv.includes('--release');
  const stale = findStaleDocs(REPO_ROOT);
  if (stale.length === 0) {
    console.log('✅ doc:stale 未发现来源更新晚于文档的疑似过期项');
    return 0;
  }
  console.warn(
    `⚠️ doc:stale 发现 ${stale.length} 篇疑似过期文档（来源路径最近提交晚于文档）：`
  );
  for (const item of stale) {
    console.warn(
      `   - ${item.doc}${item.owner ? `（owner: ${item.owner}）` : ''}`
    );
  }
  return release ? 1 : 0;
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
