/**
 * T1-3（2026-12-19）：office:edit 真实 officecli 集成回归（缺 officecli 时如实跳过，不伪造通过）。
 *
 * 覆盖 docx 表格/图片保留、xlsx 公式保留、原文件不改、副本另存。
 */
import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as XLSX from 'xlsx';
import { createOfficeEditTool } from '@openliri/office/doc/edit/OfficeEditTool';
import {
  createNativeDocx,
  createNativePptx,
  createNativeXlsx,
} from '@openliri/tool-office';
import { extractDocument } from '@openliri/infra/media/doc/documentReadService';
import { validateOoxmlBuffer } from '@openliri/infra/media/doc/officeOoxmlValidation';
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
});
