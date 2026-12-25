/**
 * 摄取分类 sidecar 写入位置回归（P1-03）
 *
 * 约束：仅做分类抽取时不得在用户源文件旁写 `.locators.json`。
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { FileIngestionService } from '@openliri/knowledge/ingestion/FileIngestionService';

let tempHome: string;
let tempSource: string;
let previousOverride: string | null;

function buildTextPdf(text: string): Buffer {
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objs.length; i++) {
    offsets[i + 1] = pdf.length;
    pdf += `${i + 1} 0 obj\n${objs[i]}\nendobj\n`;
  }
  const xrefStart = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  tempHome = mkdtempSync(join(tmpdir(), 'kb-ingest-home-'));
  tempSource = mkdtempSync(join(tmpdir(), 'kb-ingest-src-'));
  setUserDataDirOverride(tempHome);
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  rmSync(tempHome, { recursive: true, force: true });
  rmSync(tempSource, { recursive: true, force: true });
});

describe('FileIngestionService 分类 sidecar 不写源目录', () => {
  it('分类抽取 PDF 后不在源文件旁生成 .locators.json', async () => {
    const pdfPath = join(tempSource, 'sample.pdf');
    writeFileSync(pdfPath, buildTextPdf('Hello Knowledge'));

    const ai = {
      generate: async () => ({ content: 'reference' }),
    } as unknown as ConstructorParameters<typeof FileIngestionService>[0];
    const service = new FileIngestionService(ai);

    const result = await service.ingestFile(pdfPath, 'manual');

    expect(result.success).toBe(true);
    expect(existsSync(`${pdfPath}.locators.json`)).toBe(false);
  });
});
