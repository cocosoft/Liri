// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// win-sandbox helper 的路径解析（2026-10-26，方案 .trae/specs/windows-sandbox.md §3.4）
//
// 解析顺序（与 `landlock/helperPaths.ts` 同一口径）：
//  ① `WIN_SANDBOX_HELPER`（显式；即便不存在也原样返回 —— 让配置错误直接可见）；
//  ② `<PROJECT_DIR>/bin/win-sandbox-run.exe`（`bun run build:win-sandbox` 的默认输出）；
//  ③ git linked worktree 的主工作树 `<MAIN_ROOT>/bin/win-sandbox-run.exe`
//     （`bin/*.exe` 被 .gitignore 忽略：worktree 不会复制构建产物，直接 fail-closed 会让
//      worktree daemon 的 bash/powershell 全部 `helper-missing`）；
//  ④ `win-sandbox-run.exe`（PATH 兜底）。
//
// 非 Windows 返回裸名（平台门控在探测器/调度处，不会真正使用）。
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { resolveProjectRoot } from '@openliri/infra/environment';
import { SANDBOX_HELPER_BIN_DIR } from '../SandboxTypes';
import { readUtilEnvSnapshot } from '@openliri/infra/utils/envAccess';

/** helper 可执行文件名（C 编译产物，不入库） */
export const WIN_SANDBOX_HELPER_BIN_NAME = 'win-sandbox-run.exe';

/** 显式覆盖的环境变量名 */
export const WIN_SANDBOX_HELPER_ENV = 'WIN_SANDBOX_HELPER';

/** 随包分发目录（`<PROJECT_DIR>/bin/`；定义见 `../SandboxTypes`） */

function shippedHelperPath(projectDir: string): string {
  return join(projectDir, SANDBOX_HELPER_BIN_DIR, WIN_SANDBOX_HELPER_BIN_NAME);
}

/**
 * git linked worktree 的主工作树根（非 worktree / 非 git 仓库 ⇒ null）。
 *
 * 只读 `<projectDir>/.git` 指针文件（worktree 下它是文件而非目录），不 spawn git：
 * `gitdir: <main>/.git/worktrees/<name>` + `commondir`（`../..`）⇒ `<main>`。
 */
function resolveGitMainWorktreeRoot(projectDir: string): string | null {
  try {
    const dotGitPath = join(projectDir, '.git');
    if (!statSync(dotGitPath).isFile()) return null;
    const pointer = readFileSync(dotGitPath, 'utf8');
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(pointer);
    if (!match?.[1]) return null;
    const gitDir = resolve(projectDir, match[1]);
    let commonDir: string | null = null;
    try {
      const rel = readFileSync(join(gitDir, 'commondir'), 'utf8').trim();
      if (rel) commonDir = resolve(gitDir, rel);
    } catch {
      // @ignore-catch — 无 commondir 时按标准 worktree 目录结构推导
    }
    if (!commonDir) {
      const parent = resolve(gitDir, '..');
      if (basename(parent) === 'worktrees') commonDir = resolve(parent, '..');
    }
    if (!commonDir || basename(commonDir) !== '.git') return null;
    return resolve(commonDir, '..');
  } catch {
    // @ignore-catch — 非 git 目录 / 指针损坏 ⇒ 不提供回退候选
    return null;
  }
}

/** 候选路径（按优先级，去重去空；非 Windows ⇒ 空数组）。供排障与单测使用。 */
export function resolveWinSandboxHelperCandidates(input: {
  platform: NodeJS.Platform;
  projectDir: string;
  env?: NodeJS.ProcessEnv;
}): string[] {
  if (input.platform !== 'win32') return [];
  const explicit = input.env?.[WIN_SANDBOX_HELPER_ENV]?.trim();
  const mainRoot = resolveGitMainWorktreeRoot(input.projectDir);
  const list = [
    explicit,
    shippedHelperPath(input.projectDir),
    mainRoot ? shippedHelperPath(mainRoot) : undefined,
    WIN_SANDBOX_HELPER_BIN_NAME,
  ];
  const seen = new Set<string>();
  for (const raw of list) {
    const p = raw?.trim();
    if (p) seen.add(p);
  }
  return Array.from(seen);
}

/**
 * 实际使用的 helper 路径。
 *
 * @param input.exists 存在性判定（默认 `fs.existsSync`；测试注入）
 */
export function resolveWinSandboxHelperPath(
  input: {
    platform?: NodeJS.Platform;
    projectDir?: string;
    env?: NodeJS.ProcessEnv;
    exists?: (path: string) => boolean;
  } = {}
): string {
  const platform = input.platform ?? process.platform;
  if (platform !== 'win32') return WIN_SANDBOX_HELPER_BIN_NAME;

  const env = input.env ?? readUtilEnvSnapshot();
  const explicit = env[WIN_SANDBOX_HELPER_ENV]?.trim();
  if (explicit) return explicit;

  const projectDir = input.projectDir ?? resolveProjectRoot();
  const exists = input.exists ?? existsSync;
  const shipped = shippedHelperPath(projectDir);
  if (exists(shipped)) return shipped;
  const mainRoot = resolveGitMainWorktreeRoot(projectDir);
  if (mainRoot) {
    const mainShipped = shippedHelperPath(mainRoot);
    if (exists(mainShipped)) return mainShipped;
  }
  return WIN_SANDBOX_HELPER_BIN_NAME;
}
