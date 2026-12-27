/**
 * Issue #1425：FileIngestionService 拒绝 .meta.json/.locators.json 命名源文件。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { FileIngestionService } from '@openliri/knowledge/ingestion/FileIngestionService';
import { isRawCompanionFile } from '@openliri/knowledge/ingestion/ingestionRules';

let home: string;
let srcDir: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-ingest-companion-home-'));
  srcDir = mkdtempSync(join(tmpdir(), 'kb-ingest-companion-src-'));
  setUserDataDirOverride(home);
  mkdirSync(srcDir, { recursive: true });
  writeFileSync(join(srcDir, 'data.meta.json'), '{"a":1}', 'utf-8');
  writeFileSync(join(srcDir, 'normal.json'), '{"ok":true}', 'utf-8');
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  for (const dir of [home, srcDir]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 临时目录句柄释放滞后时交给系统清理
    }
  }
});

describe('摄取伴侣文件名守卫', () => {
  it('拒绝 .meta.json 源文件；正常 json 摄取不回归', async () => {
    const svc = new FileIngestionService();
    const rawDir = join(home, 'knowledge', 'raw');
    const r1 = await svc.ingestFile(join(srcDir, 'data.meta.json'), 'manual', {
      skipClassification: true,
    });
    expect(r1.success).toBe(false);
    expect(r1.action).toBe('skipped');
    expect(existsSync(join(rawDir, 'data.meta.json'))).toBe(false);
    expect(existsSync(join(rawDir, 'data.meta.json.meta.json'))).toBe(false);

    const r2 = await svc.ingestFile(join(srcDir, 'normal.json'), 'manual', {
      skipClassification: true,
    });
    expect(r2.success).toBe(true);
    expect(r2.action).toBe('created');
    expect(existsSync(join(rawDir, 'normal.json'))).toBe(true);
    expect(isRawCompanionFile('normal.json')).toBe(false);
  });
});
