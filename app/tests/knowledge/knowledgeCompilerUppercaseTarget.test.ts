/**
 * KnowledgeCompiler 大写扩展名源文件目标统一小写 .md 回归（issue #2487）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { KnowledgeCompiler } from '@openliri/knowledge/KnowledgeCompiler';

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-compiler-upper-ext-'));
  setUserDataDirOverride(home);
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // 清理失败不影响断言
  }
});

describe('KnowledgeCompiler 大写扩展名目标（issue #2487）', () => {
  it('Foo.MD / bar.TXT 目标路径统一为 .md', () => {
    const compiler = new KnowledgeCompiler({} as never);
    const getTarget = (
      compiler as unknown as { getWikiTargetPath(rawFile: string): string }
    ).getWikiTargetPath.bind(compiler);

    expect(getTarget(join(home, 'knowledge', 'raw', 'Foo.MD'))).toBe(
      join(home, 'knowledge', 'Foo.md')
    );
    expect(getTarget(join(home, 'knowledge', 'raw', 'bar.TXT'))).toBe(
      join(home, 'knowledge', 'bar.md')
    );
    expect(getTarget(join(home, 'knowledge', 'raw', 'ok.md'))).toBe(
      join(home, 'knowledge', 'ok.md')
    );
  });
});
