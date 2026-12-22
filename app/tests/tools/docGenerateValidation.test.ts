/**
 * 生成后 OOXML 结构校验（对齐 dsh 生成后校验闭环）。
 * 覆盖：合法原生生成产物 valid=true；损坏容器 valid=false 且给出 blocking 归因。
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createNativeDocx,
  validateGeneratedOoxmlFile,
} from '@openliri/tool-office';

describe('validateGeneratedOoxmlFile（生成后结构校验）', () => {
  let dir = '';

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'docgen-validate-'));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('原生生成的 docx 结构校验通过且无阻塞/提示项', () => {
    const out = createNativeDocx(
      '校验样例',
      '# 标题\n\n正文内容\n\n| A | B |\n|---|---|\n| 1 | 2 |',
      dir
    );
    const check = validateGeneratedOoxmlFile(out.filePath, 'docx');
    expect(check).toEqual({ valid: true, blocking: [], advisory: [] });
  });

  it('损坏容器返回 valid=false 并给出 blocking 归因', () => {
    const badPath = join(dir, 'broken.docx');
    writeFileSync(badPath, 'not a zip package');
    const check = validateGeneratedOoxmlFile(badPath, 'docx');
    expect(check.valid).toBe(false);
    expect(check.blocking.length).toBeGreaterThan(0);
    expect(check.blocking.join('; ')).toContain('ZIP_INVALID');
  });
});
