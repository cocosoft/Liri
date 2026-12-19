/**
 * 旧 Xlsx/XlsConverter 收敛回归（2026-12-19，Phase 1 OFF-17）：
 * 旧转换器必须与 infra 统一 XlsxExtractor 行为一致（公式/日期/宽列不丢）。
 */
import { describe, expect, it } from 'bun:test';
import * as XLSX from 'xlsx';
import { XlsxConverter } from '@openliri/tool-office/converter/converters/XlsxConverter';
import { XlsConverter } from '@openliri/tool-office/converter/converters/XlsConverter';

function buildBookBuffer(): Buffer {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ['名称', '金额'],
    ['A', 100],
  ]);
  ws['C2'] = { t: 'n', v: 200, f: 'SUM(B2:B2)' };
  ws['D2'] = { t: 'd', v: new Date('2026-12-19T08:30:00.000Z') };
  (ws as Record<string, unknown>)['!ref'] = 'A1:D2';
  XLSX.utils.book_append_sheet(wb, ws, '销售');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

describe('旧 Xlsx/XlsConverter 收敛到统一抽取实现', () => {
  it('XlsxConverter 保留 sheet 表格、公式与日期时间', async () => {
    const buffer = buildBookBuffer();
    const result = await new XlsxConverter().convert({
      fileInfo: {
        path: 'book.xlsx',
        extension: '.xlsx',
        mimeType:
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        size: buffer.length,
      },
      content: buffer,
    });
    expect(result.markdown).toContain('## 销售');
    expect(result.markdown).toContain('| 名称 | 金额 | 列3 | 列4 |');
    expect(result.markdown).toContain('=SUM(B2:B2)（缓存值: 200）');
    expect(result.markdown).toContain('2026-12-19T08:30:00.000Z');
  });

  it('XlsConverter 继承同一实现并保持自身元信息', async () => {
    const converter = new XlsConverter();
    expect(converter.name).toBe('xls');
    expect(converter.supportedExtensions).toEqual(['.xls']);
    const result = await converter.convert({
      fileInfo: {
        path: 'book.xls',
        extension: '.xls',
        mimeType: 'application/vnd.ms-excel',
        size: 0,
      },
      content: buildBookBuffer(),
    });
    expect(result.markdown).toContain('## 销售');
    expect(result.markdown).toContain('=SUM(B2:B2)（缓存值: 200）');
  });
});
