// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// chatStream.onToolCall 两阶段的 chunk 产物特征化（P3-2，2026-11-16）
//
// 原实现是 `chatStream` 内 `onToolCall` 闭包里的两段内联分支（start / end，约 280 行），
// 后外移为 `toolCallStreamChunks.ts`（避免 CoreAPIImpl.ts 越过 R04-001 的 2000 行上限）。
// 判错只表现为「工具卡片缺参数 / 状态文案错 / diff 不产出 / 结果不注入」（不报错）
// ⇒ 用最小上下文直接驱动两阶段，逐条钉住 pendingEvents 与缓存副作用。
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STATUS_TYPE } from '@shared/types';
import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
import {
  emitToolCallEnd,
  emitToolCallStart,
  MAX_WORKSPACE_CHANGE_FILE_BYTES,
  type ToolCallStreamContext,
} from '../../src/runtime/api/toolCallStreamChunks.js';

type ChunkLike = {
  type?: string;
  content?: string;
  statusType?: string;
  toolCall?: {
    id?: string;
    name?: string;
    arguments?: Record<string, unknown>;
    status?: string;
    result?: unknown;
  };
  _meta?: unknown;
};

type TrackerCall = { payload?: unknown };

/** 测试可观测的上下文（pendingEvents / pendingFileDiffs / 缓存均可直接断言） */
type Ctx = ToolCallStreamContext & {
  pendingEvents: ChunkLike[];
  pendingFileDiffs: Array<Record<string, unknown>>;
  fileOldContentCache: Map<string, string>;
};

/** 两阶段所需的最小上下文（宿主能力全部给假实现） */
function makeCtx(overrides: Record<string, unknown> = {}): {
  ctx: Ctx;
  artifacts: TrackerCall[];
} {
  const artifacts: TrackerCall[] = [];
  const ctx = {
    sessionId: 's1',
    pendingEvents: [] as ChunkLike[],
    pendingFileDiffs: [] as Array<Record<string, unknown>>,
    toolResultCache: new Map<string, unknown>(),
    fileOldContentCache: new Map<string, string>(),
    roundFileBaseCache: new Map<string, string>(),
    sessionTitling: {
      getExecutionPhaseTracker: () => ({
        getCurrentPhase: () => 'implementing',
        enter: () => {},
        addArtifact: (artifact: unknown) =>
          artifacts.push({ payload: artifact }),
      }),
    },
    chatManager: {
      getSessions: () => [],
      persistSessionMetadata: async () => {},
    },
    computeUnifiedDiff: () => ({
      diff: '-a\n+b',
      additions: 1,
      deletions: 1,
    }),
    ...overrides,
  } as unknown as Ctx;
  return { ctx, artifacts };
}

describe('emitToolCallStart', () => {
  it('普通工具 ⇒ 状态块 + 运行中工具卡片（携带完整参数）', () => {
    const { ctx } = makeCtx();
    emitToolCallStart('file_read', 'tc-1', { args: { path: '/a' } }, ctx);

    expect(ctx.pendingEvents).toHaveLength(2);
    expect(ctx.pendingEvents[0]).toMatchObject({
      type: 'status',
      content: '🔧 Running tool: file_read',
      statusType: STATUS_TYPE.TOOL_RUNNING,
    });
    expect(ctx.pendingEvents[1]).toMatchObject({
      type: 'tool_call',
      toolCall: {
        id: 'tc-1',
        name: 'file_read',
        arguments: { path: '/a' },
        status: 'running',
      },
    });
  });

  it('生图工具 ⇒ 追加图像生成进度状态', () => {
    const { ctx } = makeCtx();
    emitToolCallStart(
      TOOL_NAME_CONSTANTS.image_generate,
      'tc-2',
      { args: {} },
      ctx
    );
    const statuses = ctx.pendingEvents
      .filter((c) => c.type === 'status')
      .map((c) => c.content);
    expect(statuses).toEqual([
      `🔧 Running tool: ${TOOL_NAME_CONSTANTS.image_generate}`,
      '🎨 AI is generating an image...',
    ]);
  });

  it('图像分析工具 ⇒ 追加分析进度状态；未知工具 ⇒ 不追加', () => {
    const { ctx } = makeCtx();
    emitToolCallStart(
      TOOL_NAME_CONSTANTS.image_analysis,
      'tc-3',
      { args: {} },
      ctx
    );
    expect(ctx.pendingEvents.filter((c) => c.type === 'status')).toHaveLength(
      2
    );

    const plain = makeCtx();
    emitToolCallStart('grep', 'tc-4', undefined, plain.ctx);
    expect(
      plain.ctx.pendingEvents.filter((c) => c.type === 'status')
    ).toHaveLength(1);
    expect(plain.ctx.pendingEvents[1].toolCall?.arguments).toEqual({});
  });

  it('文件写入工具 ⇒ 缓存旧内容（供 end 计算 diff）', () => {
    const { ctx } = makeCtx();
    const dir = mkdtempSync(join(tmpdir(), 'coreapi-start-'));
    const file = join(dir, 'a.txt');
    writeFileSync(file, 'old', 'utf-8');
    emitToolCallStart('file_write', 'tc-5', { args: { file_path: file } }, ctx);
    expect(ctx.fileOldContentCache.get(file)).toBe('old');
  });

  it('文件不存在 ⇒ 不写入缓存（读取失败不阻断）', () => {
    const { ctx } = makeCtx();
    emitToolCallStart(
      'file_write',
      'tc-6',
      { args: { file_path: join(tmpdir(), 'definitely-missing-xyz.txt') } },
      ctx
    );
    expect(ctx.fileOldContentCache.size).toBe(0);
  });
});

/** 会话工作区指向指定目录（交付物允许目录校验用） */
function workspaceChatManager(dir: string) {
  return {
    getSessions: () => [{ id: 's1', metadata: { workspacePath: dir } }],
    persistSessionMetadata: async () => {},
  };
}

describe('emitToolCallEnd', () => {
  it('成功且无缓存结果 ⇒ 完成状态 + 完成卡片（result 缺省）', () => {
    const { ctx } = makeCtx();
    emitToolCallEnd('grep', 'tc-1', { ok: true }, ctx);

    expect(ctx.pendingEvents[0]).toMatchObject({
      type: 'status',
      content: '✅ Tool grep completed',
      statusType: STATUS_TYPE.TOOL_COMPLETED,
    });
    expect(ctx.pendingEvents[1].toolCall).toMatchObject({
      id: 'tc-1',
      status: 'completed',
      result: undefined,
    });
  });

  it('失败 ⇒ 状态带失败原因（去掉「失败: 」前缀）+ failed 卡片', () => {
    const { ctx } = makeCtx();
    emitToolCallEnd(
      'grep',
      'tc-2',
      { ok: false, message: '失败: 权限不足' },
      ctx
    );
    expect(ctx.pendingEvents[0]).toMatchObject({
      content: '❌ Tool grep failed — 权限不足',
      statusType: STATUS_TYPE.TOOL_FAILED,
    });
    expect(ctx.pendingEvents[1].toolCall?.status).toBe('failed');
  });

  it('文件写入成功 ⇒ 提取路径；非允许目录/不存在不登记交付物；读取失败也清理缓存', () => {
    const { ctx, artifacts } = makeCtx();
    // 路径提取正则只认 Windows 绝对路径（生产实现如此）⇒ 用合成路径，保证跨平台可判
    const winPath = 'C:\\tmp\\coreapi-end\\b.txt';
    ctx.fileOldContentCache.set(winPath, 'old');

    emitToolCallEnd(
      'file_write',
      'tc-3',
      { ok: true, result: `已写入 ${winPath}` },
      ctx
    );

    expect(ctx.pendingEvents[1].toolCall?.arguments).toEqual({
      file_path: winPath,
    });
    // 合成路径不存在且越界 ⇒ 交付物不登记（阶段 3 边界补齐）
    expect(artifacts).toHaveLength(0);
    // 该合成路径在磁盘上不存在 ⇒ diff 读取失败（被 catch），但仍必须清理缓存
    expect(ctx.fileOldContentCache.has(winPath)).toBe(false);
    expect(ctx.pendingFileDiffs).toEqual([]);
  });

  it.skipIf(process.platform !== 'win32')(
    '文件写入成功且文件真实存在（允许目录内）⇒ 登记交付物 + 产出 unified diff',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'coreapi-end-'));
      try {
        const { ctx, artifacts } = makeCtx({
          chatManager: workspaceChatManager(dir),
        });
        const file = join(dir, 'b.txt');
        writeFileSync(file, 'new', 'utf-8');
        ctx.fileOldContentCache.set(file, 'old');

        emitToolCallEnd(
          'file_write',
          'tc-3b',
          { ok: true, result: `已写入 ${file}` },
          ctx
        );

        expect(ctx.pendingEvents[1].toolCall?.arguments).toEqual({
          file_path: file,
        });
        expect(artifacts).toHaveLength(1);
        expect(ctx.pendingFileDiffs).toEqual([
          { file, diff: '-a\n+b', additions: 1, deletions: 1 },
        ]);
        expect(ctx.fileOldContentCache.has(file)).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  it.skipIf(process.platform !== 'win32')(
    '同一文件本轮多次编辑 ⇒ 只保留一条净 diff（基线为首轮旧内容）；改回原样则移除',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'coreapi-net-diff-'));
      try {
        const file = join(dir, 'net.txt');
        writeFileSync(file, 'v0', 'utf-8');
        const calls: Array<{ oldContent: string; newContent: string }> = [];
        const { ctx } = makeCtx({
          chatManager: workspaceChatManager(dir),
          roundFileBaseCache: new Map<string, string>(),
          computeUnifiedDiff: (
            oldContent: string,
            newContent: string,
            filePath?: string
          ) => {
            calls.push({ oldContent, newContent });
            return oldContent === newContent
              ? { diff: '', additions: 0, deletions: 0 }
              : {
                  diff: `-${oldContent}\n+${newContent}`,
                  additions: 1,
                  deletions: 1,
                  filePath,
                };
          },
        });

        emitToolCallStart(
          'file_write',
          't1',
          { args: { file_path: file } },
          ctx
        );
        writeFileSync(file, 'v1', 'utf-8');
        emitToolCallEnd(
          'file_write',
          't1',
          { ok: true, result: `已写入 ${file}` },
          ctx
        );
        expect(ctx.pendingFileDiffs).toHaveLength(1);

        emitToolCallStart(
          'file_write',
          't2',
          { args: { file_path: file } },
          ctx
        );
        writeFileSync(file, 'v2', 'utf-8');
        emitToolCallEnd(
          'file_write',
          't2',
          { ok: true, result: `已写入 ${file}` },
          ctx
        );
        expect(ctx.pendingFileDiffs).toHaveLength(1);
        expect(ctx.pendingFileDiffs[0]?.diff).toBe('-v0\n+v2');
        expect(calls.at(-1)).toEqual({ oldContent: 'v0', newContent: 'v2' });

        emitToolCallStart(
          'file_write',
          't3',
          { args: { file_path: file } },
          ctx
        );
        writeFileSync(file, 'v0', 'utf-8');
        emitToolCallEnd(
          'file_write',
          't3',
          { ok: true, result: `已写入 ${file}` },
          ctx
        );
        expect(ctx.pendingFileDiffs).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  it('office:edit 完成但文件不在允许目录内 ⇒ 不登记交付物', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coreapi-outside-'));
    try {
      const file = join(dir, 'outside.docx');
      writeFileSync(file, 'hello');
      const { ctx, artifacts } = makeCtx();
      emitToolCallEnd(
        'office:edit',
        'tc-outside',
        {
          ok: true,
          result: {
            success: true,
            file,
            saveMode: 'overwrite',
            overwritten: true,
          },
        },
        ctx
      );
      expect(artifacts).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tool:completed 缓存命中 ⇒ 结果注入完成卡片并出栈', () => {
    const { ctx } = makeCtx();
    ctx.toolResultCache.set('tc-4', { rows: 2 });
    emitToolCallEnd('grep', 'tc-4', { ok: true }, ctx);
    expect(ctx.pendingEvents[1].toolCall?.result).toEqual({
      success: true,
      data: { rows: 2 },
    });
    expect(ctx.toolResultCache.has('tc-4')).toBe(false);
  });

  it('create_project 命中缓存 ⇒ 注入导航建议元数据', () => {
    const { ctx } = makeCtx();
    ctx.toolResultCache.set('tc-5', JSON.stringify({ projectId: 'p-9' }));
    emitToolCallEnd(
      TOOL_NAME_CONSTANTS.create_project,
      'tc-5',
      { ok: true },
      ctx
    );
    expect(ctx.pendingEvents[1]._meta).toEqual({
      action: 'suggest_navigate',
      target: '/projects?open=p-9',
      label: '查看项目',
    });
  });

  it('create_project ⇒ 会话未绑定项目时写入 metadata 并持久化', () => {
    const persisted: unknown[] = [];
    const session = { id: 's1', metadata: {} as Record<string, unknown> };
    const { ctx } = makeCtx({
      chatManager: {
        getSessions: () => [session],
        persistSessionMetadata: async (s: unknown) => {
          persisted.push(s);
        },
      },
    });

    ctx.toolResultCache.set('tc-6', JSON.stringify({ projectId: 'p-10' }));
    emitToolCallEnd(
      TOOL_NAME_CONSTANTS.create_project,
      'tc-6',
      { ok: true },
      ctx
    );
    expect(session.metadata['projectId']).toBe('p-10');
    expect(persisted).toEqual([session]);
  });

  it('会话已绑定项目 ⇒ 不覆盖', () => {
    const persisted: unknown[] = [];
    const session = {
      id: 's1',
      metadata: { projectId: 'existing' } as Record<string, unknown>,
    };
    const { ctx } = makeCtx({
      chatManager: {
        getSessions: () => [session],
        persistSessionMetadata: async (s: unknown) => {
          persisted.push(s);
        },
      },
    });

    ctx.toolResultCache.set('tc-7', JSON.stringify({ projectId: 'p-new' }));
    emitToolCallEnd(
      TOOL_NAME_CONSTANTS.create_project,
      'tc-7',
      { ok: true },
      ctx
    );
    expect(session.metadata['projectId']).toBe('existing');
    expect(persisted).toEqual([]);
  });

  it('doc_generate 成功 ⇒ 登记交付物（主文件 + PDF，added）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coreapi-docgen-'));
    try {
      const filePath = join(dir, 'report.docx');
      const pdfPath = join(dir, 'report.pdf');
      writeFileSync(filePath, 'doc');
      writeFileSync(pdfPath, '%PDF-');
      const { ctx, artifacts } = makeCtx({
        chatManager: workspaceChatManager(dir),
      });
      emitToolCallEnd(
        TOOL_NAME_CONSTANTS.doc_generate,
        'tc-doc-1',
        {
          ok: true,
          result: {
            success: true,
            fileName: 'report.docx',
            filePath,
            type: 'docx',
            size: 3,
            pdfPath,
          },
        },
        ctx
      );
      expect(artifacts).toHaveLength(1);
      expect(artifacts[0]!.payload).toMatchObject({
        type: 'report',
        summary: '生成 report.docx 与 PDF',
        files: [filePath, pdfPath],
        change: 'added',
        afterBytes: 3,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('office:edit 成功 ⇒ 登记净变化（modified / 字节 / 摘要）；超大文件标 oversized 且不算 diff', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coreapi-office-edit-'));
    try {
      const small = join(dir, 'a.docx');
      writeFileSync(small, 'hello');
      const { ctx, artifacts } = makeCtx({
        chatManager: workspaceChatManager(dir),
      });
      emitToolCallEnd(
        'office:edit',
        'tc-edit-1',
        {
          ok: true,
          result: {
            success: true,
            file: small,
            saveMode: 'overwrite',
            overwritten: true,
            changeSummary: {
              mode: 'text',
              summary: '文本级变更：+1 行 / -1 行',
              beforeBytes: 3,
              afterBytes: 5,
            },
          },
        },
        ctx
      );
      expect(artifacts).toHaveLength(1);
      expect(artifacts[0]!.payload).toMatchObject({
        type: 'report',
        summary: '编辑 a.docx：文本级变更：+1 行 / -1 行',
        files: [small],
        change: 'modified',
        beforeBytes: 3,
        afterBytes: 5,
      });
      expect(ctx.pendingFileDiffs).toEqual([]);

      const big = join(dir, 'big.docx');
      writeFileSync(big, Buffer.alloc(MAX_WORKSPACE_CHANGE_FILE_BYTES + 1));
      const second = makeCtx({
        chatManager: workspaceChatManager(dir),
      });
      emitToolCallEnd(
        'office:edit',
        'tc-edit-2',
        {
          ok: true,
          result: {
            success: true,
            file: big,
            saveMode: 'copy',
            overwritten: false,
            changeSummary: {
              mode: 'text',
              summary: 'x',
              beforeBytes: 0,
              afterBytes: MAX_WORKSPACE_CHANGE_FILE_BYTES + 1,
            },
          },
        },
        second.ctx
      );
      expect(second.artifacts).toHaveLength(1);
      expect(second.artifacts[0]!.payload).toMatchObject({
        files: [big],
        change: 'added',
        oversized: true,
      });
      expect(second.ctx.pendingFileDiffs).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('office:edit 失败 ⇒ 不登记交付物', () => {
    const { ctx, artifacts } = makeCtx();
    emitToolCallEnd(
      'office:edit',
      'tc-edit-fail',
      {
        ok: false,
        message: '失败: OOXML 结构校验失败',
        result: { success: false, file: '/tmp/never.docx' },
      },
      ctx
    );
    expect(artifacts).toEqual([]);
  });
});
