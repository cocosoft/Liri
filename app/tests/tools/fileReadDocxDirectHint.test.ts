// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * `file_read(.docx)` 成功后的「正文已直出」声明（2026-12-14）。
 *
 * 真机 `session_mxmvk5wz36185d0a62`：docx 曾因 `DocxConverter` 缺 `mammoth` 报
 * `转换失败`（真实原因被 `CONVERSION_FAILED` 抹掉）⇒ 模型把"写 python/zipfile 解析"
 * 固化成后续路径，触发 file_write + bash 串行审批。
 *
 * 修好转换器后，成功消息里必须**显式声明正文已直出**，避免同一会话继续沿用脚本绕行。
 * 合成 docx 由 `app/tests/fixtures/zipBuilder.ts` 现场拼（仓库不提交二进制样本）。
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as XLSX from 'xlsx';

import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { FileReadTool } from '@openliri/tool-workspace';
import { buildZip } from '../fixtures/zipBuilder';

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;

const RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

const DOCUMENT = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body><w:p><w:r><w:t>县级供电局管理体系落地研究</w:t></w:r></w:p></w:body>
</w:document>`;

/** 拼一份最小可用 docx（mammoth 只依赖 [Content_Types].xml + _rels + document.xml） */
function writeSyntheticDocx(path: string): void {
  writeFileSync(
    path,
    buildZip([
      { name: '[Content_Types].xml', data: Buffer.from(CONTENT_TYPES) },
      { name: '_rels/.rels', data: Buffer.from(RELS) },
      { name: 'word/document.xml', data: Buffer.from(DOCUMENT) },
    ])
  );
}

describe('file_read · docx 成功提示', () => {
  it('成功转换 ⇒ 正文可读，且载荷末尾声明「无需再写解析脚本」', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'docx-direct-'));
    try {
      const path = join(dir, '论文.docx');
      writeSyntheticDocx(path);

      const result = await new FileReadTool().execute(
        { file_path: path },
        {} as unknown as ToolUseContext
      );

      expect((result as { success?: boolean }).success).not.toBe(false);
      const payload = String((result as { output?: unknown }).output);
      expect(payload).toContain('县级供电局管理体系落地研究');
      // 必须随载荷返回：chat 侧模型消息只取 data/error，newMessages 不进模型上下文
      expect(payload).toContain('正文已直出');
      expect(payload).toContain('无需再写 python');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('offset/limit 分段读取不重复追加（避免污染正文）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'docx-direct-seg-'));
    try {
      const path = join(dir, '论文.docx');
      writeSyntheticDocx(path);

      const result = await new FileReadTool().execute(
        { file_path: path, offset: 1, limit: 1 },
        {} as unknown as ToolUseContext
      );

      expect((result as { success?: boolean }).success).not.toBe(false);
      expect(String((result as { output?: unknown }).output)).not.toContain(
        '正文已直出'
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('非 docx 的 OOXML（xlsx）也声明直出，但格式标签不误写成 docx', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'docx-direct-none-'));
    try {
      const path = join(dir, 'table.xlsx');
      // 2026-12-14：xlsx 转换器此前同样因未声明依赖而报「缺 xlsx」（与 mammoth 同源缺陷），
      // 这里用 SheetJS 现场生成真实工作簿。
      // 2026-12-18（T-03）：直出声明推广到全部进程内直出的文档格式（docx/xlsx/pptx/ofd），
      // 此处守住"格式标签按真实格式标注，不误写成 docx"。
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(
        wb,
        XLSX.utils.aoa_to_sheet([
          ['期刊', '风险'],
          ['奥秘', '高'],
        ]),
        'Sheet1'
      );
      writeFileSync(path, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));

      const result = await new FileReadTool().execute(
        { file_path: path },
        {} as unknown as ToolUseContext
      );

      expect((result as { success?: boolean }).success).not.toBe(false);
      const payload = String((result as { output?: unknown }).output);
      expect(payload).toContain('奥秘');
      expect(payload).toContain('正文已直出（xlsx → Markdown）');
      expect(payload).not.toContain('docx → Markdown');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
