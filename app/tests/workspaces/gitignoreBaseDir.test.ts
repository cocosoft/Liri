/**
 * GitignoreParser 规则 baseDir 与子目录 cwd 匹配回归（issue #2575）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkGitignoreStatus,
  isFileGitignored,
  parseGitignoreFile,
} from '@openliri/infra/utils/git/GitignoreParser';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

describe('GitignoreParser baseDir（issue #2575）', () => {
  it('子目录 cwd 下根 .gitignore 锚定规则仍生效', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitignore-base-'));
    dirs.push(root);
    mkdirSync(join(root, '.git', 'info'), { recursive: true });
    mkdirSync(join(root, 'sub'), { recursive: true });
    writeFileSync(join(root, '.gitignore'), 'sub/secret.txt\n', 'utf-8');
    const secret = join(root, 'sub', 'secret.txt');
    writeFileSync(secret, 'secret', 'utf-8');
    const subDir = join(root, 'sub');

    expect(await isFileGitignored(secret, root)).toBe(true);
    expect(await isFileGitignored(secret, subDir)).toBe(true);
    expect((await checkGitignoreStatus(secret, subDir)).isIgnored).toBe(true);
  });

  it('缺失 ignore 文件返回空规则且不抛错', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitignore-missing-'));
    dirs.push(root);
    const result = await parseGitignoreFile(join(root, 'missing.gitignore'));
    expect(result.rules).toEqual([]);
  });
});
