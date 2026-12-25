/**
 * 编译互斥回归（P1-17）：同域并发编译必须串行，避免状态/页面互相覆盖。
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

let tempHome: string | null = null;
let previousOverride: string | null = null;
let domainDir: string | null = null;

afterEach(() => {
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

describe('KnowledgeCompiler 编译互斥', () => {
  it('同域并发编译不重叠执行', async () => {
    previousOverride = getUserDataDirOverride();
    tempHome = mkdtempSync(join(tmpdir(), 'kb-compile-lock-'));
    setUserDataDirOverride(tempHome);
    const domainName = 'finance';
    domainDir = join(tempHome, 'knowledge', 'domains', domainName);
    mkdirSync(join(domainDir, 'raw'), { recursive: true });
    writeFileSync(join(domainDir, 'raw', 'source.md'), 'source', 'utf-8');

    let active = 0;
    let maxActive = 0;
    const makeCompiler = (tag: string): KnowledgeCompiler => {
      const compiler = new KnowledgeCompiler({} as never);
      const rootOf = (): string =>
        (compiler as unknown as { knowledgeRoot: string }).knowledgeRoot;
      (
        compiler as unknown as {
          compileFile: (rawFile: string) => Promise<string[]>;
        }
      ).compileFile = async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 40));
        active--;
        const output = join(rootOf(), `${tag}.md`);
        writeFileSync(output, 'compiled', 'utf-8');
        return [output];
      };
      return compiler;
    };

    const c1 = makeCompiler('a');
    const c2 = makeCompiler('b');
    await Promise.all([
      c1.compile({
        domain: domainName,
        model: 'test',
        force: true,
        lint: false,
      }),
      c2.compile({
        domain: domainName,
        model: 'test',
        force: true,
        lint: false,
      }),
    ]);

    expect(maxActive).toBe(1);
  });
});
