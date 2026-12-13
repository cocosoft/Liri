// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-13（方案C）：PDF 文本层结构 / 稀疏判定 / 字符预算 / 外传开关。
 *
 * 全部为纯逻辑断言（不依赖真实 PDF、不依赖 OCR 进程、不依赖云端）：
 * 真机行为由"参数与判据"决定，这里钉住判据本身。
 */
import { describe, expect, it } from 'bun:test';
import {
  buildPdfPageStructure,
  isSparseTextPage,
} from '@openliri/infra/media/pdf/PdfTextLayer';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import {
  applyCharBudget,
  createPdfExtractTool,
  renderPagesAsText,
  resolvePdfExtractMode,
  type PdfPageResult,
} from '@openliri/tool-media';

const PAGE_HEIGHT = 842; // A4 pt

function item(str: string, x: number, y: number, width: number, height = 12) {
  return { str, width, height, transform: [1, 0, 0, 1, x, y] };
}

function makePage(overrides: Partial<PdfPageResult>): PdfPageResult {
  return {
    pageNumber: 1,
    source: 'text',
    blocks: [],
    tables: [],
    charCount: 0,
    ...overrides,
  };
}

describe('buildPdfPageStructure：blocks / tables 结构', () => {
  it('3 行 × 2 列（列起点对齐、单元短）⇒ 识别为表格，且不再重复进 blocks', () => {
    const items = [
      item('名称', 50, 700, 30),
      item('数量', 300, 700, 30),
      item('甲', 50, 685, 20),
      item('10', 300, 685, 20),
      item('乙', 50, 670, 20),
      item('20', 300, 670, 20),
    ];
    const structure = buildPdfPageStructure(items, PAGE_HEIGHT);
    expect(structure.tables).toHaveLength(1);
    expect(structure.tables[0]!.rows).toEqual([
      ['名称', '数量'],
      ['甲', '10'],
      ['乙', '20'],
    ]);
    expect(structure.blocks).toHaveLength(0);
    expect(structure.charCount).toBeGreaterThan(0);
  });

  it('普通正文（列间隙小于阈值）⇒ 只有 blocks，不产表格', () => {
    const items = [
      item('这是一段连续正文', 50, 700, 120),
      item('继续同一行', 172, 700, 80),
      item('第二行正文', 50, 685, 90),
    ];
    const structure = buildPdfPageStructure(items, PAGE_HEIGHT);
    expect(structure.tables).toHaveLength(0);
    expect(structure.blocks).toHaveLength(2);
    expect(structure.blocks[0]!.text).toContain('这是一段连续正文');
    expect(structure.blocks[0]!.text).toContain('继续同一行');
  });

  it('双栏长正文（2 列但单元是整句）⇒ 不误判为表格', () => {
    const long = '这是一个很长的自然段句子用于模拟双栏排版的正文内容';
    const items = [
      item(long, 50, 700, 260),
      item(long, 400, 700, 260),
      item(long, 50, 685, 260),
      item(long, 400, 685, 260),
      item(long, 50, 670, 260),
      item(long, 400, 670, 260),
    ];
    const structure = buildPdfPageStructure(items, PAGE_HEIGHT);
    expect(structure.tables).toHaveLength(0);
    expect(structure.blocks).toHaveLength(3);
  });
});

describe('isSparseTextPage：auto 落 OCR 的判据', () => {
  it('正常 A4 正文页不稀疏', () => {
    expect(
      isSparseTextPage({
        charCount: 2000,
        width: 595,
        height: 842,
      })
    ).toBe(false);
  });

  it('只有标题/图注的页 ⇒ 稀疏（应落 OCR）', () => {
    expect(isSparseTextPage({ charCount: 10, width: 595, height: 842 })).toBe(
      true
    );
  });

  it('字符数为 0（扫描件）⇒ 稀疏', () => {
    expect(isSparseTextPage({ charCount: 0, width: 595, height: 842 })).toBe(
      true
    );
  });
});

describe('applyCharBudget：截断必须显式', () => {
  it('未超预算 ⇒ 原样返回', () => {
    const pages = [makePage({ pageNumber: 1, charCount: 5 })];
    expect(applyCharBudget(pages, 100)).toEqual({
      pages,
      truncated: false,
    });
  });

  it('超预算 ⇒ 截断所在页并给出 truncatedAtPage', () => {
    const pages = [
      makePage({
        pageNumber: 1,
        charCount: 10,
        blocks: [{ text: '0123456789', bbox: [0, 0, 1, 1] }],
      }),
      makePage({
        pageNumber: 2,
        charCount: 20,
        blocks: [{ text: 'abcdefghijklmnopqrst', bbox: [0, 0, 1, 1] }],
      }),
      makePage({ pageNumber: 3, charCount: 30 }),
    ];
    const result = applyCharBudget(pages, 15);
    expect(result.truncated).toBe(true);
    expect(result.truncatedAtPage).toBe(2);
    expect(result.pages).toHaveLength(2);
    expect(result.pages[1]!.truncated).toBe(true);
    expect(result.pages[1]!.blocks[0]!.text).toBe('abcde');
    expect(result.pages[1]!.charCount).toBe(5);
  });

  it('maxChars 非正数 ⇒ 不限额（不静默返回空）', () => {
    const pages = [makePage({ pageNumber: 1, charCount: 999 })];
    expect(applyCharBudget(pages, 0)).toEqual({
      pages,
      truncated: false,
    });
  });
});

describe('renderPagesAsText：表格转 Markdown', () => {
  it('表格输出表头/分隔/数据行', () => {
    const text = renderPagesAsText([
      makePage({
        pageNumber: 2,
        charCount: 4,
        tables: [
          {
            rows: [
              ['a', 'b'],
              ['1', '2'],
            ],
            bbox: [0, 0, 1, 1],
          },
        ],
      }),
    ]);
    expect(text).toContain('第 2 页');
    expect(text).toContain('| a | b |');
    expect(text).toContain('| --- | --- |');
    expect(text).toContain('| 1 | 2 |');
  });
});

describe('resolvePdfExtractMode：默认 auto、非法值拒绝', () => {
  it('缺省 ⇒ auto；大小写归一', () => {
    expect(resolvePdfExtractMode(undefined)).toBe('auto');
    expect(resolvePdfExtractMode('OCR')).toBe('ocr');
    expect(resolvePdfExtractMode('render')).toBe('render');
  });

  it('非法值 ⇒ null', () => {
    expect(resolvePdfExtractMode('magic')).toBeNull();
  });
});

describe('media_pdf_extract：云外传必须显式开关（合规）', () => {
  const context = {} as unknown as ToolUseContext;

  it('mode=vision 且未传 allowCloudUpload ⇒ 拒绝，且不触碰文件', async () => {
    const result = await createPdfExtractTool().execute(
      { input: 'C:/not/needed.pdf', mode: 'vision' },
      context
    );
    expect(result.status).toBe('failure');
    expect(result.metadata?.errorCode).toBe('MEDIA_CLOUD_UPLOAD_DENIED');
    expect(String(result.error)).toContain('allowCloudUpload=true');
  });

  it('illegal mode ⇒ 可行动错误', async () => {
    const result = await createPdfExtractTool().execute(
      { input: 'C:/x.pdf', mode: 'magic' },
      context
    );
    expect(result.status).toBe('failure');
    expect(String(result.error)).toContain('auto');
  });

  it('参数面向模型：mode 默认 auto、allowCloudUpload 默认 false', () => {
    const params = createPdfExtractTool().getInfo().params;
    const mode = params.find((p) => p.name === 'mode');
    const cloud = params.find((p) => p.name === 'allowCloudUpload');
    expect(mode?.enum).toEqual(['auto', 'text', 'ocr', 'vision', 'render']);
    expect(mode?.default).toBe('auto');
    expect(cloud?.default).toBe(false);
    expect(params.some((p) => p.name === 'pages')).toBe(true);
  });
});

describe('media_pdf_extract：风险声明（单一事实源）', () => {
  // 2026-12-13：默认档由治理表 `MEDIA_TOOL_GOVERNANCE` 声明 `read`，经
  // `runtimeToolMeta` → `runtimeToolRiskBridge` 注入权限层；实例**只声明例外**。
  // 「有效档位」的端到端断言见 `tests/tools/runtimeToolRiskBridge.test.ts`。
  const tool = createPdfExtractTool();

  it('本地模式不重复声明（undefined ⇒ 交回治理表 read）', () => {
    expect(tool.riskClassFor?.({})).toBeUndefined();
    expect(tool.riskClassFor?.({ mode: 'auto' })).toBeUndefined();
    expect(tool.riskClassFor?.({ mode: 'text' })).toBeUndefined();
    expect(tool.riskClassFor?.({ mode: 'ocr' })).toBeUndefined();
    expect(tool.riskClassFor?.({ mode: 'render' })).toBeUndefined();
  });

  it('vision 未开开关同样不升级 —— 该调用注定被拒，不能先发审批卡（INV-EC-A2）', () => {
    expect(tool.riskClassFor?.({ mode: 'vision' })).toBeUndefined();
  });

  it('allowCloudUpload=true ⇒ external（页面图外传，审批作第二道闸）', () => {
    expect(tool.riskClassFor?.({ allowCloudUpload: true })).toBe('external');
    expect(tool.riskClassFor?.({ mode: 'auto', allowCloudUpload: true })).toBe(
      'external'
    );
  });
});
