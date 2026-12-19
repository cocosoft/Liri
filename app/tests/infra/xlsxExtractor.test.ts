/**
 * XlsxExtractor 读取保真回归（2026-12-19，Phase 1 OFF-07）。
 *
 * 覆盖：公式文本 + 缓存值/未缓存、数值类型、日期时间、空/短表头不丢列、多 sheet。
 */
import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as XLSX from 'xlsx';
import { XlsxExtractor } from '@openliri/infra/media/doc/XlsxExtractor';

describe('XlsxExtractor 读取保真', () => {
  let dir = '';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'xlsx-extractor-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('保留公式与缓存值、日期时间、短表头后的额外列与多 sheet', async () => {
    const wb = XLSX.utils.book_new();

    const ws1 = XLSX.utils.aoa_to_sheet([
      ['名称', '金额', '备注'],
      ['A', 100, ''],
      ['B', 200, '说明'],
    ]);
    // 有缓存值的公式
    ws1['D2'] = { t: 'n', v: 300, f: 'SUM(B2:B3)' };
    // 无缓存值的公式
    ws1['D3'] = { t: 'n', f: '1+1' };
    // 日期时间（保留完整时间与时区标记）
    ws1['E2'] = {
      t: 'd',
      v: new Date('2026-12-19T13:45:00.000Z'),
      z: 'yyyy-mm-dd hh:mm',
    };
    (ws1 as Record<string, unknown>)['!ref'] = 'A1:E3';

    // 首行为空 + 短表头 + 数据行多于表头列
    const ws2 = XLSX.utils.aoa_to_sheet([
      ['', '', ''],
      ['短表头', '值'],
      ['x', 'y', 'z'],
    ]);
    (ws2 as Record<string, unknown>)['!ref'] = 'A1:C3';

    XLSX.utils.book_append_sheet(wb, ws1, '销售');
    XLSX.utils.book_append_sheet(wb, ws2, '宽表');

    const filePath = join(dir, 'book.xlsx');
    writeFileSync(
      filePath,
      XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })
    );

    const doc = await new XlsxExtractor().extract(filePath);

    // 公式：保留公式文本与缓存值；无缓存明确标注
    expect(doc.text).toContain('=SUM(B2:B3)（缓存值: 300）');
    expect(doc.text).toContain('=1+1（未缓存）');
    // 数值与日期时间
    expect(doc.text).toContain('100');
    expect(doc.text).toContain('2026-12-19T13:45:00.000Z');
    // 空表头/短表头 + 数据列更多：不丢列，额外列生成「列3」
    expect(doc.text).toContain('短表头');
    expect(doc.text).toContain('列3: z');
    expect(doc.markdown).toContain('| 短表头 | 值 | 列3 |');
    expect(doc.markdown).toContain('| x | y | z |');
    // 多 sheet 均输出
    expect(doc.text).toContain('## 工作表：销售');
    expect(doc.text).toContain('## 工作表：宽表');
    expect(doc.markdown).toContain('## 销售');
    expect(doc.markdown).toContain('## 宽表');
  });

  it('只有首行空单元格但无任何数据：不崩、仍输出 sheet 标题', async () => {
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([['', '']]);
    XLSX.utils.book_append_sheet(wb, ws, 'Empty');
    const filePath = join(dir, 'empty.xlsx');
    writeFileSync(
      filePath,
      XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })
    );
    const doc = await new XlsxExtractor().extract(filePath);
    expect(doc.text).toContain('## 工作表：Empty');
    expect(doc.markdown).toContain('## Empty');
  });
});
