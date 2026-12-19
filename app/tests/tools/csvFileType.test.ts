/**
 * Phase 1 读取/转换修复回归（OFF-08 / OFF-16）：
 * - CsvConverter：引号内逗号/换行、双引号转义、CRLF/BOM、Markdown 转义 `|`；
 * - FileTypeDetector：OOXML 魔数识别 `word/document.xml` 并保留 path/size、.xls/.ppt mime。
 */
import { describe, expect, it } from 'bun:test';
import { CsvConverter } from '@openliri/tool-office';
import { FileTypeDetector } from '@openliri/tool-office';
import { buildZip } from '../fixtures/zipBuilder';

describe('CsvConverter 修复', () => {
  const csv = new CsvConverter();
  const info = {
    path: 'table.csv',
    extension: '.csv',
    mimeType: 'text/csv',
    size: 0,
  };

  it('正确解析 BOM、CRLF、引号内逗号/换行/转义引号，并转义 Markdown 管道符', async () => {
    const content =
      '\uFEFF名称,备注,值\r\n' +
      '"甲,乙","第一行\n第二行 | 管道",1\r\n' +
      '丙,"含 ""引号""",2\r\n';
    const result = await csv.convert({
      fileInfo: { ...info, size: Buffer.byteLength(content) },
      content,
    });
    const lines = result.markdown.split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain('| 名称');
    expect(lines[0]).toContain('备注');
    expect(
      lines.every((line) => line.startsWith('| ') && line.endsWith(' |'))
    ).toBe(true);
    expect(result.markdown).toContain('甲,乙');
    expect(result.markdown).toContain('第一行<br>第二行 \\| 管道');
    expect(result.markdown).toContain('含 "引号"');
    // 单元格内不应出现裸换行破坏表格
    expect(result.markdown).not.toContain('名称,备注');
  });

  it('空内容返回 *空表格*', async () => {
    const result = await csv.convert({
      fileInfo: { ...info, size: 0 },
      content: '\r\n',
    });
    expect(result.markdown).toBe('*空表格*');
  });

  it('TSV 按扩展名使用 Tab 分隔', async () => {
    const result = await csv.convert({
      fileInfo: {
        ...info,
        path: 'table.tsv',
        extension: '.tsv',
        mimeType: 'text/tab-separated-values',
      },
      content: 'a\tb\n1\t2',
    });
    expect(result.markdown).toContain('| a');
    expect(result.markdown).toContain('| 1');
    expect(result.markdown).toContain('| 2');
  });
});

describe('FileTypeDetector 修复', () => {
  it('改名后的 docx 通过 word/document.xml 识别为 docx，并保留 path/size', async () => {
    const zip = buildZip([
      {
        name: 'word/document.xml',
        data: Buffer.from('<w:document><w:body/></w:document>'),
      },
    ]);
    const info = await new FileTypeDetector().detectWithContent(
      'renamed.bin',
      zip
    );
    expect(info.extension).toBe('.docx');
    expect(info.mimeType).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    );
    expect(info.path).toBe('renamed.bin');
    expect(info.size).toBe(zip.length);
  });

  it('魔数识别（PDF）保留 path/size；扩展名表识别 .xls/.ppt', async () => {
    const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(32)]);
    const info = await new FileTypeDetector().detectWithContent('noext', pdf);
    expect(info.extension).toBe('.pdf');
    expect(info.path).toBe('noext');
    expect(info.size).toBe(pdf.length);

    const detector = new FileTypeDetector();
    expect(detector.detect('a.xls', 1).mimeType).toBe(
      'application/vnd.ms-excel'
    );
    expect(detector.detect('a.ppt', 1).mimeType).toBe(
      'application/vnd.ms-powerpoint'
    );
  });
});
