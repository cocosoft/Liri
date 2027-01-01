#!/usr/bin/env bun
/**
 * 数据留存只读诊断（#2960）
 *
 * 用途：打印 `~/.pyapp/data`（可用 LIRI_DATA_DIR 覆盖）的总量、Top 大文件、
 * 备份/索引/轨迹占用，以及 app.db 的主要表行数，帮助制定 retention 策略。
 * 本脚本**只读**：不删除、不移动、不修改任何数据文件。
 *
 * 用法：bun run scripts/report-data-retention.ts [--json]
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { Database } from 'bun:sqlite';

const dataDir =
  process.env.LIRI_DATA_DIR?.trim() || join(homedir(), '.pyapp', 'data');
const wantJson = process.argv.includes('--json');

interface FileEntry {
  path: string;
  size: number;
}

function collectFiles(dir: string, out: FileEntry[] = []): FileEntry[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) collectFiles(full, out);
    else if (st.isFile()) out.push({ path: full, size: st.size });
  }
  return out;
}

function human(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)}GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(2)}MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${bytes}B`;
}

if (!existsSync(dataDir)) {
  console.log(
    wantJson
      ? JSON.stringify({ dataDir, exists: false }, null, 2)
      : `[data-retention] 数据目录不存在：${dataDir}`
  );
  process.exit(0);
}

const files = collectFiles(dataDir);
const totalBytes = files.reduce((s, f) => s + f.size, 0);
const byRel = (prefix: string) => {
  const matched = files.filter((f) =>
    relative(dataDir, f.path).replace(/\\/g, '/').startsWith(prefix)
  );
  return {
    files: matched.length,
    bytes: matched.reduce((s, f) => s + f.size, 0),
  };
};

const categories: Record<string, { files: number; bytes: number }> = {
  backups: byRel('backups/'),
  traces: byRel('traces/'),
  'semantic-index': byRel('semantic-index/'),
  transcripts: byRel('transcripts/'),
  logs: byRel('logs/'),
  'security-logs': byRel('security/'),
  'fts-index': byRel('fts-index/'),
  'session-kernel': byRel('session-kernel/'),
  'otel-traces': byRel('otel-traces/'),
};
const backupBak = files.filter((f) => /\.bak(?:-|$)/i.test(f.path));
const dbs = files.filter((f) => /\.(db|sqlite|sqlite3)$/i.test(f.path));
const large = [...files].sort((a, b) => b.size - a.size).slice(0, 20);

const appDb = join(dataDir, 'app.db');
let tableRows: Array<{ table: string; rows: number }> = [];
let dbError: string | null = null;
if (existsSync(appDb)) {
  try {
    const db = new Database(appDb, { readonly: true });
    const tables = db
      .query(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
      )
      .all() as Array<{ name: string }>;
    tableRows = tables
      .map(({ name }) => {
        try {
          const row = db
            .query(`SELECT COUNT(*) AS c FROM "${name.replace(/"/g, '""')}"`)
            .get() as { c?: number } | null;
          return { table: name, rows: Number(row?.c ?? 0) };
        } catch {
          return { table: name, rows: -1 };
        }
      })
      .filter((x) => x.rows >= 0)
      .sort((a, b) => b.rows - a.rows)
      .slice(0, 12);
    db.close();
  } catch (err) {
    dbError = err instanceof Error ? err.message : String(err);
  }
}

const report = {
  dataDir,
  exists: true,
  files: files.length,
  totalBytes,
  totalHuman: human(totalBytes),
  categories: Object.fromEntries(
    Object.entries(categories).map(([k, v]) => [
      k,
      { ...v, human: human(v.bytes) },
    ])
  ),
  backupBak: {
    count: backupBak.length,
    bytes: backupBak.reduce((s, f) => s + f.size, 0),
    human: human(backupBak.reduce((s, f) => s + f.size, 0)),
  },
  databases: dbs.map((f) => ({
    path: relative(dataDir, f.path).replace(/\\/g, '/'),
    size: f.size,
    human: human(f.size),
  })),
  largeFiles: large.map((f) => ({
    path: relative(dataDir, f.path).replace(/\\/g, '/'),
    size: f.size,
    human: human(f.size),
  })),
  appDbTopTables: tableRows,
  appDbError: dbError,
};

if (wantJson) {
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

console.log(`[data-retention] ${dataDir}`);
console.log(
  `总计：${human(totalBytes)}（${files.length} 文件） | backups ${human(categories.backups.bytes)} | traces ${human(categories.traces.bytes)} | semantic-index ${human(categories['semantic-index'].bytes)} | transcripts ${human(categories.transcripts.bytes)} | logs ${human(categories.logs.bytes)} | .bak ${backupBak.length} 个 / ${human(report.backupBak.bytes)}`
);
console.log('\nTop 大文件：');
for (const f of report.largeFiles.slice(0, 12)) {
  console.log(`  ${f.human.padStart(9)}  ${f.path}`);
}
if (dbs.length > 0) {
  console.log('\nSQLite 文件：');
  for (const d of report.databases.slice(0, 10)) {
    console.log(`  ${d.human.padStart(9)}  ${d.path}`);
  }
}
if (tableRows.length > 0) {
  console.log('\napp.db Top 表（行数）：');
  for (const row of tableRows) {
    console.log(`  ${String(row.rows).padStart(9)}  ${row.table}`);
  }
}
if (dbError) console.log(`\napp.db 只读查询失败：${dbError}`);
console.log('\n提示：本脚本只读；清理/保留窗口需按 #2960 方案评审后执行。');
