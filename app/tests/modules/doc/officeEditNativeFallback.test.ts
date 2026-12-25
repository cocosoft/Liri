/**
 * 阶段 4（2026-12-25）：officecli 不可用时的 OOXML 原生局部编辑回退
 * 覆盖：docx /body/p[N] 文本替换、xlsx /<sheet>/<cell> 单元格替换、overwrite 历史/撤销、
 * 以及不支持的操作/路径仍如实返回 env_unavailable / tool_error（不伪造成功）。
 */
import { describe, expect, it, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as XLSX from 'xlsx';
import { createOfficeEditTool } from '@openliri/office/doc/edit/OfficeEditTool';
import { ExecutionGuardian } from '@openliri/office/doc/execution/ExecutionGuardian';
import {
  readHistoryManifest,
  resolveOfficeHistoryRoot,
} from '@openliri/office/doc/execution/OfficeHistoryStore';
import { extractDocument } from '@openliri/infra/media/doc/documentReadService';
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import {
  createNativeDocx,
  createNativePptx,
  createNativeXlsx,
} from '@openliri/tool-office';

describe('office:edit 原生 OOXML 回退（officecli 不可用）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-native-edit-'));
    outDir = join(dir, 'out');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('docx：/body/p[N] 文本替换（另存副本）；原文件不变且差异摘要为文本级', async () => {
    const source = createNativeDocx(
      '原生文档',
      '# 标题\n\n原始正文',
      dir
    ).filePath;
    const before = readFileSync(source);
    const tool = createOfficeEditTool({
      isAvailable: async () => false,
      resolveOutputDir: () => outDir,
    });
    const r = await tool.execute(
      {
        file_path: source,
        op: 'set',
        path: '/body/p[2]',
        props: { text: '原生替换文本' },
      },
      { sessionId: 'sess-native-docx' } as never
    );
    expect(r.status).toBe('success');
    const data = r.data as {
      fallback?: string;
      file: string;
      saveMode: string;
      changeSummary?: { mode: string; changed: boolean };
    };
    expect(data.fallback).toBe('native-ooxml');
    expect(data.saveMode).toBe('copy');
    expect(data.file).toBe(join(outDir, '原生文档-edited.docx'));
    expect(existsSync(data.file)).toBe(true);
    expect(readFileSync(source).equals(before)).toBe(true);
    const extracted = await extractDocument(data.file);
    expect(extracted.markdown ?? extracted.text).toContain('原生替换文本');
    expect(extracted.markdown ?? extracted.text).not.toContain('原始正文');
    expect(data.changeSummary?.mode).toBe('text');
    expect(data.changeSummary?.changed).toBe(true);
    expect(String(r.output)).toContain('原生 OOXML 回退');
  }, 30000);

  it('xlsx：/<工作表名>/<单元格> 数值替换（保留其他单元格与公式）', async () => {
    const source = createNativeXlsx(
      'Data',
      '| 项目 | 数值 |\n|---|---|\n| A | 1 |\n| 合计 | =SUM(B2:B2) |',
      dir
    ).filePath;
    const before = readFileSync(source);
    const tool = createOfficeEditTool({
      isAvailable: async () => false,
      resolveOutputDir: () => outDir,
    });
    const r = await tool.execute(
      {
        file_path: source,
        op: 'set',
        path: '/Data/B2',
        props: { value: 99 },
      },
      { sessionId: 'sess-native-xlsx' } as never
    );
    expect(r.status).toBe('success');
    const data = r.data as { fallback?: string; file: string };
    expect(data.fallback).toBe('native-ooxml');
    expect(data.file).toBe(join(outDir, 'Data-edited.xlsx'));
    expect(readFileSync(source).equals(before)).toBe(true);

    const wb = XLSX.read(readFileSync(data.file), {
      type: 'buffer',
      cellFormula: true,
    });
    const sheet = wb.Sheets[wb.SheetNames[0]!]!;
    expect(sheet['B2']?.v).toBe(99);
    expect(String(sheet['B3']?.f ?? '')).toContain('SUM(B2:B2)');

    // 字符串值写为 inlineStr（可被 XLSX 正确读回）
    const tool2 = createOfficeEditTool({
      isAvailable: async () => false,
      resolveOutputDir: () => outDir,
    });
    const r2 = await tool2.execute(
      {
        file_path: source,
        op: 'set',
        path: '/Data/A2',
        props: { text: '原生文本' },
        output_path: join(outDir, 'Data-text.xlsx'),
      },
      { sessionId: 'sess-native-xlsx-2' } as never
    );
    expect(r2.status).toBe('success');
    const wb2 = XLSX.read(readFileSync(join(outDir, 'Data-text.xlsx')), {
      type: 'buffer',
    });
    expect(wb2.Sheets[wb2.SheetNames[0]!]?.['A2']?.v).toBe('原生文本');
  }, 30000);

  it('docx overwrite：原生覆盖原文件 + 历史备份可撤销', async () => {
    const source = createNativeDocx(
      '原生覆盖',
      '# 标题\n\n原始正文',
      dir
    ).filePath;
    const before = readFileSync(source);
    const tool = createOfficeEditTool({
      isAvailable: async () => false,
      resolveOutputDir: () => outDir,
    });
    const ctx = {
      sessionId: 'sess-native-overwrite',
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
      fallback?: string;
      overwritten: boolean;
      file: string;
    };
    expect(data.fallback).toBe('native-ooxml');
    expect(data.overwritten).toBe(true);
    expect(data.file).toBe(source);
    expect(readFileSync(source).equals(before)).toBe(false);
    const extracted = await extractDocument(source);
    expect(extracted.markdown ?? extracted.text).toContain('覆盖后的段落');

    const historyRoot = resolveOfficeHistoryRoot(outDir);
    const manifest = readHistoryManifest(historyRoot, 'sess-native-overwrite');
    expect(manifest.entries).toHaveLength(1);
    await new ExecutionGuardian().undo(source, { historyRoot });
    expect(readFileSync(source).equals(before)).toBe(true);
  }, 30000);

  it('pptx：/slide[N]/shape[M] 文本替换（另存副本，保留其余形状）', async () => {
    const source = createNativePptx('演示', '# 第一页\n- 要点', dir).filePath;
    const before = readFileSync(source);
    const tool = createOfficeEditTool({
      isAvailable: async () => false,
      resolveOutputDir: () => outDir,
    });
    const r = await tool.execute(
      {
        file_path: source,
        op: 'set',
        path: '/slide[1]/shape[1]',
        props: { text: '新标题' },
      },
      { sessionId: 'sess-native-pptx-set' } as never
    );
    expect(r.status).toBe('success');
    const data = r.data as {
      fallback?: string;
      file: string;
      saveMode: string;
      changeSummary?: { mode: string; changed: boolean };
    };
    expect(data.fallback).toBe('native-ooxml');
    expect(data.saveMode).toBe('copy');
    expect(data.file).toBe(join(outDir, '演示-edited.pptx'));
    expect(readFileSync(source).equals(before)).toBe(true);

    const zip = ZipArchive.open(readFileSync(data.file));
    const slideXml = zip.readText('ppt/slides/slide1.xml');
    expect(slideXml).toContain('新标题');
    expect(slideXml).not.toContain('第一页');
    expect(slideXml).toContain('• 要点');
    expect(data.changeSummary?.mode).toBe('text');
    expect(data.changeSummary?.changed).toBe(true);
    expect(String(r.output)).toContain('原生 OOXML 回退');

    const missingShape = await tool.execute(
      {
        file_path: source,
        op: 'set',
        path: '/slide[1]/shape[9]',
        props: { text: 'x' },
        output_path: join(outDir, 'missing-shape.pptx'),
      },
      { sessionId: 'sess-native-pptx-missing' } as never
    );
    expect(missingShape.status).toBe('failure');
    expect((missingShape.data as { failureKind: string }).failureKind).toBe(
      'tool_error'
    );
    expect(String(missingShape.errorOutput)).toContain(
      '找不到形状 /slide[1]/shape[9]'
    );
    expect(existsSync(join(outDir, 'missing-shape.pptx'))).toBe(false);
  }, 30000);

  it('batch：set/add/remove 可逐条原生应用；含 move 等不支持命令如实 env_unavailable', async () => {
    const source = createNativeDocx('批量', '# 标题\n\n原始正文', dir).filePath;
    const before = readFileSync(source);
    const tool = createOfficeEditTool({
      isAvailable: async () => false,
      resolveOutputDir: () => outDir,
    });
    const r = await tool.execute(
      {
        file_path: source,
        op: 'batch',
        commands: [
          { command: 'set', path: '/body/p[1]', props: { text: '批量标题' } },
          { command: 'set', path: '/body/p[2]', props: { text: '批量正文' } },
        ],
      },
      { sessionId: 'sess-native-batch' } as never
    );
    expect(r.status).toBe('success');
    const data = r.data as { fallback?: string; file: string };
    expect(data.fallback).toBe('native-ooxml');
    expect(data.file).toBe(join(outDir, '批量-edited.docx'));
    expect(readFileSync(source).equals(before)).toBe(true);
    const extracted = await extractDocument(data.file);
    expect(extracted.markdown ?? extracted.text).toContain('批量标题');
    expect(extracted.markdown ?? extracted.text).toContain('批量正文');
    expect(String(r.output)).toContain('原生 OOXML 回退');

    const unsupported = await tool.execute(
      {
        file_path: source,
        op: 'batch',
        commands: [
          { command: 'set', path: '/body/p[1]', props: { text: 'x' } },
          { command: 'move', path: '/body/p[1]', to: '/body/p[2]' },
        ],
      },
      { sessionId: 'sess-native-batch-bad' } as never
    );
    expect(unsupported.status).toBe('failure');
    expect((unsupported.data as { failureKind: string }).failureKind).toBe(
      'env_unavailable'
    );
    expect(String(unsupported.errorOutput)).toContain(
      '原生批量回退仅支持 command=set/add/remove'
    );

    const partialFail = await tool.execute(
      {
        file_path: source,
        op: 'batch',
        commands: [
          { command: 'set', path: '/body/p[1]', props: { text: '半成功' } },
          { command: 'set', path: '/body/p[99]', props: { text: '越界' } },
        ],
        output_path: join(outDir, 'batch-fail.docx'),
      },
      { sessionId: 'sess-native-batch-fail' } as never
    );
    expect(partialFail.status).toBe('failure');
    expect((partialFail.data as { failureKind: string }).failureKind).toBe(
      'tool_error'
    );
    expect(String(partialFail.errorOutput)).toContain('batch 第 2 条失败');
    expect(existsSync(join(outDir, 'batch-fail.docx'))).toBe(false);
  }, 30000);

  it('不支持的操作/格式/路径：仍如实返回 env_unavailable 或 tool_error', async () => {
    const pptxSource = createNativePptx(
      'deck',
      '# 第一页\n- 要点',
      dir
    ).filePath;
    const docxSource = createNativeDocx(
      '原生边界',
      '# 标题\n\n正文',
      dir
    ).filePath;
    const tool = createOfficeEditTool({
      isAvailable: async () => false,
      resolveOutputDir: () => outDir,
    });

    const pptx = await tool.execute(
      {
        file_path: pptxSource,
        op: 'set',
        path: '/slide[1]',
        props: { text: 'x' },
      },
      { sessionId: 'sess-native-pptx' } as never
    );
    expect(pptx.status).toBe('failure');
    expect((pptx.data as { failureKind: string }).failureKind).toBe(
      'env_unavailable'
    );
    expect(String(pptx.errorOutput)).toContain(
      'pptx 原生回退仅支持 /slide[N]/shape[M]'
    );

    const readonly = await tool.execute(
      { file_path: docxSource, op: 'validate' },
      { sessionId: 'sess-native-readonly' } as never
    );
    expect(readonly.status).toBe('failure');
    expect((readonly.data as { failureKind: string }).failureKind).toBe(
      'env_unavailable'
    );

    const missingPara = await tool.execute(
      {
        file_path: docxSource,
        op: 'set',
        path: '/body/p[99]',
        props: { text: 'x' },
      },
      { sessionId: 'sess-native-missing' } as never
    );
    expect(missingPara.status).toBe('failure');
    expect((missingPara.data as { failureKind: string }).failureKind).toBe(
      'tool_error'
    );
    expect(String(missingPara.errorOutput)).toContain('找不到段落 /body/p[99]');
    expect(existsSync(join(outDir, '原生边界-edited.docx'))).toBe(false);
  }, 30000);
});
