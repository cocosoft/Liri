/**
 * Issue #1154：KnowledgeImportTool JSON 导入元数据类型归一化。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import {
  parseKnowledgeFrontmatter,
  parseTags,
} from '@openliri/knowledge/frontmatter';
import { KnowledgeImportTool } from '@openliri/knowledge/tools/KnowledgeImportTool';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-import-meta-types-'));
  setUserDataDirOverride(home);
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('JSON 导入元数据类型归一化', () => {
  it('非法 tags/category/source 回退默认；正常元数据保留', async () => {
    const source = join(home, 'meta.json');
    writeFileSync(
      source,
      JSON.stringify([
        {
          title: 'Meta',
          content: 'body',
          tags: 't1,t2',
          category: 123,
          source: 123,
        },
        {
          title: 'Normal',
          content: 'body2',
          tags: ['a', 'b'],
          category: 'cat',
          source: 'src',
        },
      ]),
      'utf-8'
    );
    const result = await new KnowledgeImportTool().execute(
      { source, format: 'json' },
      {} as never
    );
    expect(result.status).toBe(ToolExecutionStatus.SUCCESS);

    const metaRaw = readFileSync(join(home, 'knowledge', 'Meta.md'), 'utf-8');
    const metaFm = parseKnowledgeFrontmatter(metaRaw).frontmatter;
    expect(metaRaw).toContain('tags: []');
    expect(metaFm.category).toBe('知识库');
    expect(metaFm.source).toBe('import');

    const normalfm = parseKnowledgeFrontmatter(
      readFileSync(join(home, 'knowledge', 'Normal.md'), 'utf-8')
    ).frontmatter;
    expect(parseTags(normalfm.tags)).toEqual(['a', 'b']);
    expect(normalfm.category).toBe('cat');
    expect(normalfm.source).toBe('src');
  });
});
