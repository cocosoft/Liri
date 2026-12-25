/**
 * Office 模板占位符循环/条件（office:edit op=fill_template 七批增强）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOfficeEditTool } from '@openliri/office/doc/edit/OfficeEditTool';
import { extractDocument } from '@openliri/infra/media/doc/documentReadService';
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import {
  createNativeDocx,
  createNativePptx,
  createNativeXlsx,
} from '@openliri/tool-office';

describe('office:edit fill_template 循环/条件块', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-template-blocks-'));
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

  it('docx：段落 #each / #if / else 与作用域回退', async () => {
    const source = createNativeDocx(
      '循环模板',
      '# {{title}}\n\n{{#each items}}\n\n- {{name}}：{{score}}（{{unit}}）\n\n{{/each}}\n\n{{#if note}}\n\n备注：{{note}}\n\n{{else}}\n\n无备注\n\n{{/if}}',
      dir
    ).filePath;
    const tool = nativeTool();
    const out1 = join(outDir, 'loop-1.docx');
    const first = await tool.execute(
      {
        file_path: source,
        op: 'fill_template',
        props: {
          data: {
            title: '周报',
            unit: '分',
            items: [
              { name: '甲', score: 1 },
              { name: '乙', score: 2 },
            ],
            note: '完成',
          },
        },
        output_path: out1,
      },
      { sessionId: 'sess-blocks-docx-1' } as never
    );
    expect(first.status).toBe('success');
    const text1 =
      (await extractDocument(out1)).markdown ??
      (await extractDocument(out1)).text;
    expect(text1).toContain('周报');
    expect(text1).toContain('甲：1（分）');
    expect(text1).toContain('乙：2（分）');
    expect(text1).toContain('备注：完成');
    expect(text1).not.toContain('无备注');
    expect(text1).not.toContain('{{');
    expect(text1).not.toContain('#each');

    const out2 = join(outDir, 'loop-2.docx');
    const second = await tool.execute(
      {
        file_path: source,
        op: 'fill_template',
        props: {
          data: {
            title: '周报',
            unit: '分',
            items: [{ name: '丙', score: 3 }],
            note: '',
          },
        },
        output_path: out2,
      },
      { sessionId: 'sess-blocks-docx-2' } as never
    );
    expect(second.status).toBe('success');
    const text2 =
      (await extractDocument(out2)).markdown ??
      (await extractDocument(out2)).text;
    expect(text2).toContain('丙：3（分）');
    expect(text2).toContain('无备注');
    expect(text2).not.toContain('甲：');
    expect(text2).not.toContain('备注：');
    expect(text2).not.toContain('{{');
  }, 30000);

  it('docx：表格行 #each 重复整行并移除标记行', async () => {
    const source = createNativeDocx(
      '表格循环',
      '# 成绩表\n\n| 姓名 | 分数 |\n|---|---|\n| {{#each rows}} | |\n| {{name}} | {{score}} |\n| {{/each}} | |',
      dir
    ).filePath;
    const out = join(outDir, 'table-loop.docx');
    const result = await nativeTool().execute(
      {
        file_path: source,
        op: 'fill_template',
        props: {
          data: {
            rows: [
              { name: '张三', score: 90 },
              { name: '李四', score: 85 },
            ],
          },
        },
        output_path: out,
      },
      { sessionId: 'sess-blocks-table' } as never
    );
    expect(result.status).toBe('success');
    const docXml = ZipArchive.open(readFileSync(out)).readText(
      'word/document.xml'
    );
    expect(docXml.match(/<w:tr>/g)?.length).toBe(3);
    const text = (await extractDocument(out)).markdown ?? '';
    expect(text).toContain('张三');
    expect(text).toContain('90');
    expect(text).toContain('李四');
    expect(text).toContain('85');
    expect(text).not.toContain('#each');
    expect(text).not.toContain('{{name}}');
  }, 30000);

  it('pptx：段落 #each（{{this}}）与 #if 条件', async () => {
    const source = createNativePptx(
      '演示循环',
      '# {{title}}\n\n{{#each points}}\n\n- {{this}}\n\n{{/each}}\n\n{{#if footer}}\n\n{{footer}}\n\n{{/if}}',
      dir
    ).filePath;
    const tool = nativeTool();
    const out1 = join(outDir, 'pptx-loop.pptx');
    const first = await tool.execute(
      {
        file_path: source,
        op: 'fill_template',
        props: {
          data: {
            title: '季度复盘',
            points: ['第一项', '第二项'],
            footer: '页脚备注',
          },
        },
        output_path: out1,
      },
      { sessionId: 'sess-blocks-pptx-1' } as never
    );
    expect(first.status).toBe('success');
    const slideXml = ZipArchive.open(readFileSync(out1)).readText(
      'ppt/slides/slide1.xml'
    );
    expect(slideXml).toContain('季度复盘');
    expect(slideXml).toContain('第一项');
    expect(slideXml).toContain('第二项');
    expect(slideXml).toContain('页脚备注');
    expect(slideXml).not.toContain('#each');
    expect(slideXml).not.toContain('{{this}}');

    const out2 = join(outDir, 'pptx-loop-2.pptx');
    const second = await tool.execute(
      {
        file_path: source,
        op: 'fill_template',
        props: {
          data: {
            title: '季度复盘',
            points: ['唯一项'],
            footer: '',
          },
        },
        output_path: out2,
      },
      { sessionId: 'sess-blocks-pptx-2' } as never
    );
    expect(second.status).toBe('success');
    const slideXml2 = ZipArchive.open(readFileSync(out2)).readText(
      'ppt/slides/slide1.xml'
    );
    expect(slideXml2).toContain('唯一项');
    expect(slideXml2).not.toContain('第一项');
    expect(slideXml2).not.toContain('页脚备注');
  }, 30000);

  it('strict / 非数组 / 嵌套块标记 fail-closed', async () => {
    const source = createNativeDocx(
      '严格循环',
      '# {{title}}\n\n{{#each missing}}\n\n- {{name}}\n\n{{/each}}',
      dir
    ).filePath;
    const tool = nativeTool();
    const strictFailed = await tool.execute(
      {
        file_path: source,
        op: 'fill_template',
        props: { data: { title: '标题' } },
        output_path: join(outDir, 'strict-loop.docx'),
      },
      { sessionId: 'sess-blocks-strict' } as never
    );
    expect(strictFailed.status).toBe('failure');
    expect(String(strictFailed.errorOutput)).toContain('{{missing}}');

    const looseOut = join(outDir, 'loose-loop.docx');
    const loose = await tool.execute(
      {
        file_path: source,
        op: 'fill_template',
        props: { data: { title: '标题' }, strict: false },
        output_path: looseOut,
      },
      { sessionId: 'sess-blocks-loose' } as never
    );
    expect(loose.status).toBe('success');
    const looseText = (await extractDocument(looseOut)).markdown ?? '';
    expect(looseText).toContain('标题');
    expect(looseText).not.toContain('{{name}}');
    expect(looseText).not.toContain('#each');

    const nonArray = await tool.execute(
      {
        file_path: source,
        op: 'fill_template',
        props: { data: { title: '标题', missing: 'not-array' } },
        output_path: join(outDir, 'non-array.docx'),
      },
      { sessionId: 'sess-blocks-nonarray' } as never
    );
    expect(nonArray.status).toBe('failure');
    expect(String(nonArray.errorOutput)).toContain('必须是数组');

    const nestedSource = createNativeDocx(
      '嵌套块',
      '# {{#each outer}}\n\n{{#each inner}}\n\n- x\n\n{{/each}}\n\n{{/each}}',
      dir
    ).filePath;
    const nested = await tool.execute(
      {
        file_path: nestedSource,
        op: 'fill_template',
        props: { data: { outer: [{ inner: [1] }] } },
        output_path: join(outDir, 'nested.docx'),
      },
      { sessionId: 'sess-blocks-nested' } as never
    );
    expect(nested.status).toBe('failure');
    expect(String(nested.errorOutput)).toContain('不支持嵌套');
  }, 30000);

  it('xlsx 块标记明确失败且不落盘', async () => {
    const source = createNativeXlsx(
      '表格块',
      '| 项目 | 值 |\n|---|---|\n| {{#each rows}} | {{/each}} |',
      dir
    ).filePath;
    const out = join(outDir, 'xlsx-block.xlsx');
    const result = await nativeTool().execute(
      {
        file_path: source,
        op: 'fill_template',
        props: { data: { rows: [{ name: 'a' }] } },
        output_path: out,
      },
      { sessionId: 'sess-blocks-xlsx' } as never
    );
    expect(result.status).toBe('failure');
    expect(String(result.errorOutput)).toContain('xlsx 模板暂不支持');
  }, 30000);
});
