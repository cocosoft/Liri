import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNativeDocx } from '@openliri/tool-office';
import { createOfficeEditTool } from '@openliri/office-doc/edit/OfficeEditTool';
import { OfficeEditSessionService } from '@openliri/office-doc/edit/OfficeEditSessionService';

const CTX = {} as never;

describe('office:edit 会话感知（host in-process）', () => {
  let dir = '';
  let outDir = '';
  let source = '';
  let service: OfficeEditSessionService;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-edit-session-tool-'));
    outDir = join(dir, 'out');
    mkdirSync(outDir, { recursive: true });
    source = createNativeDocx('AI 文档', '# 旧标题\n\n旧正文', outDir).filePath;
    let tick = 1_000;
    service = new OfficeEditSessionService({
      resolveOutputDir: () => outDir,
      editDeps: { isAvailable: async () => false },
      now: () => tick++,
      idFactory: () => 'tool-sess-1',
    });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('有活动会话时写入草稿并返回 session/revision，原文件不变', async () => {
    const before = readFileSync(source);
    const session = await service.create(source);
    const tool = createOfficeEditTool({
      sessionToolPort: service,
      resolveOutputDir: () => outDir,
      isAvailable: async () => false,
    });
    const result = await tool.execute(
      {
        file_path: source,
        op: 'set',
        path: '/body/p[1]',
        props: { text: 'AI 草稿修改' },
      },
      CTX
    );
    expect(result.status).toBe('success');
    const data = result.data as Record<string, unknown>;
    expect(data.success).toBe(true);
    expect(data.editSessionId).toBe(session.id);
    expect(data.revision).toBe(1);
    expect(data.draftPath).toBe(session.draftPath);
    expect(data.file).toBe(source);
    expect(data.filePath).toBe(session.draftPath);
    expect(data.saveMode).toBe('draft');
    expect(data.overwritten).toBe(false);
    expect(data.previewChanged).toBe(true);
    expect(data.reference).toBeTruthy();
    expect(String(result.output)).toContain('草稿');
    expect(readFileSync(source).equals(before)).toBe(true);
    expect(readFileSync(session.draftPath).equals(before)).toBe(false);
    const persisted = await service.get(session.id);
    expect(persisted?.revision).toBe(1);
    expect(persisted?.operations[0]?.origin).toBe('ai');
  });

  it('expected_revision 过期时返回结构化失败，不覆盖草稿/原文件', async () => {
    const session = await service.create(source);
    const tool = createOfficeEditTool({
      sessionToolPort: service,
      resolveOutputDir: () => outDir,
      isAvailable: async () => false,
    });
    const first = await tool.execute(
      {
        file_path: source,
        op: 'set',
        path: '/body/p[1]',
        props: { text: '第一版' },
      },
      CTX
    );
    expect(first.status).toBe('success');
    const draftAfterFirst = readFileSync(session.draftPath);

    const stale = await tool.execute(
      {
        file_path: source,
        op: 'set',
        path: '/body/p[1]',
        props: { text: '过期修改' },
        expected_revision: 0,
      },
      CTX
    );
    expect(stale.status).toBe('failure');
    const staleData = stale.data as Record<string, unknown>;
    expect(String(staleData.error)).toContain('期望 0');
    expect(staleData.sessionErrorCode).toBe('REVISION_CONFLICT');
    expect(readFileSync(session.draftPath).equals(draftAfterFirst)).toBe(true);
    expect((await service.get(session.id))?.revision).toBe(1);

    const second = await tool.execute(
      {
        file_path: source,
        op: 'set',
        path: '/body/p[1]',
        props: { text: '第二版' },
        expected_revision: 1,
      },
      CTX
    );
    expect(second.status).toBe('success');
    expect((second.data as Record<string, unknown>).revision).toBe(2);
  });

  it('无活动会话时保持既有 copy 行为，不破坏兼容', async () => {
    const tool = createOfficeEditTool({
      sessionToolPort: service,
      resolveOutputDir: () => outDir,
      isAvailable: async () => false,
    });
    const before = readFileSync(source);
    const result = await tool.execute(
      {
        file_path: source,
        op: 'set',
        path: '/body/p[1]',
        props: { text: '另存副本' },
      },
      CTX
    );
    expect(result.status).toBe('success');
    const data = result.data as Record<string, unknown>;
    expect(data.saveMode).toBe('copy');
    expect(data.editSessionId).toBeUndefined();
    expect(readFileSync(source).equals(before)).toBe(true);
    expect(existsSync(String(data.filePath))).toBe(true);
    expect(String(data.filePath)).toContain('-edited.docx');
  });

  it('只读操作在活动会话下读取草稿路径并返回会话信息', async () => {
    const calls: string[][] = [];
    const readService = new OfficeEditSessionService({
      resolveOutputDir: () => outDir,
      editDeps: {
        isAvailable: async () => true,
        runner: async (args) => {
          calls.push(args);
          return { ok: true, stdout: 'draft text' };
        },
      },
      idFactory: () => 'read-sess-1',
    });
    const session = await readService.create(source);
    const tool = createOfficeEditTool({
      sessionToolPort: readService,
      resolveOutputDir: () => outDir,
    });
    const result = await tool.execute(
      { file_path: source, op: 'view' },
      CTX
    );
    expect(result.status).toBe('success');
    const data = result.data as Record<string, unknown>;
    expect(data.editSessionId).toBe(session.id);
    expect(data.revision).toBe(0);
    expect(data.sourcePath).toBe(source);
    expect(data.filePath).toBe(session.draftPath);
    expect(calls.some((args) => args.includes(session.draftPath))).toBe(true);
    expect((await readService.get(session.id))?.revision).toBe(0);
  });
});
