/**
 * W6：GitHub 扩展包拉取适配器。
 *
 * 安全约定：owner/repo/ref 必须来自 `parsePackSource` 白名单校验，git 以
 * 参数数组调用（不拼 shell）；克隆到临时目录，读取后立即清理；失败返回结构化错误。
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GITHUB_WEB_BASE } from '@openliri/infra/constants';
import {
  parsePackSource,
  type LiriPackFileContent,
} from '@openliri/workbench-pack';
import { readPackDirectory } from './PackDirectoryLoader';

export interface GithubPackSource {
  owner: string;
  repo: string;
  ref?: string;
}

export interface GitCloneRequest {
  url: string;
  ref?: string;
  dir: string;
}

export interface GitCloneRunner {
  clone(request: GitCloneRequest): { ok: boolean; error?: string };
}

function defaultGitCloneRunner(): GitCloneRunner {
  return {
    clone: ({ url, ref, dir }) => {
      const args = [
        'clone',
        '--depth',
        '1',
        ...(ref ? ['--branch', ref] : []),
        url,
        dir,
      ];
      const result = spawnSync('git', args, {
        encoding: 'utf8',
        timeout: 60_000,
      });
      if (result.error) {
        return { ok: false, error: result.error.message };
      }
      if (result.status !== 0) {
        return {
          ok: false,
          error: (result.stderr || result.stdout || 'git clone failed').trim(),
        };
      }
      return { ok: true };
    },
  };
}

export async function fetchGithubPackWithGit(
  source: GithubPackSource,
  options: { runner?: GitCloneRunner; tempRoot?: string } = {}
): Promise<Record<string, LiriPackFileContent>> {
  const raw = `github:${source.owner}/${source.repo}${
    source.ref ? `#${source.ref}` : ''
  }`;
  let parsed;
  try {
    parsed = parsePackSource(raw);
  } catch (error) {
    throw new Error(
      `Invalid GitHub pack source: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (parsed.kind !== 'github') {
    throw new Error('Invalid GitHub pack source');
  }
  const runner = options.runner ?? defaultGitCloneRunner();
  const dir = mkdtempSync(
    join(options.tempRoot ?? tmpdir(), 'liri-github-pack-')
  );
  try {
    const clone = runner.clone({
      url: `${GITHUB_WEB_BASE}/${parsed.owner}/${parsed.repo}.git`,
      ...(parsed.ref ? { ref: parsed.ref } : {}),
      dir,
    });
    if (!clone.ok) {
      throw new Error(
        `GitHub pack fetch failed: ${clone.error ?? 'git clone failed'}`
      );
    }
    return readPackDirectory(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
