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
import { join } from 'node:path';
import {
  createNativeDocx,
  createNativePptx,
  createNativeXlsx,
} from '@openliri/tool-office';
import {
  OfficeEditSessionError,
  OfficeEditSessionService,
} from '@openliri/office-doc/edit/OfficeEditSessionService';

describe('OfficeEditSessionService 共享草稿会话', () => {
  let dir = '';
  let outDir = '';
  let source = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-edit-session-'));
    outDir = join(dir, 'out');
    mkdirSync(outDir, { recursive: true });
    source = createNativeDocx('源文档', '# 旧标题\n\n旧正文', outDir).filePath;
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function makeService(overrides: Record<string, unknown> = {}) {
    let tick = 1_000;
    return new OfficeEditSessionService({
      resolveOutputDir: () => outDir,
      editDeps: { isAvailable: async () => false },
      now: () => tick++,
      idFactory: () => 'sess-1',
      ...overrides,
    });
  }

  it('create：创建隐藏草稿副本，原文件不变，revision=0', async () => {
    const service = makeService();
    const before = readFileSync(source);
    const session = await service.create(source);

    expect(session.id).toBe('sess-1');
    expect(session.status).toBe('active');
    expect(session.revision).toBe(0);
    expect(session.filePath).toBe(source);
    expect(session.draftPath).toContain(join('.office-drafts', 'sess-1'));
    expect(existsSync(session.draftPath)).toBe(true);
    expect(readFileSync(session.draftPath).equals(before)).toBe(true);
    expect(readFileSync(source).equals(before)).toBe(true);
    expect(await service.get('sess-1')).toMatchObject({
      id: 'sess-1',
      revision: 0,
    });
  });

  it('applyOperation：编辑草稿并递增 revision；stale revision 冲突且不改草稿', async () => {
    const service = makeService();
    const before = readFileSync(source);
    const session = await service.create(source);

    const applied = await service.applyOperation('sess-1', {
      origin: 'user',
      operation: { op: 'set', path: '/body/p[1]', props: { text: '新标题' } },
      expectedRevision: 0,
    });
    expect(applied.applied).toBe(true);
    expect(applied.revision).toBe(1);
    expect(applied.changeSummary?.changed).toBe(true);
    expect(readFileSync(source).equals(before)).toBe(true);
    const draftAfter = readFileSync(session.draftPath);
    expect(draftAfter.equals(before)).toBe(false);

    const draftBeforeConflict = readFileSync(session.draftPath);
    let err: unknown;
    try {
      await service.applyOperation('sess-1', {
        origin: 'ai',
        operation: {
          op: 'set',
          path: '/body/p[1]',
          props: { text: '过期修改' },
        },
        expectedRevision: 0,
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(OfficeEditSessionError);
    expect((err as OfficeEditSessionError).code).toBe('REVISION_CONFLICT');
    expect((err as OfficeEditSessionError).currentRevision).toBe(1);
    expect(readFileSync(session.draftPath).equals(draftBeforeConflict)).toBe(
      true
    );
    expect((await service.get('sess-1'))?.operations).toHaveLength(1);
  });

  it('commit copy：默认另有副本名且不改原文件；冲突状态也可另存副本', async () => {
    const service = makeService();
    const before = readFileSync(source);
    const session = await service.create(source);
    await service.applyOperation('sess-1', {
      origin: 'user',
      operation: { op: 'set', path: '/body/p[1]', props: { text: '副本内容' } },
      expectedRevision: 0,
    });
    const draftBytes = readFileSync(session.draftPath);
    const copied = await service.commit('sess-1', 1, { mode: 'copy' });
    expect(copied.mode).toBe('copy');
    expect(copied.savedAsCopy).toBe(true);
    expect(copied.originalFilePath).toBe(source);
    expect(copied.filePath).toBe(join(outDir, '源文档-副本.docx'));
    expect(copied.historyEntryId).toBeUndefined();
    expect(existsSync(copied.filePath)).toBe(true);
    expect(readFileSync(copied.filePath).equals(draftBytes)).toBe(true);
    expect(readFileSync(source).equals(before)).toBe(true);
    expect(existsSync(session.draftPath)).toBe(false);
    expect(await service.get('sess-1')).toBeNull();

    const service2 = makeService({ idFactory: () => 'sess-2' });
    const session2 = await service2.create(source);
    await service2.applyOperation('sess-2', {
      origin: 'ai',
      operation: {
        op: 'set',
        path: '/body/p[1]',
        props: { text: '冲突前草稿' },
      },
      expectedRevision: 0,
    });
    const conflictDraft = readFileSync(session2.draftPath);
    writeFileSync(source, Buffer.from('external-change'));
    let err: unknown;
    try {
      await service2.applyOperation('sess-2', {
        origin: 'user',
        operation: { op: 'set', path: '/body/p[1]', props: { text: '继续' } },
        expectedRevision: 1,
      });
    } catch (e) {
      err = e;
    }
    expect((err as OfficeEditSessionError).code).toBe('FILE_CHANGED');
    expect((await service2.get('sess-2'))?.status).toBe('conflict');
    const conflictCopy = await service2.commit('sess-2', 1, {
      mode: 'copy',
      filename: '冲突副本',
    });
    expect(conflictCopy.mode).toBe('copy');
    expect(conflictCopy.savedAsCopy).toBe(true);
    expect(conflictCopy.filePath).toBe(join(outDir, '冲突副本.docx'));
    expect(readFileSync(conflictCopy.filePath).equals(conflictDraft)).toBe(
      true
    );
    expect(readFileSync(source).equals(Buffer.from('external-change'))).toBe(
      true
    );
    expect(existsSync(session2.draftPath)).toBe(false);
  });

  it('undo：恢复上一版草稿并回退 revision；发布前原文件始终不变', async () => {
    const service = makeService();
    const before = readFileSync(source);
    const session = await service.create(source);
    await service.applyOperation('sess-1', {
      origin: 'ai',
      operation: { op: 'set', path: '/body/p[1]', props: { text: 'AI 修改' } },
      expectedRevision: 0,
    });

    const undone = await service.undo('sess-1', 1);
    expect(undone.revision).toBe(0);
    expect(readFileSync(session.draftPath).equals(before)).toBe(true);
    expect(readFileSync(source).equals(before)).toBe(true);
    expect((await service.get('sess-1'))?.operations).toHaveLength(0);
  });

  it('redo：撤销后可重做；新编辑清空 redo 分支', async () => {
    const service = makeService();
    const session = await service.create(source);
    await service.applyOperation('sess-1', {
      origin: 'user',
      operation: { op: 'set', path: '/body/p[1]', props: { text: '第一版' } },
      expectedRevision: 0,
    });
    await service.applyOperation('sess-1', {
      origin: 'ai',
      operation: { op: 'set', path: '/body/p[1]', props: { text: '第二版' } },
      expectedRevision: 1,
    });
    const draftAt2 = readFileSync(session.draftPath);
    await service.undo('sess-1', 2);
    const draftAt1 = readFileSync(session.draftPath);
    expect(draftAt1.equals(draftAt2)).toBe(false);
    expect((await service.get('sess-1'))?.redoStack).toHaveLength(1);

    const redone = await service.redo('sess-1', 1);
    expect(redone.revision).toBe(2);
    expect(redone.redone).toBe(true);
    expect(readFileSync(session.draftPath).equals(draftAt2)).toBe(true);
    expect((await service.get('sess-1'))?.operations).toHaveLength(2);

    await service.undo('sess-1', 2);
    const newOp = await service.applyOperation('sess-1', {
      origin: 'user',
      operation: { op: 'set', path: '/body/p[1]', props: { text: '新分支' } },
      expectedRevision: 1,
    });
    expect(newOp.revision).toBe(2);
    expect((await service.get('sess-1'))?.redoStack).toHaveLength(0);
    let err: unknown;
    try {
      await service.redo('sess-1', 2);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(OfficeEditSessionError);
    expect((err as OfficeEditSessionError).code).toBe('INVALID_ARGUMENT');
  });

  it('commit：原子写回原文件并写入历史，清理草稿；discard：仅清理草稿原文件不变', async () => {
    const service = makeService();
    const before = readFileSync(source);
    const session = await service.create(source);
    await service.applyOperation('sess-1', {
      origin: 'user',
      operation: {
        op: 'set',
        path: '/body/p[1]',
        props: { text: '待发布标题' },
      },
      expectedRevision: 0,
    });
    const committed = await service.commit('sess-1', 1);
    expect(committed.revision).toBe(1);
    expect(committed.historyEntryId).toBeTruthy();
    expect(existsSync(session.draftPath)).toBe(false);
    expect(readFileSync(source).equals(before)).toBe(false);
    expect(readFileSync(source).length).toBeGreaterThan(0);
    expect(await service.get('sess-1')).toBeNull();

    const service2 = makeService({ idFactory: () => 'sess-2' });
    const session2 = await service2.create(source);
    const sourceAfterCommit = readFileSync(source);
    await service2.applyOperation('sess-2', {
      origin: 'ai',
      operation: {
        op: 'set',
        path: '/body/p[1]',
        props: { text: '放弃的修改' },
      },
      expectedRevision: 0,
    });
    await service2.discard('sess-2');
    expect(existsSync(session2.draftPath)).toBe(false);
    expect(readFileSync(source).equals(sourceAfterCommit)).toBe(true);
    expect(await service2.get('sess-2')).toBeNull();
  });

  it('外部文件变化：阻止继续编辑与发布（FILE_CHANGED），不覆盖外部版本', async () => {
    const service = makeService();
    const session = await service.create(source);
    // 外部程序把源文件替换成另一份合法文档
    const replacement = createNativeDocx(
      '外部修改',
      '# 外部\n\n外部正文',
      dir
    ).filePath;
    writeFileSync(source, readFileSync(replacement));

    let err: unknown;
    try {
      await service.commit('sess-1', 0);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(OfficeEditSessionError);
    expect((err as OfficeEditSessionError).code).toBe('FILE_CHANGED');
    expect(readFileSync(source).equals(readFileSync(replacement))).toBe(true);
    expect((await service.get('sess-1'))?.status).toBe('conflict');
    expect(existsSync(session.draftPath)).toBe(true);
  });

  it('get：原文件外部变化时提前标记 conflict，草稿保留待另存/放弃', async () => {
    const service = makeService();
    const session = await service.create(source);
    const replacement = createNativeDocx(
      '外部修改2',
      '# 外部2\n\n外部正文2',
      dir
    ).filePath;
    writeFileSync(source, readFileSync(replacement));

    const detected = await service.get('sess-1');
    expect(detected?.status).toBe('conflict');
    expect(existsSync(session.draftPath)).toBe(true);
    expect(readFileSync(source).equals(readFileSync(replacement))).toBe(true);

    let err: unknown;
    try {
      await service.commit('sess-1', 0);
    } catch (e) {
      err = e;
    }
    expect((err as OfficeEditSessionError).code).toBe('FILE_CHANGED');
  });

  it('支持 xlsx / pptx 原生编辑并持久化会话元数据', async () => {
    const xlsxSource = createNativeXlsx(
      '表格',
      '| A | B |\n|---|---|\n| 1 | 2 |',
      outDir
    ).filePath;
    const xlsxService = makeService({ idFactory: () => 'xlsx-1' });
    await xlsxService.create(xlsxSource);
    const xlsxResult = await xlsxService.applyOperation('xlsx-1', {
      origin: 'ai',
      operation: { op: 'set', path: '/表格/A1', props: { value: '新值' } },
      expectedRevision: 0,
    });
    expect(xlsxResult.applied).toBe(true);
    const xlsxFormula = await xlsxService.applyOperation('xlsx-1', {
      origin: 'user',
      operation: {
        op: 'set_formula',
        path: '/表格/B2',
        props: { formula: '=SUM(A1:A2)' },
      },
      expectedRevision: 1,
    });
    expect(xlsxFormula.applied).toBe(true);

    const pptxSource = createNativePptx(
      '演示',
      '# 标题\n\n内容',
      outDir
    ).filePath;
    const pptxService = makeService({ idFactory: () => 'pptx-1' });
    await pptxService.create(pptxSource);
    const pptxResult = await pptxService.applyOperation('pptx-1', {
      origin: 'user',
      operation: {
        op: 'set',
        path: '/slide[1]/shape[1]',
        props: { text: '新标题' },
      },
      expectedRevision: 0,
    });
    expect(pptxResult.applied).toBe(true);

    // 新 service 实例可从磁盘恢复 active session
    const reloaded = makeService();
    const restored = await reloaded.get('pptx-1');
    expect(restored?.revision).toBe(1);
    expect(restored?.status).toBe('active');
  });

  it('cleanupExpired：清理超过 TTL 的会话与草稿', async () => {
    let now = 1_000;
    const service = makeService({ now: () => now, ttlMs: 100 });
    const session = await service.create(source);
    now = 1_201;
    const removed = await service.cleanupExpired();
    expect(removed).toBe(1);
    expect(existsSync(session.draftPath)).toBe(false);
    expect(await service.get('sess-1')).toBeNull();
  });

  it('拒绝把只读操作写入会话', async () => {
    const service = makeService();
    await service.create(source);
    let err: unknown;
    try {
      await service.applyOperation('sess-1', {
        origin: 'ai',
        operation: { op: 'get', path: '/body/p[1]' },
        expectedRevision: 0,
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(OfficeEditSessionError);
    expect((err as OfficeEditSessionError).code).toBe('INVALID_ARGUMENT');
  });
});
