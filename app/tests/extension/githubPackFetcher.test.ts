/**
 * W6：GitHub 扩展包拉取（安全参数化 git clone；可注入 runner 便于离线测试）。
 */
import { describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  fetchGithubPackWithGit,
  type GitCloneRunner,
} from '../../src/extension/GithubPackFetcher';

describe('GitHub pack fetcher（W6）', () => {
  it('构造安全 github URL/ref，读取文件并在完成后清理临时目录', async () => {
    const calls: Array<{ url: string; ref?: string; dir: string }> = [];
    const runner: GitCloneRunner = {
      clone: (request) => {
        calls.push(request);
        mkdirSync(request.dir, { recursive: true });
        writeFileSync(
          join(request.dir, 'workbench.manifest.json'),
          '{}',
          'utf8'
        );
        mkdirSync(join(request.dir, 'ui'), { recursive: true });
        writeFileSync(join(request.dir, 'ui', 'index.html'), '<html/>', 'utf8');
        return { ok: true };
      },
    };
    const files = await fetchGithubPackWithGit(
      { owner: 'openliri', repo: 'wb-evals', ref: 'v1.0.0' },
      { runner }
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: 'https://github.com/openliri/wb-evals.git',
      ref: 'v1.0.0',
    });
    expect(files['workbench.manifest.json']).toBe('{}');
    expect(files['ui/index.html']).toBe('<html/>');
    expect(existsSync(calls[0]!.dir)).toBe(false);
  });

  it('无 ref 时不传 --branch；clone 失败抛出结构化错误并清理目录', async () => {
    const calls: Array<{ url: string; ref?: string; dir: string }> = [];
    const runner: GitCloneRunner = {
      clone: (request) => {
        calls.push(request);
        return { ok: false, error: 'network unavailable' };
      },
    };
    await expect(
      fetchGithubPackWithGit({ owner: 'openliri', repo: 'wb-tts' }, { runner })
    ).rejects.toThrow(/GitHub pack fetch failed.*network unavailable/);
    expect(calls[0]?.ref).toBeUndefined();
    expect(existsSync(calls[0]!.dir)).toBe(false);
  });

  it('拒绝非法 owner/repo 输入，不启动 clone', async () => {
    let called = false;
    const runner: GitCloneRunner = {
      clone: () => {
        called = true;
        return { ok: true };
      },
    };
    await expect(
      fetchGithubPackWithGit({ owner: '../evil', repo: 'x' }, { runner })
    ).rejects.toThrow(/invalid github/i);
    expect(called).toBe(false);
  });
});
