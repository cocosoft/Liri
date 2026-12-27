/**
 * Issue #1504：知识库 frontmatter 解析兼容 UTF-8 BOM。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseKnowledgeFrontmatter } from '@openliri/knowledge/frontmatter';
import { WikiLinter, defaultRules } from '@openliri/knowledge/lint/WikiLinter';
import { migrateKnowledgeSchema } from '@openliri/knowledge/KnowledgeSchemaMigration';

const dirs: string[] = [];

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 临时目录句柄释放滞后时交给系统清理
    }
  }
});

describe('frontmatter BOM 兼容', () => {
  it('BOM 文档解析/lint/schema/迁移均正常', async () => {
    const content = '\uFEFF---\ntitle: A\ntags: [t1]\n---\n\nbody';
    const parsed = parseKnowledgeFrontmatter(content);
    expect(parsed.frontmatter.title).toBe('A');
    expect(parsed.frontmatter.tags).toBe('t1');

    const wikiDir = makeDir('kb-bom-wiki-');
    writeFileSync(join(wikiDir, 'a.md'), content, 'utf-8');
    const missingRule = defaultRules.find(
      (r) => r.name === 'missing-frontmatter'
    )!;
    const report = await new WikiLinter([missingRule]).run(wikiDir);
    expect(report.results).toEqual([]);

    const schemaDir = makeDir('kb-bom-schema-');
    mkdirSync(join(schemaDir, '.schema'), { recursive: true });
    writeFileSync(
      join(schemaDir, '.schema', 'entities.yaml'),
      [
        'entities:',
        '  - kind: person',
        '    displayName: 人物',
        '    fields:',
        '      name:',
        '        required: true',
      ].join('\n'),
      'utf-8'
    );
    writeFileSync(
      join(schemaDir, 'p.md'),
      '\uFEFF---\nkind: person\n---\nbody',
      'utf-8'
    );
    const schemaRule = defaultRules.find((r) => r.name === 'schema-mismatch')!;
    const schemaReport = await new WikiLinter([schemaRule]).run(schemaDir);
    expect(schemaReport.results).toHaveLength(1);
    expect(schemaReport.results[0]?.message).toContain('name');

    const migDir = makeDir('kb-bom-migrate-');
    const migFile = join(migDir, 'm.md');
    writeFileSync(
      migFile,
      '\uFEFF---\ntitle: M\nschema_version: 1\n---\nbody',
      'utf-8'
    );
    const mig = await migrateKnowledgeSchema(migFile);
    expect(mig.migrated).toBe(false);
    const after = readFileSync(migFile, 'utf-8');
    const blocks = after.split('---').length - 1;
    expect(blocks).toBe(2);
  });
});
