import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { getPdfPageCount } from '@openliri/infra/media/doc/pdfPageOperations';
import {
  OfficeEditSessionService,
  OfficeEditSessionError,
} from '@openliri/office-doc/edit/OfficeEditSessionService';
import { PDFTool } from '@openliri/tool-office/PDFTool';
import { extractDocument } from '@openliri/infra/media/doc/documentReadService';

function buildPdf(pageCount: number): Buffer {
  const bodies: Record<number, string> = {};
  const pageIds: number[] = [];
  const stream = '0 0 1 rg 20 20 100 100 re f';
  for (let i = 0; i < pageCount; i++) {
    const pageId = 3 + i * 2;
    const contentId = pageId + 1;
    pageIds.push(pageId);
    bodies[pageId] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 500] /Contents ${contentId} 0 R >>`;
    bodies[contentId] =
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  }
  bodies[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  bodies[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageCount} >>`;
  const totalObjs = 2 + pageCount * 2;
  let pdf = '%PDF-1.4\n';
  const offsets = new Array<number>(totalObjs + 1).fill(0);
  for (let n = 1; n <= totalObjs; n++) {
    offsets[n] = pdf.length;
    pdf += `${n} 0 obj\n${bodies[n]}\nendobj\n`;
  }
  const xrefStart = pdf.length;
  pdf += `xref\n0 ${totalObjs + 1}\n0000000000 65535 f \n`;
  for (let n = 1; n <= totalObjs; n++) {
    pdf += `${String(offsets[n]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${totalObjs + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

async function makePdf(path: string, pages = 2): Promise<void> {
  writeFileSync(path, buildPdf(pages));
}

describe('PDF 共享草稿会话（Phase 2）', () => {
  let dir = '';
  let outDir = '';
  let source = '';
  let service: OfficeEditSessionService;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'office-pdf-session-'));
    outDir = join(dir, 'out');
    mkdirSync(outDir, { recursive: true });
    source = join(outDir, 'demo.pdf');
    await makePdf(source, 2);
    let tick = 1000;
    service = new OfficeEditSessionService({
      resolveOutputDir: () => outDir,
      now: () => tick++,
      idFactory: () => 'pdf-sess-1',
    });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('页面操作 + 叠加编辑统一写入 PDF 草稿，支持 undo/redo/commit', async () => {
    const before = readFileSync(source);
    const session = await service.create(source);
    expect(session.format).toBe('pdf');
    expect(session.draftRelativePath).toBe(
      '.office-drafts/pdf-sess-1/demo.pdf'
    );

    const rotate = await service.applyOperation('pdf-sess-1', {
      origin: 'user',
      operation: { action: 'rotate', pages: 'all', rotation: 90 },
      expectedRevision: 0,
    });
    expect(rotate.applied).toBe(true);
    expect(rotate.revision).toBe(1);
    expect(rotate.reference).toContain('#pdf:page=1');
    expect(readFileSync(source).equals(before)).toBe(true);

    const watermark = await service.applyOperation('pdf-sess-1', {
      origin: 'ai',
      operation: {
        action: 'watermark',
        text: 'DRAFT',
        pages: '1',
        opacity: 0.2,
      },
      expectedRevision: 1,
    });
    expect(watermark.revision).toBe(2);

    const pageNumbers = await service.applyOperation('pdf-sess-1', {
      origin: 'user',
      operation: {
        action: 'page_numbers',
        format: '{page}/{total}',
        position: 'bottom-center',
      },
      expectedRevision: 2,
    });
    expect(pageNumbers.revision).toBe(3);

    const textOverlay = await service.applyOperation('pdf-sess-1', {
      origin: 'ai',
      operation: {
        action: 'text_overlay',
        page: 2,
        text: 'Hello',
        x: 72,
        y: 700,
        font_size: 12,
      },
      expectedRevision: 3,
    });
    expect(textOverlay.revision).toBe(4);
    expect(textOverlay.reference).toContain('#pdf:page=2');

    const deleted = await service.applyOperation('pdf-sess-1', {
      origin: 'user',
      operation: { action: 'delete_pages', pages: '2' },
      expectedRevision: 4,
    });
    expect(deleted.revision).toBe(5);
    expect(await getPdfPageCount(readFileSync(session.draftPath))).toBe(1);

    const undone = await service.undo('pdf-sess-1', 5);
    expect(undone.revision).toBe(4);
    expect(await getPdfPageCount(readFileSync(session.draftPath))).toBe(2);

    const redone = await service.redo('pdf-sess-1', 4);
    expect(redone.revision).toBe(5);
    expect(await getPdfPageCount(readFileSync(session.draftPath))).toBe(1);

    const committed = await service.commit('pdf-sess-1', 5);
    expect(committed.historyEntryId).toBeTruthy();
    expect(readFileSync(source).equals(before)).toBe(false);
    expect(await getPdfPageCount(readFileSync(source))).toBe(1);
    expect(existsSync(session.draftPath)).toBe(false);
  });

  it('stamp / annotation 进入同一 PDF 草稿会话并生成定位 reference', async () => {
    await service.create(source);
    const stamp = await service.applyOperation('pdf-sess-1', {
      origin: 'ai',
      operation: {
        action: 'stamp',
        text: 'APPROVED',
        pages: '1',
        x: 100,
        y: 300,
        border_width: 3,
        border_color: '#00AA00',
        fill_color: '#FFFF00',
        bold: true,
        text_align: 'left',
        border_radius: 8,
        border_style: 'dashed',
        text_shadow: true,
        text_stroke: true,
        text_shadow_color: '#112233',
        text_shadow_offset: 4,
        text_shadow_angle: 135,
        gradient_start_color: '#FF0000',
        gradient_end_color: '#0000FF',
        text_stroke_color: '#445566',
        text_stroke_width: 1.5,
      },
      expectedRevision: 0,
    });
    expect(stamp.revision).toBe(1);
    expect(stamp.reference).toContain('#pdf:page=1');
    const stampOverlays = await service.listPdfOverlays('pdf-sess-1');
    const stampOverlay = stampOverlays.find((item) => item.revision === 1);
    expect(stampOverlay?.borderWidth).toBe(3);
    expect(stampOverlay?.borderColor).toBe('#00AA00');
    expect(stampOverlay?.fillColor).toBe('#FFFF00');
    expect(stampOverlay?.bold).toBe(true);
    expect(stampOverlay?.textAlign).toBe('left');
    expect(stampOverlay?.borderRadius).toBe(8);
    expect(stampOverlay?.borderStyle).toBe('dashed');
    expect(stampOverlay?.textShadow).toBe(true);
    expect(stampOverlay?.textStroke).toBe(true);
    expect(stampOverlay?.textShadowColor).toBe('#112233');
    expect(stampOverlay?.textShadowOffset).toBe(4);
    expect(stampOverlay?.textShadowAngle).toBe(135);
    expect(stampOverlay?.gradientStartColor).toBe('#FF0000');
    expect(stampOverlay?.gradientEndColor).toBe('#0000FF');
    expect(stampOverlay?.textStrokeColor).toBe('#445566');
    expect(stampOverlay?.textStrokeWidth).toBe(1.5);
    const annotation = await service.applyOperation('pdf-sess-1', {
      origin: 'user',
      operation: {
        action: 'annotation',
        annotation_type: 'note',
        page: 2,
        text: 'note body',
        x: 60,
        y: 300,
      },
      expectedRevision: 1,
    });
    expect(annotation.revision).toBe(2);
    expect(annotation.reference).toContain('#pdf:page=2');
    const afterAnnotation = await service.listPdfOverlays('pdf-sess-1');
    const annotationOverlay = afterAnnotation.find(
      (item) => item.revision === 2
    );
    expect(annotationOverlay?.annotationType).toBe('note');
    const duplicated = await service.applyOperation('pdf-sess-1', {
      origin: 'user',
      operation: {
        action: 'duplicate_pages',
        pages: '1',
        after_page: 2,
      },
      expectedRevision: 2,
    });
    expect(duplicated.revision).toBe(3);
    expect(duplicated.reference).toContain('#pdf:page=3');
    const session = await service.get('pdf-sess-1');
    expect(await getPdfPageCount(readFileSync(session!.draftPath))).toBe(3);
  });

  it('insert_pages / extract_pages 写入草稿会话并更新页数与 reference', async () => {
    const other = join(outDir, 'other.pdf');
    await makePdf(other, 1);
    await service.create(source);
    const inserted = await service.applyOperation('pdf-sess-1', {
      origin: 'user',
      operation: {
        action: 'insert_pages',
        source_filepath: other,
        pages: '1',
        after_page: 1,
      },
      expectedRevision: 0,
    });
    expect(inserted.revision).toBe(1);
    expect(inserted.reference).toContain('#pdf:page=2');
    const afterInsert = await service.get('pdf-sess-1');
    expect(await getPdfPageCount(readFileSync(afterInsert!.draftPath))).toBe(3);

    const extracted = await service.applyOperation('pdf-sess-1', {
      origin: 'ai',
      operation: { action: 'extract_pages', pages: '3' },
      expectedRevision: 1,
    });
    expect(extracted.revision).toBe(2);
    expect(extracted.reference).toContain('#pdf:page=1');
    const afterExtract = await service.get('pdf-sess-1');
    expect(await getPdfPageCount(readFileSync(afterExtract!.draftPath))).toBe(
      1
    );
  });

  it('merge：把输出目录内其他 PDF 合并进当前草稿，忽略主文件路径', async () => {
    const other = join(outDir, 'append.pdf');
    await makePdf(other, 1);
    await service.create(source);
    const merged = await service.applyOperation('pdf-sess-1', {
      origin: 'ai',
      operation: {
        action: 'merge',
        filepaths: [source, other],
      },
      expectedRevision: 0,
    });
    expect(merged.revision).toBe(1);
    expect(merged.reference).toContain('#pdf:page=1');
    const session = await service.get('pdf-sess-1');
    expect(await getPdfPageCount(readFileSync(session!.draftPath))).toBe(3);
  });

  it('getPdfFormFields：无 AcroForm 的 PDF 草稿返回空字段列表；非 PDF 会话拒绝', async () => {
    await service.create(source);
    expect(await service.getPdfFormFields('pdf-sess-1')).toEqual([]);
    const docxService = new OfficeEditSessionService({
      resolveOutputDir: () => outDir,
      now: () => 2_000,
      idFactory: () => 'docx-sess-1',
    });
    // 构造带合法 zip 结构的 docx 以创建会话
    const { createNativeDocx } = await import('@openliri/tool-office');
    const realDocx = createNativeDocx(
      '表单测试',
      '# 标题\n\n正文',
      outDir
    ).filePath;
    await docxService.create(realDocx);
    let err: unknown;
    try {
      await docxService.getPdfFormFields('docx-sess-1');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(OfficeEditSessionError);
    expect((err as OfficeEditSessionError).code).toBe('UNSUPPORTED_FORMAT');
  });

  it('非法操作失败回滚草稿且不递增 revision', async () => {
    await service.create(source);
    const draftBefore = readFileSync(
      join(outDir, '.office-drafts', 'pdf-sess-1', 'demo.pdf')
    );
    let err: unknown;
    try {
      await service.applyOperation('pdf-sess-1', {
        origin: 'ai',
        operation: { action: 'extract_pages', pages: '99' },
        expectedRevision: 0,
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(OfficeEditSessionError);
    expect((err as OfficeEditSessionError).code).toBe('EDIT_FAILED');
    const after = await service.get('pdf-sess-1');
    expect(after?.revision).toBe(0);
    expect(readFileSync(after!.draftPath).equals(draftBefore)).toBe(true);
    expect(readFileSync(source).length).toBeGreaterThan(0);
  });

  it('getPdfFormFieldsByPath：直接读取输出目录内原始 PDF 表单字段，拒绝越界/非 PDF', async () => {
    const fixture = readFileSync(
      join(import.meta.dir, '../../fixtures/pdf-form.pdf')
    );
    const pdfPath = join(outDir, 'form-direct.pdf');
    writeFileSync(pdfPath, fixture);
    const fields = await service.getPdfFormFieldsByPath(pdfPath);
    expect(fields.some((field) => field.name === 'name')).toBe(true);
    await expect(
      service.getPdfFormFieldsByPath(join(dir, 'outside.pdf'))
    ).rejects.toThrow(/不存在/);
    const txtPath = join(outDir, 'note.txt');
    writeFileSync(txtPath, 'plain');
    await expect(service.getPdfFormFieldsByPath(txtPath)).rejects.toThrow(
      /仅 PDF/
    );
  });

  it('PDF 叠加对象模型：listPdfOverlays / update_overlay / delete_overlay 重建草稿并保留其它叠加', async () => {
    const session = await service.create(source);
    await service.applyOperation('pdf-sess-1', {
      origin: 'user',
      operation: {
        action: 'text_overlay',
        page: 1,
        text: 'OLD-TEXT',
        x: 20,
        y: 200,
        font_size: 14,
      },
      expectedRevision: 0,
    });
    await service.applyOperation('pdf-sess-1', {
      origin: 'user',
      operation: {
        action: 'text_overlay',
        page: 2,
        text: 'KEEP-ME',
        x: 20,
        y: 200,
        font_size: 14,
      },
      expectedRevision: 1,
    });
    const overlays = await service.listPdfOverlays('pdf-sess-1');
    expect(overlays.map((item) => item.revision)).toEqual([1, 2]);
    expect(overlays[0]?.text).toBe('OLD-TEXT');
    expect(overlays[0]?.page).toBe(1);

    const updated = await service.applyOperation('pdf-sess-1', {
      origin: 'user',
      operation: {
        action: 'update_overlay',
        target_revision: 1,
        text: 'NEW-TEXT',
        x: 120,
        y: 300,
        rotation: 15,
      },
      expectedRevision: 2,
    });
    expect(updated.revision).toBe(3);
    const afterUpdate = await service.listPdfOverlays('pdf-sess-1');
    const firstOverlay = afterUpdate.find((item) => item.revision === 1);
    expect(firstOverlay?.text).toBe('NEW-TEXT');
    expect(firstOverlay?.x).toBe(120);
    expect(firstOverlay?.y).toBe(300);
    expect(firstOverlay?.rotation).toBe(15);
    const updatedText = await extractDocument(session.draftPath);
    expect(updatedText.pagesText?.[0] ?? '').toContain('NEW-TEXT');
    expect(updatedText.pagesText?.[0] ?? '').not.toContain('OLD-TEXT');
    expect(updatedText.pagesText?.[1] ?? '').toContain('KEEP-ME');

    const deleted = await service.applyOperation('pdf-sess-1', {
      origin: 'user',
      operation: { action: 'delete_overlay', target_revision: 2 },
      expectedRevision: 3,
    });
    expect(deleted.revision).toBe(4);
    const afterDelete = await service.listPdfOverlays('pdf-sess-1');
    expect(afterDelete.map((item) => item.revision)).toEqual([1]);
    const deletedText = await extractDocument(session.draftPath);
    expect(deletedText.pagesText?.[0] ?? '').toContain('NEW-TEXT');
    expect(deletedText.pagesText?.[1] ?? '').not.toContain('KEEP-ME');

    const undone = await service.undo('pdf-sess-1', 4);
    expect(undone.revision).toBe(3);
    const restoreText = await extractDocument(session.draftPath);
    expect(restoreText.pagesText?.[1] ?? '').toContain('KEEP-ME');

    // 图片叠加：未指定宽高时仍记录自动缩放后的精确热区尺寸
    const pngPath = join(outDir, 'dot.png');
    writeFileSync(
      pngPath,
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z9ZsAAAAASUVORK5CYII=',
        'base64'
      )
    );
    await service.applyOperation('pdf-sess-1', {
      origin: 'user',
      operation: {
        action: 'image_overlay',
        page: 1,
        image_path: pngPath,
        x: 20,
        y: 20,
        rotation: 15,
      },
      expectedRevision: 3,
    });
    const withImage = await service.listPdfOverlays('pdf-sess-1');
    const imageOverlay = withImage.find(
      (item) => item.action === 'image_overlay'
    );
    expect(imageOverlay?.width).toBeGreaterThan(0);
    expect(imageOverlay?.height).toBeGreaterThan(0);
    expect(imageOverlay?.rotation).toBe(15);

    // 自定义字体路径必须在允许目录内
    await expect(
      service.applyOperation('pdf-sess-1', {
        origin: 'user',
        operation: {
          action: 'text_overlay',
          page: 1,
          text: 'BAD-FONT',
          font_path: '/outside/evil.ttf',
        },
        expectedRevision: 4,
      })
    ).rejects.toThrow(/不在允许/);

    await expect(
      service.applyOperation('pdf-sess-1', {
        origin: 'user',
        operation: {
          action: 'update_overlay',
          target_revision: 99,
          x: 10,
        },
        expectedRevision: 4,
      })
    ).rejects.toThrow(/不存在/);
  });

  it('PDFTool 会话感知：有活动会话时写入 PDF 草稿并返回 session/revision', async () => {
    const before = readFileSync(source);
    const session = await service.create(source);
    const tool = new PDFTool(() => outDir, service);
    const result = await tool.execute(
      {
        action: 'rotate',
        filepath: source,
        pages: 'all',
        rotation: 90,
      },
      {} as never
    );
    expect(result.success).toBe(true);
    const data = result.data as Record<string, unknown>;
    expect(data.editSessionId).toBe(session.id);
    expect(data.revision).toBe(1);
    expect(data.draftPath).toBe(session.draftPath);
    expect(data.file).toBe(source);
    expect(readFileSync(source).equals(before)).toBe(true);
    expect(readFileSync(session.draftPath).equals(before)).toBe(false);
    expect((await service.get(session.id))?.revision).toBe(1);
  });

  it('PDFTool 会话叠加动作：update_overlay / delete_overlay 修改已有草稿叠加对象', async () => {
    await service.create(source);
    const tool = new PDFTool(() => outDir, service);
    const created = await tool.execute(
      {
        action: 'text_overlay',
        filepath: source,
        page: 1,
        text: 'TOOL-OVERLAY',
        x: 100,
        y: 200,
      },
      {} as never
    );
    expect(created.success).toBe(true);
    const listed = await tool.execute(
      {
        action: 'list_overlays',
        filepath: source,
      },
      {} as never
    );
    expect(listed.success).toBe(true);
    const listedData = listed.data as {
      overlays?: Array<{ revision: number; action: string }>;
      count?: number;
    };
    expect(listedData.count).toBe(1);
    expect(listedData.overlays?.[0]?.action).toBe('text_overlay');
    const overlays = await service.listPdfOverlays('pdf-sess-1');
    expect(overlays).toHaveLength(1);
    const revision = overlays[0]!.revision;
    expect(listedData.overlays?.[0]?.revision).toBe(revision);
    const updated = await tool.execute(
      {
        action: 'update_overlay',
        filepath: source,
        target_revision: revision,
        x: 222,
        bold: true,
        text_shadow: true,
      },
      {} as never
    );
    expect(updated.success).toBe(true);
    const afterUpdate = await service.listPdfOverlays('pdf-sess-1');
    expect(afterUpdate[0]?.x).toBe(222);
    expect(afterUpdate[0]?.bold).toBe(true);
    expect(afterUpdate[0]?.textShadow).toBe(true);
    const removed = await tool.execute(
      {
        action: 'delete_overlay',
        filepath: source,
        target_revision: revision,
      },
      {} as never
    );
    expect(removed.success).toBe(true);
    expect(await service.listPdfOverlays('pdf-sess-1')).toHaveLength(0);
  });

  it('旧会话叠加操作缺少原始参数时返回明确的旧版不兼容错误', async () => {
    const before = readFileSync(source);
    const session = await service.create(source);
    await service.applyOperation(session.id, {
      origin: 'user',
      operation: {
        action: 'text_overlay',
        page: 1,
        text: 'LEGACY',
        x: 20,
        y: 20,
      },
      expectedRevision: 0,
    });
    const sessionFile = join(
      dirname(session.draftPath),
      '.session.json'
    );
    const stored = JSON.parse(readFileSync(sessionFile, 'utf-8')) as {
      operations: Array<{ rawOperation?: unknown }>;
    };
    for (const operation of stored.operations) {
      delete operation.rawOperation;
    }
    writeFileSync(sessionFile, JSON.stringify(stored, null, 2));
    const reloaded = new OfficeEditSessionService({
      resolveOutputDir: () => outDir,
      now: () => 2000,
      idFactory: () => 'pdf-sess-2',
    });
    await expect(reloaded.listPdfOverlays(session.id)).rejects.toThrow(
      /旧版 PDF 叠加操作/
    );
    const rebased = await reloaded.rebaseLegacyPdfSession(session.id);
    expect(rebased.id).not.toBe(session.id);
    expect(rebased.revision).toBe(0);
    expect(rebased.operations).toEqual([]);
    expect(readFileSync(source).equals(before)).toBe(true);
    expect(existsSync(rebased.draftPath)).toBe(true);
    expect(await reloaded.get(session.id)).toBeNull();
    expect(await reloaded.listPdfOverlays(rebased.id)).toEqual([]);
    const added = await reloaded.applyOperation(rebased.id, {
      origin: 'user',
      operation: {
        action: 'text_overlay',
        page: 1,
        text: 'AFTER-REBASE',
        x: 40,
        y: 40,
      },
      expectedRevision: 0,
    });
    expect(added.revision).toBe(1);
    const overlays = await reloaded.listPdfOverlays(rebased.id);
    expect(overlays).toHaveLength(1);
    expect(overlays[0]?.text).toBe('AFTER-REBASE');
  });

  it('PDFTool 无活动会话时 update_overlay 明确失败', async () => {
    const tool = new PDFTool(() => outDir);
    const result = await tool.execute(
      {
        action: 'update_overlay',
        filepath: source,
        target_revision: 1,
        text: 'X',
      },
      {} as never
    );
    expect(result.success).toBe(false);
    expect(result.error ?? '').toContain('共享草稿会话');
  });
});
