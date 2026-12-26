/**
 * Office 模板占位符填充（office:edit op=fill_template）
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
import * as XLSX from 'xlsx';
import { createOfficeEditTool } from '@openliri/office/doc/edit/OfficeEditTool';
import { extractDocument } from '@openliri/infra/media/doc/documentReadService';
import {
  buildZipArchive,
  ZipArchive,
} from '@openliri/infra/media/doc/zipArchive';
import {
  createNativeDocx,
  createNativePptx,
  createNativeXlsx,
} from '@openliri/tool-office';

function rewriteZipEntry(
  buffer: Buffer,
  targetName: string,
  replacement: Buffer
): Buffer {
  const zip = ZipArchive.open(buffer);
  return buildZipArchive(
    zip.names().map((name) => ({
      name,
      data: name === targetName ? replacement : zip.read(name),
    }))
  );
}

describe('office:edit fill_template 模板占位符填充', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-template-fill-'));
    outDir = join(dir, 'out');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function nativeTool() {
    return createOfficeEditTool({
      isAvailable: async () => false,
      resolveOutputDir: () => outDir,
    });
  }

  it('docx：填充标量/嵌套/数组占位符，并修复跨 run 拆散的占位符', async () => {
    const source = createNativeDocx(
      '文档模板',
      '# {{project.name}} 周报\n\n状态：{{status}}\n\n标签：{{tags}}',
      dir
    ).filePath;
    // 人为把 {{status}} 拆到 3 个 w:t run 中，验证跨 run 填充
    const zip = ZipArchive.open(readFileSync(source));
    const docXml = zip.readText('word/document.xml');
    expect(docXml).toContain('{{status}}');
    const splitXml = docXml.replace(
      '{{status}}',
      '{{</w:t></w:r><w:r><w:t xml:space="preserve">status</w:t></w:r><w:r><w:t xml:space="preserve">}}'
    );
    const templated = join(dir, '模板.docx');
    writeFileSync(
      templated,
      rewriteZipEntry(
        readFileSync(source),
        'word/document.xml',
        Buffer.from(splitXml, 'utf8')
      )
    );

    const tool = nativeTool();
    const result = await tool.execute(
      {
        file_path: templated,
        op: 'fill_template',
        props: {
          data: {
            project: { name: 'Liri' },
            status: '完成',
            tags: ['办公', 'PDF'],
          },
        },
        output_path: join(outDir, 'filled.docx'),
      },
      { sessionId: 'sess-fill-docx' } as never
    );
    expect(result.status).toBe('success');
    expect((result.data as { fallback?: string }).fallback).toBe(
      'native-ooxml'
    );
    const extracted = await extractDocument(join(outDir, 'filled.docx'));
    const text = extracted.markdown ?? extracted.text;
    expect(text).toContain('Liri 周报');
    expect(text).toContain('完成');
    expect(text).toContain('办公, PDF');
    expect(text).not.toContain('{{');
    expect(text).not.toContain('{{status}}');
  }, 30000);

  it('xlsx：填充单元格占位符并保留真实单元格', async () => {
    const source = createNativeXlsx(
      '表格模板',
      '| 项目 | 数值 |\n|---|---|\n| {{item}} | {{amount}} |',
      dir
    ).filePath;
    const tool = nativeTool();
    const result = await tool.execute(
      {
        file_path: source,
        op: 'fill_template',
        props: { data: { item: '销售额', amount: 12345 } },
        output_path: join(outDir, 'filled.xlsx'),
      },
      { sessionId: 'sess-fill-xlsx' } as never
    );
    expect(result.status).toBe('success');
    const wb = XLSX.read(readFileSync(join(outDir, 'filled.xlsx')), {
      type: 'buffer',
    });
    const sheet = wb.Sheets[wb.SheetNames[0]!]!;
    expect(sheet['A2']?.v).toBe('销售额');
    expect(String(sheet['B2']?.v)).toBe('12345');
  }, 30000);

  it('pptx：填充幻灯片标题与正文占位符', async () => {
    const source = createNativePptx(
      '演示模板',
      '# {{title}}\n- 负责人：{{owner}}',
      dir
    ).filePath;
    const tool = nativeTool();
    const result = await tool.execute(
      {
        file_path: source,
        op: 'fill_template',
        props: { data: { title: '季度复盘', owner: '张三' } },
        output_path: join(outDir, 'filled.pptx'),
      },
      { sessionId: 'sess-fill-pptx' } as never
    );
    expect(result.status).toBe('success');
    const zip = ZipArchive.open(readFileSync(join(outDir, 'filled.pptx')));
    const slideXml = zip.readText('ppt/slides/slide1.xml');
    expect(slideXml).toContain('季度复盘');
    expect(slideXml).toContain('张三');
    expect(slideXml).not.toContain('{{title}}');
    expect(slideXml).not.toContain('{{owner}}');
  }, 30000);

  it('strict：缺失占位符默认失败且不落盘；strict=false 保留占位符并成功', async () => {
    const source = createNativeDocx(
      '严格模板',
      '# {{title}}\n\n缺失：{{missing}}',
      dir
    ).filePath;
    const tool = nativeTool();
    const strictOut = join(outDir, 'strict.docx');
    const failed = await tool.execute(
      {
        file_path: source,
        op: 'fill_template',
        props: { data: { title: '标题' } },
        output_path: strictOut,
      },
      { sessionId: 'sess-fill-strict' } as never
    );
    expect(failed.status).toBe('failure');
    expect((failed.data as { failureKind: string }).failureKind).toBe(
      'tool_error'
    );
    expect(String(failed.errorOutput)).toContain('未提供数据的占位符');
    expect(existsSync(strictOut)).toBe(false);

    const looseOut = join(outDir, 'loose.docx');
    const loose = await tool.execute(
      {
        file_path: source,
        op: 'fill_template',
        props: { data: { title: '标题' }, strict: false },
        output_path: looseOut,
      },
      { sessionId: 'sess-fill-loose' } as never
    );
    expect(loose.status).toBe('success');
    const text = (await extractDocument(looseOut)).markdown ?? '';
    expect(text).toContain('标题');
    expect(text).toContain('{{missing}}');
  }, 30000);

  it('非法输入 / 无占位符 fail-closed；officecli 可用时仍走原生且不调用 runner', async () => {
    const noPlaceholder = createNativeDocx(
      '无占位符',
      '# 普通文档',
      dir
    ).filePath;
    const tool = nativeTool();
    const noResult = await tool.execute(
      {
        file_path: noPlaceholder,
        op: 'fill_template',
        props: { data: { title: 'x' } },
        output_path: join(outDir, 'no-placeholder.docx'),
      },
      { sessionId: 'sess-fill-noph' } as never
    );
    expect(noResult.status).toBe('failure');
    expect(String(noResult.errorOutput)).toContain('未找到 {{...}} 占位符');

    const missingData = await tool.execute(
      {
        file_path: noPlaceholder,
        op: 'fill_template',
        props: {},
        output_path: join(outDir, 'no-data.docx'),
      },
      { sessionId: 'sess-fill-nodata' } as never
    );
    expect(missingData.status).toBe('failure');
    expect(String(missingData.errorOutput)).toContain('props.data');

    const source = createNativeDocx('模板', '# {{title}}', dir).filePath;
    let runnerCalls = 0;
    const withCli = createOfficeEditTool({
      isAvailable: async () => true,
      runner: async () => {
        runnerCalls += 1;
        return { ok: false, error: '不应调用 officecli' };
      },
      resolveOutputDir: () => outDir,
    });
    const result = await withCli.execute(
      {
        file_path: source,
        op: 'fill_template',
        props: { data: { title: '原生填充' } },
        output_path: join(outDir, 'native-fill.docx'),
      },
      { sessionId: 'sess-fill-native' } as never
    );
    expect(result.status).toBe('success');
    expect(runnerCalls).toBe(0);
    const extracted = await extractDocument(join(outDir, 'native-fill.docx'));
    expect(extracted.markdown ?? extracted.text).toContain('原生填充');
  }, 30000);
});
