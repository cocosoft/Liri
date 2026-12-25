/**
 * 阶段 2（2026-12-25）：office:edit 增强回归
 * 覆盖：副本/覆盖模式、覆盖审批与路径边界、并发版本校验 file_changed、
 * 原子写/多级历史/撤销、差异摘要（text/coarse）、历史保留清理。
 */
import { describe, expect, it, beforeEach, afterEach } from 'bun:test';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOfficeEditTool } from '@openliri/office/doc/edit/OfficeEditTool';
import { ExecutionGuardian } from '@openliri/office/doc/execution/ExecutionGuardian';
import {
  OFFICE_HISTORY_MAX_ENTRIES_PER_SESSION,
  pruneHistoryManifest,
  readHistoryManifest,
  resolveOfficeHistoryRoot,
} from '@openliri/office/doc/execution/OfficeHistoryStore';
import {
  getApprovedCommandRegistry,
  hashCommandForExecution,
  toolCallApprovalKey,
} from '@openliri/infra/permission/ApprovedCommandRegistry';
import { captureFileFingerprint } from '@openliri/office/doc/execution/FileFingerprint';
import { createNativeDocx } from '@openliri/tool-office';

interface ScriptedRunnerOptions {
  /** 模拟 officecli 编辑：把 tmp 替换为该文件的字节（须为合法 OOXML） */
  replacement?: () => Buffer;
  /** 基线视图（对该路径 view text） */
  beforeText?: string;
  afterText?: string;
  /** 保存阶段模拟外部修改源文件 */
  mutateSourceOnSave?: (sourcePath: string) => void;
  /** 是否让 view text 失败（触发 coarse 退化） */
  viewFails?: boolean;
  /** 模拟编辑输出损坏（校验失败） */
  corruptOnEdit?: boolean;
  calls?: string[][];
}

function makeRunner(
  source: string,
  options: ScriptedRunnerOptions
): (
  args: string[]
) => Promise<{ ok: boolean; stdout?: string; error?: string }> {
  return async (args: string[]) => {
    options.calls?.push(args);
    if (args[0] === 'view') {
      if (options.viewFails) return { ok: false, error: 'view unavailable' };
      const isSource = args[1] === source;
      return {
        ok: true,
        stdout: isSource
          ? (options.beforeText ?? '标题\n旧正文')
          : (options.afterText ?? '标题\n新正文'),
      };
    }
    if (args[0] === 'set' || args[0] === 'batch') {
      const target = args[1]!;
      if (options.corruptOnEdit) {
        writeFileSync(target, 'not-a-valid-ooxml');
        return { ok: true, stdout: '{"ok":true}' };
      }
      if (options.replacement) {
        writeFileSync(target, options.replacement());
      }
      return { ok: true, stdout: '{"ok":true}' };
    }
    if (args[0] === 'save' && options.mutateSourceOnSave) {
      options.mutateSourceOnSave(source);
      return { ok: true, stdout: '{"ok":true}' };
    }
    return { ok: true, stdout: '{"ok":true}' };
  };
}

describe('office:edit 阶段 2（保存闭环）', () => {
  let dir = '';
  let outDir = '';
  let source = '';
  let alt1 = '';
  let alt2 = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-edit-s2-'));
    outDir = join(dir, 'out');
    mkdirSync(outDir, { recursive: true });
    source = createNativeDocx('原稿', '# 旧标题\n\n旧正文', dir).filePath;
    alt1 = createNativeDocx('修订一', '# 标题\n\n新正文一', dir).filePath;
    alt2 = createNativeDocx('修订二', '# 标题\n\n新正文二', dir).filePath;
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const overwriteCtx = (sessionId: string) =>
    ({
      sessionId,
      toolUseId: 'tu-stage2',
      options: { cwd: dir },
      policyContext: { autoApproved: true },
    }) as never;

  it('copy（默认）+ 文本级差异摘要：返回 file/changeSummary/diffRef/引用', async () => {
    const calls: string[][] = [];
    const tool = createOfficeEditTool({
      isAvailable: async () => true,
      resolveOutputDir: () => outDir,
      runner: makeRunner(source, {
        calls,
        replacement: () => readFileSync(alt1),
        beforeText: '标题\n旧正文',
        afterText: '标题\n新正文',
      }),
    });
    const r = await tool.execute(
      {
        file_path: source,
        op: 'set',
        path: '/body/p[2]',
        props: { text: '新正文' },
      },
      { sessionId: 'sess-copy', options: { cwd: dir } } as never
    );
    expect(r.status).toBe('success');
    const data = r.data as {
      file: string;
      filePath: string;
      saveMode: string;
      overwritten: boolean;
      changeSummary: {
        mode: string;
        changed: boolean;
        addedCount?: number;
        removedCount?: number;
        additions?: string[];
        removals?: string[];
      };
      diffRef?: string;
      reference?: string;
    };
    expect(data.saveMode).toBe('copy');
    expect(data.overwritten).toBe(false);
    expect(data.file).toBe(join(outDir, '原稿-edited.docx'));
    expect(data.filePath).toBe(data.file);
    expect(data.changeSummary.mode).toBe('text');
    expect(data.changeSummary.changed).toBe(true);
    expect(data.changeSummary.additions).toContain('新正文');
    expect(data.changeSummary.removals).toContain('旧正文');
    expect(data.diffRef).toBeTruthy();
    expect(data.reference).toBe('[[office:原稿-edited.docx#docx:paragraph=2]]');
    expect(String(r.output)).toContain('变更摘要');
    expect(String(r.output)).toContain('引用：[[office:原稿-edited.docx');
    // 历史：副本此前不存在 ⇒ 无备份文件，仅清单条目（无法撤销，回到原状需删文件）
    const manifest = readHistoryManifest(
      resolveOfficeHistoryRoot(outDir),
      'sess-copy'
    );
    expect(manifest.entries).toHaveLength(1);
    expect(manifest.entries[0]!.backupFile).toBeNull();
    expect(manifest.entries[0]!.beforeSha256).toBeNull();
    expect(manifest.entries[0]!.id).toBe(data.diffRef!);
  });

  it('差异退化：视图不可用 ⇒ coarse 元数据摘要', async () => {
    const tool = createOfficeEditTool({
      isAvailable: async () => true,
      resolveOutputDir: () => outDir,
      runner: makeRunner(source, {
        viewFails: true,
        replacement: () => readFileSync(alt1),
      }),
    });
    const r = await tool.execute(
      {
        file_path: source,
        op: 'set',
        path: '/body/p[1]',
        props: { text: 'x' },
      },
      { sessionId: 'sess-coarse' } as never
    );
    expect(r.status).toBe('success');
    const data = r.data as {
      changeSummary: { mode: string; changed: boolean; summary: string };
    };
    expect(data.changeSummary.mode).toBe('coarse');
    expect(data.changeSummary.changed).toBe(true);
    expect(data.changeSummary.summary).toContain('coarse');
  });

  it('save_mode=overwrite 未获批 ⇒ 需要审批（requireApproval），源文件不变', async () => {
    const before = readFileSync(source);
    const input = {
      file_path: source,
      op: 'set',
      path: '/body/p[1]',
      props: { text: '新标题' },
      save_mode: 'overwrite',
    };
    const tool = createOfficeEditTool({
      isAvailable: async () => true,
      resolveOutputDir: () => outDir,
      runner: makeRunner(source, { replacement: () => readFileSync(alt1) }),
    });
    const r = (await tool.execute(input, {
      sessionId: 'sess-approval-1',
      options: { cwd: dir },
    } as never)) as {
      status?: string;
      requireApproval?: boolean;
      approvalReason?: string;
    };
    expect(r.status).toBe('requires_approval');
    expect(r.requireApproval).toBe(true);
    expect(String(r.approvalReason)).toContain('覆盖原文件');
    expect(readFileSync(source).equals(before)).toBe(true);

    // 批准后（写入放行缓存）同一调用可真正覆盖
    const key = toolCallApprovalKey('office:edit', input);
    getApprovedCommandRegistry().approve(
      'sess-approval-1',
      hashCommandForExecution(key)
    );
    const approved = await tool.execute(input, {
      sessionId: 'sess-approval-1',
      options: { cwd: dir },
    } as never);
    expect(approved.status).toBe('success');
    const data = approved.data as {
      saveMode: string;
      overwritten: boolean;
      file: string;
    };
    expect(data.saveMode).toBe('overwrite');
    expect(data.overwritten).toBe(true);
    expect(data.file).toBe(source);
    expect(readFileSync(source).equals(readFileSync(alt1))).toBe(true);
  });

  it('save_mode=overwrite 越界（不在输出目录/会话工作区）⇒ permission_denied', async () => {
    const outsideCtx = {
      sessionId: 'sess-outside',
      options: { cwd: join(dir, 'nested-workspace') },
      policyContext: { autoApproved: true },
    } as never;
    const tool = createOfficeEditTool({
      isAvailable: async () => true,
      resolveOutputDir: () => outDir,
      runner: makeRunner(source, { replacement: () => readFileSync(alt1) }),
    });
    const r = await tool.execute(
      {
        file_path: source,
        op: 'set',
        path: '/body/p[1]',
        props: { text: 'x' },
        save_mode: 'overwrite',
      },
      outsideCtx
    );
    expect(r.status).toBe('failure');
    expect((r.data as { failureKind: string }).failureKind).toBe(
      'permission_denied'
    );
    expect(String(r.errorOutput)).toContain('仅允许覆盖');
  });

  it('overwrite 多级历史与撤销：两次覆盖后可按最近顺序逐级回滚', async () => {
    const historyRoot = resolveOfficeHistoryRoot(outDir);
    const original = readFileSync(source);
    const first = readFileSync(alt1);
    const second = readFileSync(alt2);
    const sessionId = 'sess-history';

    const firstTool = createOfficeEditTool({
      isAvailable: async () => true,
      resolveOutputDir: () => outDir,
      runner: makeRunner(source, {
        replacement: () => first,
        beforeText: '标题\n原正文',
        afterText: '标题\n修订一正文',
      }),
    });
    const ctx = overwriteCtx(sessionId);
    const r1 = await firstTool.execute(
      {
        file_path: source,
        op: 'set',
        path: '/body/p[2]',
        props: { text: '修订一正文' },
        save_mode: 'overwrite',
      },
      ctx
    );
    expect(r1.status).toBe('success');
    expect(readFileSync(source).equals(first)).toBe(true);
    const d1 = r1.data as { diffRef?: string; changeSummary?: unknown };
    expect(d1.changeSummary).toBeDefined();

    const secondTool = createOfficeEditTool({
      isAvailable: async () => true,
      resolveOutputDir: () => outDir,
      runner: makeRunner(source, {
        replacement: () => second,
        beforeText: '标题\n修订一正文',
        afterText: '标题\n修订二正文',
      }),
    });
    const r2 = await secondTool.execute(
      {
        file_path: source,
        op: 'set',
        path: '/body/p[2]',
        props: { text: '修订二正文' },
        save_mode: 'overwrite',
      },
      ctx
    );
    expect(r2.status).toBe('success');
    expect(readFileSync(source).equals(second)).toBe(true);

    const manifest = readHistoryManifest(historyRoot, sessionId);
    expect(manifest.entries).toHaveLength(2);
    const latest = manifest.entries[manifest.entries.length - 1]!;
    expect(latest.beforeSha256).toBe(captureFileFingerprint(alt1).sha256);
    expect(latest.afterSha256).toBe(captureFileFingerprint(alt2).sha256);
    expect(latest.label).toContain('set /body/p[2]');
    expect(latest.metadata?.changeSummary).toBeDefined();

    const guardian = new ExecutionGuardian();
    const undo1 = await guardian.undo(source, { historyRoot });
    expect(undo1.historyEntryId).toBe(
      (r2.data as { diffRef?: string }).diffRef
    );
    expect(readFileSync(source).equals(first)).toBe(true);
    const undo2 = await guardian.undo(source, { historyRoot });
    expect(undo2.historyEntryId).toBe(d1.diffRef);
    expect(readFileSync(source).equals(original)).toBe(true);
    expect(readHistoryManifest(historyRoot, sessionId).entries).toHaveLength(0);
  });

  it('undo version=1：跳级回滚到更早历史并清理其后条目', async () => {
    const historyRoot = resolveOfficeHistoryRoot(outDir);
    const original = readFileSync(source);
    const first = readFileSync(alt1);
    const second = readFileSync(alt2);
    const sessionId = 'sess-version';
    const ctx = overwriteCtx(sessionId);

    const firstTool = createOfficeEditTool({
      isAvailable: async () => true,
      resolveOutputDir: () => outDir,
      runner: makeRunner(source, { replacement: () => first }),
    });
    const r1 = await firstTool.execute(
      {
        file_path: source,
        op: 'set',
        path: '/body/p[2]',
        props: { text: '一' },
        save_mode: 'overwrite',
      },
      ctx
    );
    expect(r1.status).toBe('success');
    const secondTool = createOfficeEditTool({
      isAvailable: async () => true,
      resolveOutputDir: () => outDir,
      runner: makeRunner(source, { replacement: () => second }),
    });
    const r2 = await secondTool.execute(
      {
        file_path: source,
        op: 'set',
        path: '/body/p[2]',
        props: { text: '二' },
        save_mode: 'overwrite',
      },
      ctx
    );
    expect(r2.status).toBe('success');
    expect(readFileSync(source).equals(second)).toBe(true);

    const guardian = new ExecutionGuardian();
    const undo = await guardian.undo(source, { historyRoot, version: 1 });
    expect(undo.historyEntryId).toBe((r1.data as { diffRef?: string }).diffRef);
    expect(readFileSync(source).equals(original)).toBe(true);
    // version=1 回滚到第一次编辑前 ⇒ 两个条目都已失效
    expect(readHistoryManifest(historyRoot, sessionId).entries).toHaveLength(0);
  });

  it('编辑期间源文件被改 ⇒ file_changed，不覆盖、不半写', async () => {
    const externalBytes = readFileSync(alt2);
    const tool = createOfficeEditTool({
      isAvailable: async () => true,
      resolveOutputDir: () => outDir,
      runner: makeRunner(source, {
        replacement: () => readFileSync(alt1),
        mutateSourceOnSave: () => writeFileSync(source, externalBytes),
      }),
    });
    const r = await tool.execute(
      {
        file_path: source,
        op: 'set',
        path: '/body/p[1]',
        props: { text: 'x' },
        save_mode: 'overwrite',
      },
      overwriteCtx('sess-changed')
    );
    expect(r.status).toBe('failure');
    expect((r.data as { failureKind: string }).failureKind).toBe(
      'file_changed'
    );
    expect(String(r.errorOutput)).toContain(
      '文件在编辑期间被其他程序/轮次修改'
    );
    // 源文件保持外部写入的内容（未被临时编辑结果覆盖，也未被旧备份回滚覆盖）
    expect(readFileSync(source).equals(externalBytes)).toBe(true);
    // 失败不留下历史条目
    expect(
      readHistoryManifest(resolveOfficeHistoryRoot(outDir), 'sess-changed')
        .entries
    ).toHaveLength(0);
  });

  it('copy 模式版本冲突 ⇒ file_changed 且不产出副本', async () => {
    const target = join(outDir, 'conflict-edited.docx');
    const tool = createOfficeEditTool({
      isAvailable: async () => true,
      resolveOutputDir: () => outDir,
      runner: makeRunner(source, {
        replacement: () => readFileSync(alt1),
        mutateSourceOnSave: () => appendFileSync(source, Buffer.from([0])),
      }),
    });
    const r = await tool.execute(
      {
        file_path: source,
        op: 'set',
        path: '/body/p[1]',
        props: { text: 'x' },
        output_path: target,
      },
      { sessionId: 'sess-conflict' } as never
    );
    expect(r.status).toBe('failure');
    expect((r.data as { failureKind: string }).failureKind).toBe(
      'file_changed'
    );
    expect(existsSync(target)).toBe(false);
  });

  it('OOXML 校验失败 ⇒ 清理临时/备份，原文件哈希不变，无历史条目', async () => {
    const before = readFileSync(source);
    const historyRoot = resolveOfficeHistoryRoot(outDir);
    const tool = createOfficeEditTool({
      isAvailable: async () => true,
      resolveOutputDir: () => outDir,
      runner: makeRunner(source, { corruptOnEdit: true }),
    });
    const r = await tool.execute(
      {
        file_path: source,
        op: 'set',
        path: '/body/p[1]',
        props: { text: 'x' },
        save_mode: 'overwrite',
      },
      overwriteCtx('sess-validate')
    );
    expect(r.status).toBe('failure');
    expect((r.data as { failureKind: string }).failureKind).toBe('tool_error');
    expect(String(r.errorOutput)).toContain('OOXML 结构校验失败');
    expect(readFileSync(source).equals(before)).toBe(true);
    expect(
      readHistoryManifest(historyRoot, 'sess-validate').entries
    ).toHaveLength(0);
    expect(existsSync(`${source}.backup`)).toBe(false);
  });

  it('历史保留上限：超出条数按最旧清理并删除备份文件', () => {
    const root = join(dir, 'history-prune');
    const session = 'sess-prune';
    const sessionDir = join(root, session);
    mkdirSync(sessionDir, { recursive: true });
    const total = OFFICE_HISTORY_MAX_ENTRIES_PER_SESSION + 2;
    const entries = Array.from({ length: total }, (_, i) => {
      const backupFile = `${1000 + i}-doc.docx`;
      writeFileSync(join(sessionDir, backupFile), Buffer.alloc(16));
      return {
        id: `id-${i}`,
        timestamp: 1000 + i,
        sessionId: session,
        targetPath: join(dir, 'doc.docx'),
        fileName: 'doc.docx',
        backupFile,
        operation: 'edit',
        beforeSha256: 'a'.repeat(64),
        afterSha256: 'b'.repeat(64),
        beforeBytes: 16,
        afterBytes: 16,
      };
    });
    const pruned = pruneHistoryManifest(root, session, { version: 1, entries });
    expect(pruned.manifest.entries).toHaveLength(
      OFFICE_HISTORY_MAX_ENTRIES_PER_SESSION
    );
    expect(pruned.removed.map((e) => e.id)).toEqual(['id-0', 'id-1']);
    expect(existsSync(join(sessionDir, '1000-doc.docx'))).toBe(false);
    expect(existsSync(join(sessionDir, '1001-doc.docx'))).toBe(false);
    expect(existsSync(join(sessionDir, '1002-doc.docx'))).toBe(true);
  });
});
