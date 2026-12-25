/**
 * T1-3（2026-12-19）：office:edit 真实 officecli 集成回归（缺 officecli 时如实跳过，不伪造通过）。
 *
 * 覆盖 docx 表格/图片保留、xlsx 公式保留、原文件不改、副本另存。
 */
import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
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
import { ExecutionGuardian } from '@openliri/office/doc/execution/ExecutionGuardian';
import {
  readHistoryManifest,
  resolveOfficeHistoryRoot,
} from '@openliri/office/doc/execution/OfficeHistoryStore';
import {
  createNativeDocx,
  createNativePptx,
  createNativeXlsx,
} from '@openliri/tool-office';
import { extractDocument } from '@openliri/infra/media/doc/documentReadService';
import { validateOoxmlBuffer } from '@openliri/infra/media/doc/officeOoxmlValidation';
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { resolveNativeBinary } from '@openliri/office/doc/detection/OfficeCLIDetector';

const PNG_1X1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nXQAAAAASUVORK5CYII=';
const CTX = {} as never;

const HAS_OFFICECLI = (() => {
  try {
    return resolveNativeBinary() !== null;
  } catch {
    // @ignore-catch — 探测失败按不可用处理（测试跳过）
    return false;
  }
})();

describe('office:edit 真实 officecli 集成（T1-3）', () => {
  let dir = '';

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-edit-real-'));
  });

  afterAll(() => {
    // Windows 下 officecli resident 退出可能滞后，清理失败不视为测试失败
    for (let i = 0; i < 5; i++) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        // @ignore-catch — 重试清理临时目录
      }
    }
  });

  it('docx：修改段落但保留表格/图片；原文件字节不变', async () => {
    if (!HAS_OFFICECLI) return;
    const png = join(dir, 'img.png');
    writeFileSync(png, Buffer.from(PNG_1X1, 'base64'));
    const source = createNativeDocx(
      'fixture-docx',
      `# 原始标题\n\n原始正文段落\n\n| 列A | 列B |\n|---|---|\n| 1 | 2 |\n\n![图](${png})`,
      dir
    ).filePath;
    const before = readFileSync(source);
    const tool = createOfficeEditTool({
      resolveOutputDir: () => join(dir, 'output'),
    });
    const r = await tool.execute(
      {
        file_path: source,
        op: 'set',
        path: '/body/p[2]',
        props: { text: '已修改段落' },
      },
      CTX
    );
    expect(r.status).toBe('success');
    const dest = (r.data as { filePath: string }).filePath;
    expect(readFileSync(source).equals(before)).toBe(true);

    const extracted = await extractDocument(dest);
    expect(extracted.markdown ?? extracted.text).toContain('已修改段落');
    expect(extracted.markdown ?? extracted.text).toContain('| 1 | 2 |');
    const validated = validateOoxmlBuffer(readFileSync(dest), {
      format: 'docx',
    });
    expect(validated.valid).toBe(true);
    expect(validated.stats.images ?? 0).toBeGreaterThan(0);
    expect(validated.stats.tables ?? 0).toBeGreaterThan(0);
  }, 30000);

  it('xlsx：修改数值单元格但公式仍为公式；原文件字节不变', async () => {
    if (!HAS_OFFICECLI) return;
    const source = createNativeXlsx(
      'Data',
      '| 项目 | 数值 |\n|---|---|\n| A | 1 |\n| 合计 | =SUM(B2:B2) |',
      dir
    ).filePath;
    const before = readFileSync(source);
    const tool = createOfficeEditTool({
      resolveOutputDir: () => join(dir, 'output'),
    });
    const r = await tool.execute(
      { file_path: source, op: 'set', path: '/Data/B2', props: { text: '5' } },
      CTX
    );
    expect(r.status).toBe('success');
    const dest = (r.data as { filePath: string }).filePath;
    expect(readFileSync(source).equals(before)).toBe(true);

    const wb = XLSX.read(readFileSync(dest), {
      type: 'buffer',
      cellFormula: true,
    });
    const sheet = wb.Sheets[wb.SheetNames[0]!]!;
    expect(String(sheet['B3']?.f ?? '')).toContain('SUM(B2:B2)');
    expect(String(sheet['B2']?.v)).toBe('5');
  }, 30000);

  it('pptx：修改首页文本但保留多页结构与第二页；原文件字节不变', async () => {
    if (!HAS_OFFICECLI) return;
    const source = createNativePptx(
      'deck-fixture',
      '# 第一页\n- 要点A\n\n---\n\n# 第二页\n- 要点B',
      dir
    ).filePath;
    const before = readFileSync(source);
    const tool = createOfficeEditTool({
      resolveOutputDir: () => join(dir, 'output'),
    });
    const got = await tool.execute(
      {
        file_path: source,
        op: 'get',
        path: '/slide[1]',
        output_path: join(dir, 'output', 'ppt-probe.pptx'),
        overwrite: true,
      },
      CTX
    );
    expect(got.status).toBe('success');
    const raw = String((got.data as { result?: string }).result ?? '');
    const parsed = JSON.parse(raw.slice(raw.indexOf('{'))) as {
      data?: {
        results?: Array<{ children?: Array<{ path?: string; text?: string }> }>;
      };
    };
    const child = parsed.data?.results?.[0]?.children?.find(
      (c) => c.path && String(c.text ?? '').includes('第一页')
    );
    expect(child?.path).toBeTruthy();

    const r = await tool.execute(
      {
        file_path: source,
        op: 'set',
        path: child!.path,
        props: { text: '新第一页' },
      },
      CTX
    );
    expect(r.status).toBe('success');
    const dest = (r.data as { filePath: string }).filePath;
    expect(readFileSync(source).equals(before)).toBe(true);

    const extracted = await extractDocument(dest);
    expect(extracted.pagesText).toHaveLength(2);
    expect(extracted.pagesText![0]).toContain('新第一页');
    expect(extracted.pagesText![1]).toContain('要点B');
  }, 30000);

  it('docx：help 查 schema；batch 添加批注/脚注/页眉页脚/样式/图表，原文件不变', async () => {
    if (!HAS_OFFICECLI) return;
    const source = createNativeDocx(
      'complex-docx',
      '# 标题\n\n段落一\n\n段落二',
      dir
    ).filePath;
    const before = readFileSync(source);
    const tool = createOfficeEditTool({
      resolveOutputDir: () => join(dir, 'output'),
    });

    const help = await tool.execute(
      { file_path: source, op: 'help', type: 'comment', verb: 'add' },
      CTX
    );
    expect(help.status).toBe('success');
    const helpResult = String((help.data as { result?: string }).result ?? '');
    expect(helpResult).toContain('"text"');
    expect(helpResult).toContain('"author"');

    const r = await tool.execute(
      {
        file_path: source,
        op: 'batch',
        commands: [
          {
            command: 'add',
            parent: '/body/p[2]',
            type: 'comment',
            props: { text: '审阅批注', author: 'Reviewer' },
          },
          {
            command: 'add',
            parent: '/body/p[3]',
            type: 'footnote',
            props: { text: '脚注内容' },
          },
          {
            command: 'add',
            parent: '/',
            type: 'header',
            props: { text: '页眉文字' },
          },
          {
            command: 'add',
            parent: '/',
            type: 'footer',
            props: { text: '页脚文字' },
          },
          {
            command: 'add',
            parent: '/styles',
            type: 'style',
            props: {
              id: 'MyAccent',
              name: 'My Accent',
              type: 'paragraph',
              bold: true,
            },
          },
          {
            command: 'add',
            parent: '/body/p[2]',
            type: 'chart',
            props: { chartType: 'column', data: '销量:10,20,30' },
          },
        ],
      },
      CTX
    );
    expect(r.status).toBe('success');
    const dest = (r.data as { filePath: string }).filePath;
    expect(readFileSync(source).equals(before)).toBe(true);

    const zip = ZipArchive.open(readFileSync(dest));
    const parts = zip.names();
    expect(parts).toContain('word/comments.xml');
    expect(parts).toContain('word/footnotes.xml');
    const headerPart = parts.find((n) => /^word\/header\d+\.xml$/.test(n));
    const footerPart = parts.find((n) => /^word\/footer\d+\.xml$/.test(n));
    const chartPart = parts.find((n) =>
      /^word\/charts\/chart\d+\.xml$/.test(n)
    );
    expect(headerPart).toBeTruthy();
    expect(footerPart).toBeTruthy();
    expect(chartPart).toBeTruthy();
    expect(zip.readText('word/comments.xml')).toContain('审阅批注');
    expect(zip.readText('word/footnotes.xml')).toContain('脚注内容');
    expect(zip.readText(headerPart!)).toContain('页眉文字');
    expect(zip.readText(footerPart!)).toContain('页脚文字');
    expect(zip.readText('word/styles.xml')).toContain('MyAccent');
    expect(zip.readText(chartPart!)).toContain('销量');
    expect(
      validateOoxmlBuffer(readFileSync(dest), { format: 'docx' }).valid
    ).toBe(true);
    const extracted = await extractDocument(dest);
    expect(extracted.markdown ?? extracted.text).toContain('段落一');

    // 保真：在含批注/脚注/图表/页眉页脚的副本上继续改标题，复杂元素须保留
    const r2 = await tool.execute(
      {
        file_path: dest,
        op: 'set',
        path: '/body/p[1]',
        props: { text: '标题已更新' },
        output_path: join(dir, 'output', 'complex-docx-2.docx'),
      },
      CTX
    );
    expect(r2.status).toBe('success');
    const dest2 = (r2.data as { filePath: string }).filePath;
    const zip2 = ZipArchive.open(readFileSync(dest2));
    expect(zip2.names()).toContain('word/comments.xml');
    expect(zip2.readText('word/comments.xml')).toContain('审阅批注');
    expect(zip2.readText('word/footnotes.xml')).toContain('脚注内容');
    expect(
      zip2.names().some((n) => /^word\/charts\/chart\d+\.xml$/.test(n))
    ).toBe(true);
    const extracted2 = await extractDocument(dest2);
    expect(extracted2.markdown ?? extracted2.text).toContain('标题已更新');
  }, 30000);

  it('pptx：batch 添加演讲者备注与图表，保留多页结构', async () => {
    if (!HAS_OFFICECLI) return;
    const source = createNativePptx(
      'complex-pptx',
      '# 第一页\n- 要点A\n\n---\n\n# 第二页\n- 要点B',
      dir
    ).filePath;
    const before = readFileSync(source);
    const tool = createOfficeEditTool({
      resolveOutputDir: () => join(dir, 'output'),
    });
    const r = await tool.execute(
      {
        file_path: source,
        op: 'batch',
        commands: [
          {
            command: 'add',
            parent: '/slide[1]',
            type: 'notes',
            props: { text: '演讲者备注一' },
          },
          {
            command: 'add',
            parent: '/slide[2]',
            type: 'chart',
            props: { chartType: 'column', data: '销量:10,20,30' },
          },
        ],
      },
      CTX
    );
    expect(r.status).toBe('success');
    const dest = (r.data as { filePath: string }).filePath;
    expect(readFileSync(source).equals(before)).toBe(true);

    const zip = ZipArchive.open(readFileSync(dest));
    const parts = zip.names();
    const notesPart = parts.find((n) =>
      /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(n)
    );
    const chartPart = parts.find((n) =>
      /^ppt\/slides\/charts\/chart\d+\.xml$/.test(n)
    );
    expect(notesPart).toBeTruthy();
    expect(chartPart).toBeTruthy();
    expect(zip.readText(notesPart!)).toContain('演讲者备注一');
    expect(zip.readText(chartPart!)).toContain('销量');
    const validated = validateOoxmlBuffer(readFileSync(dest), {
      format: 'pptx',
    });
    expect(validated.valid).toBe(true);
    expect(validated.stats.slides).toBe(2);
    expect(validated.stats.notes ?? 0).toBeGreaterThanOrEqual(1);

    // 保真：继续改首页文本后，演讲者备注与图表须保留
    const got = await tool.execute(
      {
        file_path: dest,
        op: 'get',
        path: '/slide[1]',
        output_path: join(dir, 'output', 'complex-pptx-probe.pptx'),
        overwrite: true,
      },
      CTX
    );
    expect(got.status).toBe('success');
    const raw = String((got.data as { result?: string }).result ?? '');
    const parsed = JSON.parse(raw.slice(raw.indexOf('{'))) as {
      data?: {
        results?: Array<{ children?: Array<{ path?: string; text?: string }> }>;
      };
    };
    const child = parsed.data?.results?.[0]?.children?.find(
      (c) => c.path && String(c.text ?? '').includes('第一页')
    );
    expect(child?.path).toBeTruthy();
    const r2 = await tool.execute(
      {
        file_path: dest,
        op: 'set',
        path: child!.path,
        props: { text: '第一页已更新' },
        output_path: join(dir, 'output', 'complex-pptx-2.pptx'),
      },
      CTX
    );
    expect(r2.status).toBe('success');
    const dest2 = (r2.data as { filePath: string }).filePath;
    const zip2 = ZipArchive.open(readFileSync(dest2));
    const notes2 = zip2
      .names()
      .find((n) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(n));
    expect(notes2).toBeTruthy();
    expect(zip2.readText(notes2!)).toContain('演讲者备注一');
    expect(
      zip2.names().some((n) => /^ppt\/slides\/charts\/chart\d+\.xml$/.test(n))
    ).toBe(true);
    const extracted2 = await extractDocument(dest2);
    expect(extracted2.pagesText).toHaveLength(2);
    expect(extracted2.pagesText![0]).toContain('第一页已更新');
  }, 30000);

  it('xlsx：batch 添加单元格批注与图表，数据与结构保留', async () => {
    if (!HAS_OFFICECLI) return;
    const source = createNativeXlsx(
      'ChartSheet',
      '| 项目 | 数值 |\n|---|---|\n| A | 10 |\n| B | 20 |',
      dir
    ).filePath;
    const before = readFileSync(source);
    const tool = createOfficeEditTool({
      resolveOutputDir: () => join(dir, 'output'),
    });
    const r = await tool.execute(
      {
        file_path: source,
        op: 'batch',
        commands: [
          {
            command: 'add',
            parent: '/ChartSheet',
            type: 'comment',
            props: { ref: 'B2', text: '单元格批注', author: 'Reviewer' },
          },
          {
            command: 'add',
            parent: '/ChartSheet',
            type: 'chart',
            props: { chartType: 'column', dataRange: 'ChartSheet!A2:B3' },
          },
        ],
      },
      CTX
    );
    expect(r.status).toBe('success');
    const dest = (r.data as { filePath: string }).filePath;
    expect(readFileSync(source).equals(before)).toBe(true);

    const zip = ZipArchive.open(readFileSync(dest));
    const parts = zip.names();
    const commentPart = parts.find((n) => /^xl\/comments\d+\.xml$/.test(n));
    const chartPart = parts.find((n) =>
      /^xl\/drawings\/charts\/chart\d+\.xml$/.test(n)
    );
    expect(commentPart).toBeTruthy();
    expect(chartPart).toBeTruthy();
    expect(zip.readText(commentPart!)).toContain('单元格批注');
    expect(
      validateOoxmlBuffer(readFileSync(dest), { format: 'xlsx' }).valid
    ).toBe(true);
    const wb = XLSX.read(readFileSync(dest), { type: 'buffer' });
    const sheet = wb.Sheets[wb.SheetNames[0]!]!;
    expect(String(sheet['B2']?.v)).toBe('10');
    expect(String(sheet['B3']?.v)).toBe('20');

    // 保真：继续改单元格值后，批注与图表须保留
    const r2 = await tool.execute(
      {
        file_path: dest,
        op: 'set',
        path: '/ChartSheet/B2',
        props: { text: '99' },
        output_path: join(dir, 'output', 'complex-xlsx-2.xlsx'),
      },
      CTX
    );
    expect(r2.status).toBe('success');
    const dest2 = (r2.data as { filePath: string }).filePath;
    const zip2 = ZipArchive.open(readFileSync(dest2));
    const comment2 = zip2.names().find((n) => /^xl\/comments\d+\.xml$/.test(n));
    expect(comment2).toBeTruthy();
    expect(zip2.readText(comment2!)).toContain('单元格批注');
    expect(
      zip2.names().some((n) => /^xl\/drawings\/charts\/chart\d+\.xml$/.test(n))
    ).toBe(true);
    const wb2 = XLSX.read(readFileSync(dest2), { type: 'buffer' });
    const sheet2 = wb2.Sheets[wb2.SheetNames[0]!]!;
    expect(String(sheet2['B2']?.v)).toBe('99');
  }, 30000);

  it('失败时透传 officecli 具体错误原因（OFF-23，不出现空错误）', async () => {
    if (!HAS_OFFICECLI) return;
    const source = createNativeXlsx(
      'BadChart',
      '| 项目 | 数值 |\n|---|---|\n| A | 10 |',
      dir
    ).filePath;
    const tool = createOfficeEditTool({
      resolveOutputDir: () => join(dir, 'output'),
    });
    const r = await tool.execute(
      {
        file_path: source,
        op: 'add',
        parent: '/BadChart',
        type: 'chart',
        props: { chartType: 'column', dataRange: 'BadChart!B2:B2' },
        output_path: join(dir, 'output', 'bad-chart.xlsx'),
        overwrite: true,
      },
      CTX
    );
    expect(r.status).toBe('failure');
    const errText = String(r.errorOutput ?? '');
    expect(errText).toContain('dataRange');
    expect(errText).not.toMatch(/add 失败：\s*$/);
  }, 30000);

  it('只读 op：直接读源文件，不生成副本且源文件字节不变', async () => {
    if (!HAS_OFFICECLI) return;
    const source = createNativeDocx(
      'readonly-docx',
      '# 标题\n\n正文',
      dir
    ).filePath;
    const before = readFileSync(source);
    const probe = join(dir, 'output', 'readonly-probe.docx');
    const tool = createOfficeEditTool({
      resolveOutputDir: () => join(dir, 'output'),
    });
    const r = await tool.execute(
      { file_path: source, op: 'validate', output_path: probe },
      CTX
    );
    expect(r.status).toBe('success');
    expect((r.data as { filePath: string }).filePath).toBe(source);
    expect(existsSync(probe)).toBe(false);
    // 只读 + close 不得回写源文件
    expect(readFileSync(source).equals(before)).toBe(true);
  }, 30000);

  it('overwrite（真实 officecli）：原子覆盖原文件、记录历史并可撤销恢复', async () => {
    if (!HAS_OFFICECLI) return;
    const outputDir = join(dir, 'output');
    const source = createNativeDocx(
      'overwrite-docx',
      '# 原标题\n\n正文段落',
      dir
    ).filePath;
    const before = readFileSync(source);
    const tool = createOfficeEditTool({
      resolveOutputDir: () => outputDir,
    });
    const ctx = {
      sessionId: 'real-overwrite',
      toolUseId: 'tu-real-overwrite',
      options: { cwd: dir },
      policyContext: { autoApproved: true },
    } as never;
    const r = await tool.execute(
      {
        file_path: source,
        op: 'set',
        path: '/body/p[2]',
        props: { text: '覆盖后的段落' },
        save_mode: 'overwrite',
      },
      ctx
    );
    expect(r.status).toBe('success');
    const data = r.data as {
      saveMode: string;
      overwritten: boolean;
      file: string;
      changeSummary?: { mode: string };
      diffRef?: string;
    };
    expect(data.saveMode).toBe('overwrite');
    expect(data.overwritten).toBe(true);
    expect(data.file).toBe(source);
    expect(data.changeSummary?.mode).toBe('text');
    expect(data.diffRef).toBeTruthy();
    expect(readFileSync(source).equals(before)).toBe(false);

    const extracted = await extractDocument(source);
    expect(extracted.markdown ?? extracted.text).toContain('覆盖后的段落');

    const historyRoot = resolveOfficeHistoryRoot(outputDir);
    const manifest = readHistoryManifest(historyRoot, 'real-overwrite');
    expect(manifest.entries).toHaveLength(1);
    expect(manifest.entries[0]!.beforeSha256).toBeTruthy();
    expect(manifest.entries[0]!.afterSha256).toBeTruthy();

    const undo = await new ExecutionGuardian().undo(source, { historyRoot });
    expect(undo.historyEntryId).toBe(manifest.entries[0]!.id);
    expect(readFileSync(source).equals(before)).toBe(true);
    expect(
      readHistoryManifest(historyRoot, 'real-overwrite').entries
    ).toHaveLength(0);
  }, 60000);
});
