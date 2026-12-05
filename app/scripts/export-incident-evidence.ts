// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * export-incident-evidence.ts — R-11（2026-12-06）：事故证据包一键导出。
 *
 * 背景：事故 `session_mxa7h10r0a91d1ba17` 期间，证据（events / session.json / app.log /
 * 完整性台账 / icacls 快照）靠人工逐个复制，易漏且无法校验完整性。本脚本把这些文件
 * 收敛到同一输出目录，并生成 manifest（大小 + SHA256）。
 *
 * 边界：
 * - **不收集** `.env` / `credentials.json` / `SOUL.md` / `USER.md`（凭据与个人内容）；
 * - 事件日志已在 R-10 落盘前脱敏；`app.log` 仍可能含运行期上下文 ⇒ 输出目录需限权；
 * - 只读源文件，不修改运行时数据；失败如实非零退出。
 *
 * 用法：
 *   bun run scripts/export-incident-evidence.ts --session <sessionId>
 *     [--out <dir>] [--project-root <dir>]
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { resolveDataDir, resolvePyappHome } from '@openliri/infra/environment';

interface CliArgs {
  sessionId: string;
  outDir?: string;
  projectRoot?: string;
}

interface ManifestFile {
  source: string;
  target: string;
  bytes: number;
  sha256: string;
}

/** 明确排除的敏感/个人文件（不得进入证据包） */
const EXCLUDED_FILES = [
  '.env',
  'credentials.json',
  'SOUL.md',
  'USER.md',
] as const;

function fail(message: string): never {
  console.error(`[export-incident-evidence] ❌ ${message}`);
  process.exit(1);
}

function parseArgs(argv: string[]): CliArgs {
  let sessionId = '';
  let outDir: string | undefined;
  let projectRoot: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--session' && next) {
      sessionId = next;
      i += 1;
    } else if (arg === '--out' && next) {
      outDir = next;
      i += 1;
    } else if (arg === '--project-root' && next) {
      projectRoot = next;
      i += 1;
    }
  }
  if (!sessionId) fail('缺少 --session <sessionId>');
  return { sessionId, outDir, projectRoot };
}

/** 在 `data/sessions/<partition>/<sessionId>` 下定位会话目录 */
function findSessionDir(dataDir: string, sessionId: string): string | null {
  const root = join(dataDir, 'sessions');
  if (!existsSync(root)) return null;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = join(root, entry.name, sessionId);
    if (existsSync(join(candidate, 'session.json'))) return candidate;
  }
  return null;
}

function sha256Of(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** 复制单个文件并登记 manifest（不存在 ⇒ 跳过，不伪造） */
function copyInto(
  source: string,
  targetDir: string,
  manifest: ManifestFile[]
): void {
  if (!existsSync(source)) return;
  const info = statSync(source);
  if (!info.isFile()) return;
  mkdirSync(targetDir, { recursive: true });
  const target = join(targetDir, basename(source));
  copyFileSync(source, target);
  manifest.push({
    source,
    target,
    bytes: info.size,
    sha256: sha256Of(source),
  });
}

/** 读取控制面路径的完整性标签（Windows）；非 Windows 如实标注跳过 */
function collectIcacls(paths: string[]): string {
  if (process.platform !== 'win32') return 'icacls: skipped (non-Windows)\n';
  const lines: string[] = [];
  for (const path of paths) {
    lines.push(`## ${path}`);
    try {
      lines.push(execFileSync('icacls', [path], { encoding: 'utf8' }));
    } catch (err) {
      lines.push(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return lines.join('\n');
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const home = resolvePyappHome();
  const dataDir = resolveDataDir();
  const sessionDir = findSessionDir(dataDir, args.sessionId);
  if (!sessionDir) {
    fail(`未找到会话 ${args.sessionId}（data/sessions/*/<sessionId>）`);
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = resolve(
    args.outDir ?? join(homedir(), `pyapp-incident-${stamp}`)
  );
  const sessionOut = join(outDir, 'session');
  const diagOut = join(outDir, 'diagnostics');
  mkdirSync(sessionOut, { recursive: true });
  mkdirSync(diagOut, { recursive: true });

  const files: ManifestFile[] = [];
  for (const name of ['session.json', 'events.jsonl', 'messages.jsonl']) {
    copyInto(join(sessionDir, name), sessionOut, files);
  }
  for (const source of [
    join(dataDir, 'logs', 'app.log'),
    join(dataDir, 'bash-win-integrity-grants.json'),
    join(dataDir, 'last-abnormal.json'),
  ]) {
    copyInto(source, diagOut, files);
  }

  const controlPaths = [
    home,
    join(home, 'data'),
    join(home, 'data', 'sessions'),
    join(home, 'memory'),
    join(home, 'permissions'),
  ];
  if (args.projectRoot) controlPaths.push(resolve(args.projectRoot));
  const icaclsPath = join(diagOut, 'icacls.txt');
  writeFileSync(icaclsPath, collectIcacls(controlPaths), 'utf8');

  const manifest = {
    sessionId: args.sessionId,
    exportedAt: new Date().toISOString(),
    pyappHome: home,
    dataDir,
    sessionDir,
    excluded: EXCLUDED_FILES,
    files: files.map((file) => ({
      target: file.target,
      bytes: file.bytes,
      sha256: file.sha256,
    })),
    icacls: icaclsPath,
  };
  writeFileSync(
    join(outDir, 'manifest.json'),
    JSON.stringify(manifest, null, 2),
    'utf8'
  );
  writeFileSync(
    join(outDir, 'README.txt'),
    [
      '事故证据包（只读快照）',
      '',
      '包含：会话事件/消息/元数据、应用日志、完整性台账、icacls 快照。',
      '不包含：.env / credentials.json / SOUL.md / USER.md。',
      '注意：events.jsonl 与 app.log 可能含运行期上下文，请限制访问范围。',
      '',
    ].join('\n'),
    'utf8'
  );

  console.log(`证据包已导出：${outDir}`);
  console.log(
    `文件 ${files.length} 个 · manifest.json · README.txt · diagnostics/icacls.txt`
  );
}

if (import.meta.main) {
  main();
}
