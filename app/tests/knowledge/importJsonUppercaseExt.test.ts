/**
 * Issue #822：knowledge_import 自动格式检测应大小写不敏感识别 .JSON。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import { KnowledgeImportTool } from '@openliri/knowledge/tools/KnowledgeImportTool';

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-import-json-ext-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'imports'), { recursive: true });
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('导入 .JSON 大写扩展名', () => {
  it('自动检测为 JSON 并成功导入', async () => {
    const source = join(home, 'imports', 'data.JSON');
    writeFileSync(
      source,
      JSON.stringify([{ title: 'UpperJson', content: 'body' }]),
      'utf-8'
    );
    const result = await new KnowledgeImportTool().execute(
      { source },
      {} as never
    );
    expect(result.status).toBe(ToolExecutionStatus.SUCCESS);
    expect(result.data).toEqual({ imported: 1, skipped: 0, total: 1 });
    const knowledgeDir = join(home, 'knowledge');
    const files = readdirSync(knowledgeDir).filter((f) => f.endsWith('.md'));
    expect(files).toHaveLength(1);
    expect(readFileSync(join(knowledgeDir, files[0]!), 'utf-8')).toContain(
      'UpperJson'
    );
  });
});
