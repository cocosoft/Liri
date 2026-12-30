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
import {
  formatLintErrorDelta,
  summarizeLintErrorDelta,
} from '@openliri/knowledge/compileLintGate';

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

  // #2648：lint 棘轮 exceeded 不再只是日志噪音 —— 阻断本次发布（回滚 index.md、
  // 不广播知识变更）并把新增错误 Top 页面/规则写进结果。
  it('第二轮超基线 ⇒ publishBlocked + lintGate.delta 归因 Top 页面/规则', async () => {
    previousOverride = getUserDataDirOverride();
    tempHome = mkdtempSync(join(tmpdir(), 'kb-ratchet-block-'));
    setUserDataDirOverride(tempHome);
    const statePath = join(
      resolveDataSubDir(''),
      'knowledge-compile-state.json'
    );
    if (existsSync(statePath)) {
      stateBackup = readFileSync(statePath, 'utf-8');
      rmSync(statePath, { force: true });
    }
    const domainName = `ratchet-block-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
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

    let errors = [
      {
        rule: 'broken-links',
        severity: 'error' as const,
        file: 'segment.md',
        message: 'bad link',
      },
    ];
    originalLintRun = WikiLinter.prototype.run;
    WikiLinter.prototype.run = async () =>
      ({
        results: errors,
        summary: { error: errors.length, warning: 0, info: 0 },
      }) as never;

    const first = await compiler.compile({
      domain: domainName,
      model: 'test',
      force: true,
    });
    expect(first.publishBlocked).toBeUndefined();
    expect(first.lintGate?.blocked).toBe(false);
    expect(first.lintGate?.delta.compiledPageErrors).toBe(1);

    errors = [
      {
        rule: 'broken-links',
        severity: 'error' as const,
        file: 'segment.md',
        message: 'bad link',
      },
      {
        rule: 'missing-frontmatter',
        severity: 'error' as const,
        file: 'segment.md',
        message: 'missing frontmatter',
      },
    ];
    const second = await compiler.compile({
      domain: domainName,
      model: 'test',
      force: true,
    });

    expect(second.publishBlocked).toBe(true);
    expect(second.lintGate?.blocked).toBe(true);
    expect(second.lintGate?.delta.compiledPageErrors).toBe(2);
    expect(second.lintGate?.delta.topErrorPages[0]).toEqual({
      file: 'segment.md',
      count: 2,
    });
    expect(
      second.lintGate?.delta.topErrorRules.map((entry) => entry.rule)
    ).toEqual(['broken-links', 'missing-frontmatter']);
    const detail = second.errors.join('|');
    expect(detail).toContain('超过基线');
    expect(detail).toContain('segment.md(2)');
    expect(detail).toContain('broken-links(1)');
  });
});

describe('#2648 lint 错误 delta 归因（纯函数）', () => {
  const results = [
    { rule: 'broken-links', severity: 'error', file: 'a.md', message: '' },
    { rule: 'broken-links', severity: 'error', file: 'a.md', message: '' },
    { rule: 'orphan-files', severity: 'error', file: 'b.md', message: '' },
    { rule: 'broken-links', severity: 'warning', file: 'a.md', message: '' },
  ] as never;

  it('优先按本次编译页面归因（只看 error）', () => {
    const delta = summarizeLintErrorDelta(results, ['/root/a.md'], '/root');
    expect(delta.compiledPageErrors).toBe(2);
    expect(delta.topErrorPages).toEqual([{ file: 'a.md', count: 2 }]);
    expect(delta.topErrorRules).toEqual([{ rule: 'broken-links', count: 2 }]);
  });

  it('本次页面未命中错误时退回全库 error Top，并如实标 compiledPageErrors=0', () => {
    const delta = summarizeLintErrorDelta(results, [], '/root');
    expect(delta.compiledPageErrors).toBe(0);
    expect(delta.topErrorPages[0]).toEqual({ file: 'a.md', count: 2 });
    expect(formatLintErrorDelta(delta)).toContain('本次编译页面命中 0 条');
  });
});
