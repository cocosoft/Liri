#!/usr/bin/env bun
/**
 * 本地 OpenLiri 仓库同步检查 / 快进工具。
 *
 * 用法（仓库根）：
 *   bun run scripts/sync-local-repos.ts            # 只检查（默认）
 *   bun run scripts/sync-local-repos.ts --check    # 同默认
 *   bun run scripts/sync-local-repos.ts --pull     # 仅对干净且可 fast-forward 的仓库执行 pull
 *   bun run scripts/sync-local-repos.ts --strict   # dirty 也视为失败
 *
 * 不自动 merge/rebase/commit/push；检测到分叉/脏工作区/无 upstream 时只报告。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

interface RepoSpec {
  name: string;
  dir: string;
  remote: string;
  defaultBranch: string;
  role: 'host' | 'ecosystem';
}

interface RepoStatus {
  name: string;
  path: string;
  exists: boolean;
  branch: string;
  upstream: string;
  dirtyCount: number;
  untrackedCount: number;
  ahead: number;
  behind: number;
  originDefaultAhead: number;
  originDefaultBehind: number;
  currentIsDefault: boolean;
  actions: string[];
  problems: string[];
}

const root = resolve(import.meta.dir, '..');
const codesRoot = resolve(
  process.env['OPENLIRI_CODES_ROOT'] ?? join(root, '..')
);
const manifestPath = resolve(import.meta.dir, 'local-repos.json');
const argv = new Set(process.argv.slice(2));
const pull = argv.has('--pull');
const strict = argv.has('--strict');

function git(
  cwd: string,
  args: string[]
): { ok: boolean; stdout: string; stderr: string } {
  const result = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
  });
  return {
    ok: result.status === 0,
    stdout: (result.stdout ?? '').trim(),
    stderr: (result.stderr ?? '').trim(),
  };
}

function gitCount(cwd: string, range: string): number {
  const result = git(cwd, ['rev-list', '--count', range]);
  if (!result.ok) return 0;
  const value = Number(result.stdout);
  return Number.isFinite(value) ? value : 0;
}

function loadManifest(): RepoSpec[] {
  const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    repos?: RepoSpec[];
  };
  return Array.isArray(parsed.repos) ? parsed.repos : [];
}

function inspect(spec: RepoSpec): RepoStatus {
  const path = resolve(codesRoot, spec.dir);
  const status: RepoStatus = {
    name: spec.name,
    path,
    exists: existsSync(path) && statSync(path).isDirectory(),
    branch: '',
    upstream: '',
    dirtyCount: 0,
    untrackedCount: 0,
    ahead: 0,
    behind: 0,
    originDefaultAhead: 0,
    originDefaultBehind: 0,
    currentIsDefault: false,
    actions: [],
    problems: [],
  };
  if (!status.exists) {
    status.problems.push(`missing directory: ${path}`);
    return status;
  }
  const top = git(path, ['rev-parse', '--show-toplevel']);
  if (!top.ok || resolve(top.stdout) !== path) {
    status.problems.push(`not a git repository root: ${path}`);
    return status;
  }
  const fetch = git(path, ['fetch', 'origin', '--prune']);
  if (!fetch.ok) {
    status.problems.push(
      `fetch failed: ${fetch.stderr.split('\n')[0] ?? 'unknown error'}`
    );
  }
  const branch = git(path, ['rev-parse', '--abbrev-ref', 'HEAD']);
  status.branch = branch.ok ? branch.stdout : '';
  status.currentIsDefault = status.branch === spec.defaultBranch;

  const upstream = git(path, [
    'rev-parse',
    '--abbrev-ref',
    '--symbolic-full-name',
    '@{u}',
  ]);
  status.upstream = upstream.ok ? upstream.stdout : '';
  if (!status.upstream) {
    status.problems.push('no upstream tracking branch');
  } else {
    status.ahead = gitCount(path, '@{u}..HEAD');
    status.behind = gitCount(path, 'HEAD..@{u}');
    if (status.ahead > 0 && status.behind > 0) {
      status.problems.push(
        `diverged from upstream (ahead ${status.ahead}, behind ${status.behind})`
      );
    } else if (status.ahead > 0) {
      status.problems.push(`unpushed local commits (ahead ${status.ahead})`);
    }
  }

  const originDefault = `origin/${spec.defaultBranch}`;
  if (git(path, ['rev-parse', '--verify', originDefault]).ok) {
    status.originDefaultAhead = gitCount(path, `${originDefault}..HEAD`);
    status.originDefaultBehind = gitCount(path, `HEAD..${originDefault}`);
    if (!status.currentIsDefault && status.originDefaultAhead > 0) {
      status.problems.push(
        `branch differs from ${originDefault} (ahead ${status.originDefaultAhead}, behind ${status.originDefaultBehind})`
      );
    }
  }

  const porcelain = git(path, ['status', '--porcelain=v1']);
  if (porcelain.ok && porcelain.stdout) {
    const lines = porcelain.stdout.split('\n').filter(Boolean);
    status.untrackedCount = lines.filter((line) =>
      line.startsWith('??')
    ).length;
    status.dirtyCount = lines.length;
  }

  if (status.dirtyCount > 0 && !strict) {
    status.actions.push(
      `dirty working tree (${status.dirtyCount}) — left untouched`
    );
  }
  if (status.dirtyCount > 0 && strict) {
    status.problems.push(`dirty working tree (${status.dirtyCount})`);
  }

  if (
    pull &&
    status.dirtyCount === 0 &&
    status.upstream &&
    status.behind > 0 &&
    status.ahead === 0 &&
    status.problems.length === 0
  ) {
    const merged = git(path, ['pull', '--ff-only']);
    if (merged.ok) {
      status.actions.push(
        `fast-forwarded ${status.behind} commit(s) from ${status.upstream}`
      );
      status.behind = 0;
    } else {
      status.problems.push(
        `pull --ff-only failed: ${merged.stderr.split('\n')[0] ?? 'unknown'}`
      );
    }
  }
  return status;
}

function inspectLayout(manifest: RepoSpec[]): string[] {
  const warnings: string[] = [];
  const liriPath = resolve(codesRoot, 'PY_APP');
  if (!existsSync(liriPath)) return warnings;

  const worktrees = git(liriPath, ['worktree', 'list', '--porcelain']);
  const registered = new Set<string>();
  if (worktrees.ok) {
    for (const line of worktrees.stdout.split('\n')) {
      if (line.startsWith('worktree ')) {
        registered.add(resolve(line.slice('worktree '.length).trim()));
      }
    }
  }
  const wtDir = join(liriPath, '.agents', 'worktrees');
  if (existsSync(wtDir)) {
    for (const name of readdirSync(wtDir)) {
      const full = resolve(wtDir, name);
      try {
        if (!statSync(full).isDirectory()) continue;
      } catch {
        continue;
      }
      if (!registered.has(full)) {
        warnings.push(`unregistered worktree-like directory: ${full}`);
      }
    }
  }

  const managed = new Set(manifest.map((spec) => resolve(codesRoot, spec.dir)));
  if (existsSync(codesRoot)) {
    for (const name of readdirSync(codesRoot)) {
      const full = resolve(codesRoot, name);
      try {
        if (!statSync(full).isDirectory()) continue;
      } catch {
        continue;
      }
      if (name.startsWith('liri-') && !managed.has(full)) {
        warnings.push(`unmanaged sibling directory: ${full}`);
      }
    }
  }
  return warnings;
}

const manifest = loadManifest();
const results = manifest.map(inspect);
const layoutWarnings = inspectLayout(manifest);

process.stdout.write(
  `Local repo sync (${pull ? 'pull' : 'check'}, codesRoot=${codesRoot})\n`
);
for (const item of results) {
  const state =
    item.problems.length > 0 ? 'FAIL' : item.dirtyCount > 0 ? 'DIRTY' : 'OK';
  process.stdout.write(
    `[${state}] ${item.name} | branch=${item.branch || '-'} | upstream=${item.upstream || '-'} | dirty=${item.dirtyCount} (untracked=${item.untrackedCount}) | ahead=${item.ahead} behind=${item.behind} | vs ${item.name === 'Liri' ? 'origin/default' : 'origin/default'}: +${item.originDefaultAhead}/-${item.originDefaultBehind}\n`
  );
  for (const action of item.actions)
    process.stdout.write(`  action: ${action}\n`);
  for (const problem of item.problems)
    process.stdout.write(`  problem: ${problem}\n`);
}
for (const warning of layoutWarnings) {
  process.stdout.write(`[LAYOUT] ${warning}\n`);
}

const failed = results.some((item) => item.problems.length > 0);
process.exit(failed ? 1 : 0);
