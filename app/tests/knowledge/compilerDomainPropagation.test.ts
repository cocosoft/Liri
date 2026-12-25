/**
 * 域内编译 domain 传递回归（P1-12）：图谱抽取必须使用当前编译域，而非硬编码 knowledge。
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { KnowledgeCompiler } from '@openliri/knowledge/KnowledgeCompiler';
import { WikiLinter } from '@openliri/knowledge/lint/WikiLinter';

let tempHome: string | null = null;
let previousOverride: string | null = null;
let originalLintRun: typeof WikiLinter.prototype.run | null = null;
let domainDir: string | null = null;

afterEach(() => {
  if (originalLintRun) {
    WikiLinter.prototype.run = originalLintRun;
    originalLintRun = null;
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

describe('域内编译 domain 传递', () => {
  it('图谱 hasDomainEdges/extract 使用 domain 选项而非 knowledge', async () => {
    previousOverride = getUserDataDirOverride();
    tempHome = mkdtempSync(join(tmpdir(), 'kb-domain-prop-'));
    setUserDataDirOverride(tempHome);
    const domainName = 'finance';
    domainDir = join(tempHome, 'knowledge', 'domains', domainName);
    mkdirSync(join(domainDir, 'raw'), { recursive: true });
    writeFileSync(join(domainDir, 'raw', 'source.md'), 'source', 'utf-8');

    const graphDomains: string[] = [];
    const graphExtractor = {
      hasDomainEdges: async (domain: string) => {
        graphDomains.push(`has:${domain}`);
        return true;
      },
      extract: async (_content: string, domain: string) => {
        graphDomains.push(`extract:${domain}`);
        return { entities: [], edges: [] };
      },
    };
    const compiler = new KnowledgeCompiler(
      {} as never,
      graphExtractor as never
    );
    const rootOf = (): string =>
      (compiler as unknown as { knowledgeRoot: string }).knowledgeRoot;
    (
      compiler as unknown as {
        compileFile: (rawFile: string) => Promise<string[]>;
      }
    ).compileFile = async () => {
      const output = join(rootOf(), 'segment.md');
      writeFileSync(output, 'compiled', 'utf-8');
      return [output];
    };
    originalLintRun = WikiLinter.prototype.run;
    WikiLinter.prototype.run = async () =>
      ({
        results: [],
        summary: { error: 0, warning: 0, info: 0 },
      }) as never;

    await compiler.compile({
      domain: domainName,
      model: 'test',
      force: true,
      lint: false,
    });

    expect(graphDomains).toContain('has:finance');
    expect(graphDomains).toContain('extract:finance');
    expect(graphDomains.some((d) => d.endsWith(':knowledge'))).toBe(false);
  });
});
