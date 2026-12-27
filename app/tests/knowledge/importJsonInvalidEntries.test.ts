/**
 * Issue #326：JSON 导入遇到非法元素应跳过而不是整批失败。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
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
  home = mkdtempSync(join(tmpdir(), 'kb-import-json-invalid-'));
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

describe('KnowledgeImportTool JSON 非法元素', () => {
  it('跳过 null/非对象/缺字段元素并继续导入有效文档', async () => {
    const source = join(home, 'docs.json');
    writeFileSync(
      source,
      JSON.stringify([null, 'bad', 123, { title: 'Ok', content: 'body' }]),
      'utf-8'
    );
    const result = await new KnowledgeImportTool().execute(
      { source, format: 'json' },
      {} as never
    );

    expect(result.status).toBe(ToolExecutionStatus.SUCCESS);
    expect(result.data).toMatchObject({ imported: 1, skipped: 3, total: 4 });
    const target = join(home, 'knowledge', 'Ok.md');
    expect(existsSync(target)).toBe(true);
    expect(readFileSync(target, 'utf-8')).toContain('body');
  });
});
