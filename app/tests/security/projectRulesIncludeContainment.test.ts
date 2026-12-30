/**
 * P1（issue #2548）：`@include` 目标必须落在**规则文件所在目录树**内。
 *
 * 修复前 `extractIncludePaths` 允许 `../` / 绝对路径 / `~/` 直接把工作区外的
 * `.env`、JSON 等文本文件读进项目规则提示词（本地文件泄露 + 间接提示词注入）。
 *
 * 现口径：解析后的**真实路径**必须通过 `resolveContainedRealPath` 的包含校验，
 * 越界目标直接丢弃；工作区内合法相对 include 与循环 include 语义不变。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createProjectRulesLoader } from '../../src/context/ProjectRulesLoader';

const tempRoots: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-include-'));
  tempRoots.push(dir);
  return dir;
}

function trySymlink(target: string, link: string): boolean {
  try {
    fs.symlinkSync(target, link, 'file');
    return true;
  } catch {
    return false;
  }
}

afterAll(() => {
  for (const dir of tempRoots.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

describe('#2548 @include 不再越出规则目录', () => {
  it('拒绝 ../ 越界（父目录中的 secret.env 不进入规则）', async () => {
    const base = makeTempRoot();
    const proj = path.join(base, 'proj');
    fs.mkdirSync(proj);
    fs.writeFileSync(path.join(base, 'secret.env'), 'API_KEY=TOP-SECRET');
    fs.writeFileSync(
      path.join(proj, 'ProjectRules.md'),
      '# Rules\n@../secret.env\n'
    );

    const files = await createProjectRulesLoader().getMemoryFiles(proj);
    expect(files.some((f) => f.content.includes('TOP-SECRET'))).toBe(false);
  });

  it('拒绝绝对路径越界', async () => {
    const base = makeTempRoot();
    const proj = path.join(base, 'proj');
    fs.mkdirSync(proj);
    const secret = path.join(base, 'secret.env');
    fs.writeFileSync(secret, 'API_KEY=TOP-SECRET');
    fs.writeFileSync(
      path.join(proj, 'ProjectRules.md'),
      `# Rules\n@${secret}\n`
    );

    const files = await createProjectRulesLoader().getMemoryFiles(proj);
    expect(files.some((f) => f.content.includes('TOP-SECRET'))).toBe(false);
  });

  it('拒绝指向工作区外的符号链接', async () => {
    const base = makeTempRoot();
    const proj = path.join(base, 'proj');
    fs.mkdirSync(proj);
    const secret = path.join(base, 'secret.env');
    fs.writeFileSync(secret, 'API_KEY=TOP-SECRET');
    if (!trySymlink(secret, path.join(proj, 'linked.env'))) return;
    fs.writeFileSync(
      path.join(proj, 'ProjectRules.md'),
      '# Rules\n@linked.env\n'
    );

    const files = await createProjectRulesLoader().getMemoryFiles(proj);
    expect(files.some((f) => f.content.includes('TOP-SECRET'))).toBe(false);
  });

  it('工作区内合法 include 仍展开（不误伤）', async () => {
    const base = makeTempRoot();
    const proj = path.join(base, 'proj');
    fs.mkdirSync(path.join(proj, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'docs', 'rules.md'), 'HELLO-INSIDE');
    fs.writeFileSync(
      path.join(proj, 'ProjectRules.md'),
      '# Rules\n@docs/rules.md\n'
    );

    const files = await createProjectRulesLoader().getMemoryFiles(proj);
    expect(files.some((f) => f.content.includes('HELLO-INSIDE'))).toBe(true);
  });
});
