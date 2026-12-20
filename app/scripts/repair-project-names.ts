// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * #22（2026-10-30）：存量项目名修复（自动生成的乱码/未闭合截断）。
 *
 * 背景：旧版自动命名直接取首条消息定长截断，存量 project.json 出现
 *   「【E:\PY\Documents\CODES\PY_APP\」「<system-info> …**压缩摘要」
 * 等未闭合/带内部标记的名称。本脚本只读扫描 projects/<id>/project.json，
 * 仅修复「明显损坏」的名称（未闭合 `【`、内部标记 `<system-info>`/`<snip-boundary>`/
 * `**`/代码围栏、尾部路径分隔符 / 纯路径）；正常名称不动。
 *
 * 安全：
 *  - 默认只读预演；`--apply` 先备份每个 project.json 到
 *    `<dataRoot>/migrations/project-names-<ts>/<id>/project.json` 并写 audit.jsonl；
 *  - 只改 `name`，不改 id / 关联字段 / 时间戳；原子写（tmp + rename）；
 *  - 幂等：再次运行需变更 0 条。
 *
 * 运行（建议先停止应用）：
 *   cd app && bun run repair:project-names
 *   cd app && bun run repair:project-names -- --apply
 */
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { resolveDataDir } from '@openliri/infra/environment';
import { sanitizeProjectName } from '../src/chat/manager/pdcaLaunch';

export interface ProjectNameChange {
  id: string;
  filePath: string;
  before: string;
  after: string;
}

export interface RepairProjectNamesResult {
  scanned: number;
  skipped: number;
  changes: ProjectNameChange[];
  applied: number;
  backupDir?: string;
}

/** 明显损坏的存量名判据（正常长名称不在此列；只做定点修复） */
export function isMalformedProjectName(name: string): boolean {
  if (!name.trim()) return true;
  const open = (name.match(/【/g) ?? []).length;
  const close = (name.match(/】/g) ?? []).length;
  if (open !== close) return true;
  if (/<\/?(system-info|snip-boundary)[^>]*>/i.test(name)) return true;
  if (/\*\*|__|```/.test(name)) return true;
  if (/[\\/]+$/.test(name)) return true;
  if (/^(?:[A-Za-z]:[\\/]|\\\\|\/)[^\s]*$/.test(name)) return true;
  return false;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function fallbackName(createdAt: unknown, id: string): string {
  const ms = typeof createdAt === 'string' ? Date.parse(createdAt) : NaN;
  if (!Number.isFinite(ms)) return `项目 ${id}`;
  const d = new Date(ms);
  return `项目 ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function repairProjectNames(opts: {
  dataRoot: string;
  apply?: boolean;
  now?: Date;
}): RepairProjectNamesResult {
  const projectsRoot = join(opts.dataRoot, 'projects');
  const changes: ProjectNameChange[] = [];
  let scanned = 0;
  let skipped = 0;

  if (existsSync(projectsRoot)) {
    for (const entry of readdirSync(projectsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const id = entry.name;
      const filePath = join(projectsRoot, id, 'project.json');
      if (!existsSync(filePath)) continue;
      scanned++;
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(readFileSync(filePath, 'utf-8')) as Record<
          string,
          unknown
        >;
      } catch {
        skipped++;
        continue;
      }
      if (typeof data.name !== 'string') {
        skipped++;
        continue;
      }
      const before = data.name;
      if (!isMalformedProjectName(before)) continue;
      const after = sanitizeProjectName(
        before,
        fallbackName(data.createdAt, id)
      );
      if (!after || after === before) continue;
      changes.push({ id, filePath, before, after });
    }
  }

  const result: RepairProjectNamesResult = {
    scanned,
    skipped,
    changes,
    applied: 0,
  };
  if (!opts.apply || changes.length === 0) return result;

  const stamp = (opts.now ?? new Date())
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\..+$/, '');
  const backupDir = join(opts.dataRoot, 'migrations', `project-names-${stamp}`);
  mkdirSync(backupDir, { recursive: true });
  const auditLines: string[] = [];
  for (const change of changes) {
    const raw = readFileSync(change.filePath, 'utf-8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const backupSub = join(backupDir, change.id);
    mkdirSync(backupSub, { recursive: true });
    copyFileSync(change.filePath, join(backupSub, 'project.json'));
    parsed.name = change.after;
    const tmp = `${change.filePath}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(parsed, null, 2)}\n`, 'utf-8');
    renameSync(tmp, change.filePath);
    auditLines.push(
      JSON.stringify({
        at: new Date().toISOString(),
        id: change.id,
        before: change.before,
        after: change.after,
        filePath: change.filePath,
      })
    );
    result.applied++;
  }
  appendFileSync(join(backupDir, 'audit.jsonl'), `${auditLines.join('\n')}\n`);
  result.backupDir = backupDir;
  return result;
}

function main(): number {
  const argv = process.argv.slice(2);
  const apply = argv.includes('--apply');
  const rootArg = argv.find((a) => a.startsWith('--root='));
  const dataRoot = rootArg ? rootArg.slice('--root='.length) : resolveDataDir();
  const result = repairProjectNames({ dataRoot, apply });
  console.log(
    `[repair:project-names] root=${dataRoot} ${apply ? 'APPLY' : '预演（只读，加 --apply 才写）'}`
  );
  console.log(
    `  扫描 ${result.scanned} 个项目（跳过坏文件 ${result.skipped}）；需修复 ${result.changes.length} 个`
  );
  for (const change of result.changes) {
    console.log(
      `   · ${change.id}\n     "${change.before}"\n     → "${change.after}"`
    );
  }
  if (apply && result.changes.length > 0) {
    console.log(
      `  已写入 ${result.applied} 个；备份 + 审计：${result.backupDir ?? '-'}`
    );
  } else if (!apply && result.changes.length > 0) {
    console.log('  预演结束（未改动任何数据）');
  }
  return 0;
}

if (import.meta.main) {
  process.exit(main());
}
