/**
 * lint 棘轮基线跨轮继承回归（P1-11）
 *
 * 首轮错误数 1 ⇒ 采纳基线 1；第二轮错误数 2 ⇒ 必须判 exceeded 写入 result.errors，
 * 不能每轮丢掉基线重新 adopt。
 */
import { describe, it, expect, afterEach } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  resolveDataSubDir,
  resolveKnowledgeDir,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { KnowledgeCompiler } from '@openliri/knowledge/KnowledgeCompiler';
import { WikiLinter } from '@openliri/knowledge/lint/WikiLinter';

let tempHome: string | null = null;
let previousOverride: string | null = null;
let stateBackup: string | null = null;
let originalLintRun: typeof WikiLinter.prototype.run | null = null;
let domainDir: string | null = null;

afterEach(() => {
  if (originalLintRun) {
    WikiLinter.prototype.run = originalLintRun;
    originalLintRun = null;
  }
  const statePath = join(resolveDataSubDir(''), 'knowledge-compile-state.json');
  if (stateBackup !== null) {
    writeFileSync(statePath, stateBackup, 'utf-8');
    stateBackup = null;
  } else if (existsSync(statePath)) {
    rmSync(statePath, { force: true });
  }
  if (domainDir) {
    rmSync(domainDir, { recursive: true, force: true });
    domainDir = null;
  }
  if (tempHome) {
    setUserDataDirOverride(previousOverride);
    rmSync(tempHome, { recursive: true, force: true });
    tempHome = null;
  }
});

describe('lint 棘轮基线跨轮继承', () => {
  it('第二轮错误数上升时判 exceeded 并写入 result.errors', async () => {
    previousOverride = getUserDataDirOverride();
    tempHome = mkdtempSync(join(tmpdir(), 'kb-ratchet-home-'));
    setUserDataDirOverride(tempHome);

    const statePath = join(
      resolveDataSubDir(''),
      'knowledge-compile-state.json'
    );
    if (existsSync(statePath)) {
      stateBackup = readFileSync(statePath, 'utf-8');
      rmSync(statePath, { force: true });
    }

    const domainName = `ratchet-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    domainDir = join(resolveKnowledgeDir(), 'domains', domainName);
    mkdirSync(join(domainDir, 'raw'), { recursive: true });
    writeFileSync(join(domainDir, 'raw', 'source.md'), 'source', 'utf-8');

    const compiler = new KnowledgeCompiler({} as never);
    const rootOf = (): string =>
      (compiler as unknown as { knowledgeRoot: string }).knowledgeRoot;
    (
      compiler as unknown as {
        compileFile: (rawFile: string) => Promise<string[]>;
      }
    ).compileFile = async (rawFile: string) => {
      const output = join(rootOf(), 'segment.md');
      writeFileSync(output, 'compiled', 'utf-8');
      return [output];
    };

    let lintErrors = 1;
    originalLintRun = WikiLinter.prototype.run;
    WikiLinter.prototype.run = async () =>
      ({
        results: [],
        summary: { error: lintErrors, warning: 0, info: 0 },
      }) as never;

    const first = await compiler.compile({
      domain: domainName,
      model: 'test',
      force: true,
    });
    expect(first.errors.join('|')).not.toContain('超过基线');

    lintErrors = 2;
    const second = await compiler.compile({
      domain: domainName,
      model: 'test',
      force: true,
    });

    expect(second.errors.join('|')).toContain('超过基线');
  });
});
