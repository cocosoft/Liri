/**
 * Notebook 子系统单元测试
 * 覆盖 NotebookImpl、NotebookManager、NotebookToolImpl
 */

import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import {
  unlinkSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  mkdirSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';

import { NotebookImpl } from '@openliri/tool-office';
import { CodeCellImpl, MarkdownCellImpl } from '@openliri/tool-office';
import { NotebookManager } from '@openliri/tool-code/notebook/NotebookManager';
import { CellExecutionState, type CodeCell } from '@openliri/tool-office';
import { NotebookToolImpl } from '@openliri/tool-code/notebook/NotebookToolImpl';
import { REPLToolImpl } from '@openliri/tool-code/repl/REPLToolImpl';
import { REPLSessionStatus } from '@openliri/tool-code/repl/types/REPLTool';
import { replSessionManager } from '@openliri/tool-code/repl/REPLSessionManager';
import { NotebookToolAdapter } from '@openliri/tool-code';
import { FileRegistry } from '@openliri/service/services/file/FileRegistry';
import { notebookManager } from '@openliri/tool-code/notebook/NotebookManager';
import { JupyterNotebookConverter } from '@openliri/tool-office';
import { notebookCommand } from '../../src/commands/tools/dev/notebook.js';

// bun 运行时全局 Bun 的 sleep API（src/ink/ink/global.d.ts 的全局 Bun 声明
// 仅含 stringWidth/wrapAnsi/file，此处按需补充本文件用到的子集）
declare const Bun: { sleep(ms: number): Promise<void> };

describe('NotebookImpl', () => {
  it('创建 Notebook 实例', () => {
    const nb = new NotebookImpl('nb-1', 'Test Notebook');
    expect(nb.id).toBe('nb-1');
    expect(nb.name).toBe('Test Notebook');
    expect(nb.cells.length).toBe(0);
    expect(nb.version).toBe('1.0.0');
  });

  it('添加代码单元格', () => {
    const nb = new NotebookImpl('nb-1', 'Test');
    const cell = new CodeCellImpl('c1', 'console.log("hello")', 'javascript');

    nb.addCell(cell);
    expect(nb.cells.length).toBe(1);
    expect(nb.cells[0].type).toBe('code');
    expect((nb.cells[0] as any).code).toBe('console.log("hello")');
  });

  it('添加 Markdown 单元格', () => {
    const nb = new NotebookImpl('nb-1', 'Test');
    const cell = new MarkdownCellImpl('c1', '# Title');

    nb.addCell(cell);
    expect(nb.cells.length).toBe(1);
    expect(nb.cells[0].type).toBe('markdown');
    expect((nb.cells[0] as any).content).toBe('# Title');
  });

  it('插入单元格到指定位置', () => {
    const nb = new NotebookImpl('nb-1', 'Test');
    nb.addCell(new CodeCellImpl('c1', 'code1', 'js'));
    nb.addCell(new CodeCellImpl('c3', 'code3', 'js'));

    nb.insertCell(1, new CodeCellImpl('c2', 'code2', 'js'));
    expect(nb.cells.length).toBe(3);
    expect((nb.cells[1] as any).code).toBe('code2');
  });

  it('删除单元格', () => {
    const nb = new NotebookImpl('nb-1', 'Test');
    nb.addCell(new CodeCellImpl('c1', 'code1', 'js'));
    nb.addCell(new CodeCellImpl('c2', 'code2', 'js'));

    const removed = nb.removeCell('c1');
    expect(removed).toBe(true);
    expect(nb.cells.length).toBe(1);
    expect((nb.cells[0] as any).code).toBe('code2');
  });

  it('删除不存在的单元格返回 false', () => {
    const nb = new NotebookImpl('nb-1', 'Test');
    nb.addCell(new CodeCellImpl('c1', 'code1', 'js'));

    expect(nb.removeCell('nonexistent')).toBe(false);
  });

  it('获取单元格', () => {
    const nb = new NotebookImpl('nb-1', 'Test');
    nb.addCell(new CodeCellImpl('c1', 'code1', 'js'));
    nb.addCell(new CodeCellImpl('c2', 'code2', 'js'));

    const cell = nb.getCell('c1');
    expect(cell).toBeDefined();
    expect((cell as any).code).toBe('code1');

    const missing = nb.getCell('nonexistent');
    expect(missing).toBeUndefined();
  });

  it('更新单元格', () => {
    const nb = new NotebookImpl('nb-1', 'Test');
    nb.addCell(new CodeCellImpl('c1', 'code1', 'js'));

    const updated = nb.updateCell('c1', {
      code: 'updated_code',
    } as Partial<CodeCell>);
    expect(updated).toBe(true);
    expect((nb.cells[0] as any).code).toBe('updated_code');
  });

  it('序列化为 JSON', () => {
    const nb = new NotebookImpl('nb-1', 'Test');
    nb.addCell(new CodeCellImpl('c1', 'console.log("hi")', 'javascript'));

    const json = nb.toJSON();
    expect(json.id).toBe('nb-1');
    expect(json.name).toBe('Test');
    expect(json.cells.length).toBe(1);
    expect(json.cells[0].id).toBe('c1');
  });

  it('从 JSON 反序列化', () => {
    const json = {
      id: 'nb-import',
      name: 'Imported',
      cells: [
        {
          id: 'c1',
          type: 'code',
          code: 'print(1)',
          language: 'python',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          metadata: {},
          executionState: 'idle',
        },
        {
          id: 'c2',
          type: 'markdown',
          content: '# Docs',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          metadata: {},
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      metadata: {},
      version: '1.0.0',
      path: '',
    };

    const nb = NotebookImpl.fromJSON(json);
    expect(nb.id).toBe('nb-import');
    expect(nb.cells.length).toBe(2);
    expect(nb.cells[0].type).toBe('code');
    expect(nb.cells[1].type).toBe('markdown');
  });

  it('更新时间戳', () => {
    const nb = new NotebookImpl('nb-1', 'Test');
    const before = nb.updatedAt.getTime();

    // 等待一下确保时间变化
    nb.addCell(new CodeCellImpl('c1', 'code', 'js'));
    expect(nb.updatedAt.getTime()).toBeGreaterThanOrEqual(before);
  });
});

describe('CodeCellImpl', () => {
  it('创建代码单元格', () => {
    const cell = new CodeCellImpl('c1', 'print("hello")', 'python');
    expect(cell.type).toBe('code');
    expect(cell.code).toBe('print("hello")');
    expect(cell.language).toBe('python');
    expect(cell.executionState).toBe(CellExecutionState.IDLE);
  });

  it('添加输出', () => {
    const cell = new CodeCellImpl('c1', 'print(1)', 'python');
    cell.addOutput({ type: 'text', content: '1', metadata: {} });
    expect(cell.output).toBeDefined();
    expect(cell.output!.length).toBe(1);
    expect(cell.output![0].content).toBe('1');

    cell.clearOutput();
    expect(cell.output!.length).toBe(0);
  });

  it('设置执行状态', () => {
    const cell = new CodeCellImpl('c1', 'print(1)', 'python');
    cell.executionState = CellExecutionState.RUNNING;
    expect(cell.executionState).toBe(CellExecutionState.RUNNING);
  });
});

describe('MarkdownCellImpl', () => {
  it('创建 Markdown 单元格', () => {
    const cell = new MarkdownCellImpl('c1', '# Hello');
    expect(cell.type).toBe('markdown');
    expect(cell.content).toBe('# Hello');
  });

  it('更新渲染内容', () => {
    const cell = new MarkdownCellImpl('c1', '# Title');
    cell.updateRenderedContent('<h1>Title</h1>');
    expect(cell.renderedContent).toBe('<h1>Title</h1>');
  });
});

describe('NotebookManager', () => {
  const testDir = join(tmpdir(), `pyapp-notebook-test-${randomUUID()}`);
  let manager: NotebookManager;

  beforeEach(() => {
    manager = new NotebookManager(testDir);
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      try {
        rmSync(testDir, { recursive: true, force: true });
      } catch {} /* 清理临时目录, 忽略错误 */
    }
  });

  it('创建 Notebook 管理器', () => {
    expect(manager).toBeDefined();
  });

  it('创建 Notebook', () => {
    const nb = manager.createNotebook('test-nb');
    expect(nb).toBeDefined();
    expect(nb.name).toBe('test-nb');
    expect(nb.id).toContain('notebook-');
  });

  it('获取所有 Notebook', () => {
    manager.createNotebook('nb-1');
    manager.createNotebook('nb-2');

    const notebooks = manager.getNotebooks();
    expect(notebooks.length).toBe(2);
  });

  it('保存和加载 Notebook', () => {
    const nb = manager.createNotebook('persist-test') as NotebookImpl;
    nb.addCell(new CodeCellImpl('c1', 'print("hello")', 'python'));

    manager.saveNotebook(nb);
    const path = join(testDir, 'persist-test.ipynb');
    expect(existsSync(path)).toBe(true);

    const loaded = manager.openNotebook(path);
    expect(loaded.name).toBe('persist-test');
    expect(loaded.cells.length).toBe(1);
  });

  it('拒绝非 .ipynb 扩展名的打开/另存路径', () => {
    const nb = manager.createNotebook('x') as NotebookImpl;
    expect(() => manager.openNotebook(join(testDir, 'x.txt'))).toThrow();
    expect(() => manager.saveNotebookAs(nb, join(testDir, 'x.txt'))).toThrow();
  });

  it('同一路径重复打开复用 notebook id，且原子写入不遗留临时文件', () => {
    const nb = manager.createNotebook('dedupe') as NotebookImpl;
    manager.saveNotebook(nb);
    const path = join(testDir, 'dedupe.ipynb');
    const first = manager.openNotebook(path);
    const second = manager.openNotebook(path);
    expect(second.id).toBe(first.id);
    const tempFiles = readdirSync(testDir).filter((f) => f.endsWith('.tmp'));
    expect(tempFiles).toEqual([]);
  });

  it('标准 ipynb 在新管理器实例中保持稳定 notebook id（跨重启）', () => {
    const nb = manager.createNotebook('stable') as NotebookImpl;
    manager.saveNotebook(nb);
    const path = join(testDir, 'stable.ipynb');
    const m2 = new NotebookManager(testDir);
    const m3 = new NotebookManager(testDir);
    const id2 = m2.openNotebook(path).id;
    const id3 = m3.openNotebook(path).id;
    expect(id2).toBe(id3);
    expect(id2.startsWith('notebook-')).toBe(true);
  });
});

describe('NotebookToolImpl.executeCell (P0-1 REPL 会话修复)', () => {
  let tool: NotebookToolImpl;
  let startSpy: ReturnType<typeof spyOn>;
  let execSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    // 前置条件（用例自身断言的就是「无会话时新建」）：`replSessionManager` 是**进程级单例**，
    // 别的文件（如 `repl.integration.test.ts`）留下的 STOPPED 会话会随文件执行顺序带进来，
    // 使「新建 1 个」变成 2 个（ubuntu 增量选择下必现）。
    replSessionManager.clearSessions();
    tool = new NotebookToolImpl();
    // mock REPL：startREPL 创建 RUNNING 会话；executeCode 直接成功
    startSpy = spyOn(REPLToolImpl.prototype, 'startREPL').mockImplementation(
      async (language: string) => {
        const s = replSessionManager.createSession(language);
        s.setStatus(REPLSessionStatus.RUNNING);
        return s;
      }
    );
    execSpy = spyOn(REPLToolImpl.prototype, 'executeCode').mockImplementation(
      async () => ({
        success: true,
        output: 'ok',
        executionTime: 1,
      })
    );
  });

  afterEach(() => {
    startSpy.mockRestore();
    execSpy.mockRestore();
    replSessionManager.clearSessions();
  });

  it('无会话时新建 REPL 会话', async () => {
    const cell = new CodeCellImpl('c1', 'print(1)', 'python');
    const result = await tool.executeCell(cell);
    expect(result.success).toBe(true);
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(replSessionManager.getSessionCount()).toBe(1);
  });

  it('复用 RUNNING 会话，不重复 startREPL', async () => {
    const cell1 = new CodeCellImpl('c1', 'print(1)', 'python');
    const cell2 = new CodeCellImpl('c2', 'print(2)', 'python');
    await tool.executeCell(cell1);
    await tool.executeCell(cell2);
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(replSessionManager.getSessionCount()).toBe(1);
  });

  it('STOPPED 会话不被复用，自动重建（P0-1 核心回归）', async () => {
    // 预置一个 STOPPED 会话，模拟 REPL 60s 超时后的状态
    const stopped = replSessionManager.createSession('python');
    stopped.setStatus(REPLSessionStatus.STOPPED);

    const cell = new CodeCellImpl('c1', 'print(1)', 'python');
    const result = await tool.executeCell(cell);
    expect(result.success).toBe(true);
    // 不复用 STOPPED 会话，而是重新 startREPL
    expect(startSpy).toHaveBeenCalledTimes(1);
    // STOPPED 残留 + 新建 RUNNING
    expect(replSessionManager.getSessionCount()).toBe(2);
  });

  it('并发 executeCell 被串行化，不会交错进入同一 REPL 会话', async () => {
    let resolveFirst!: () => void;
    let callCount = 0;
    execSpy.mockImplementation(async () => {
      callCount += 1;
      if (callCount === 1) {
        await new Promise<void>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return { success: true, output: `ok-${callCount}`, executionTime: 1 };
    });
    const cell1 = new CodeCellImpl('c1', 'print(1)', 'python');
    const cell2 = new CodeCellImpl('c2', 'print(2)', 'python');

    const p1 = tool.executeCell(cell1);
    const p2 = tool.executeCell(cell2);
    await new Promise((r) => setTimeout(r, 0));
    expect(callCount).toBe(1);

    resolveFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(callCount).toBe(2);
    expect(r1.success).toBe(true);
    expect(r2.success).toBe(true);
  });

  it('不同 notebook 的 kernel 按归属键隔离，同 notebook 复用会话', async () => {
    startSpy.mockImplementation(
      async (language: string, options: Record<string, unknown> = {}) => {
        const s = replSessionManager.createSession(language, options);
        s.setStatus(REPLSessionStatus.RUNNING);
        return s;
      }
    );
    const cellA = new CodeCellImpl('c-a', 'a = 1', 'python');
    const cellB = new CodeCellImpl('c-b', 'b = 2', 'python');

    await tool.executeCell(cellA, 'nb-a');
    await tool.executeCell(cellB, 'nb-b');
    expect(startSpy).toHaveBeenCalledTimes(2);
    expect(replSessionManager.getSessionCount()).toBe(2);

    await tool.executeCell(cellA, 'nb-a');
    expect(startSpy).toHaveBeenCalledTimes(2);
  });

  it('闲置超过 10min 的会话在下次执行时被回收（N-2 常驻泄漏回归）', async () => {
    // 预置一个 11min 无活动的 RUNNING 会话（模拟泄漏场景）
    const idle = replSessionManager.createSession('python');
    idle.setStatus(REPLSessionStatus.RUNNING);
    (idle as any).lastActivity = new Date(Date.now() - 11 * 60 * 1000);

    // mock stopREPL 为真实移除（原实现会 removeSession）
    const stopSpy = spyOn(
      REPLToolImpl.prototype,
      'stopREPL'
    ).mockImplementation(async (s: any) => {
      replSessionManager.removeSession(s.id);
    });

    try {
      const cell = new CodeCellImpl('c1', 'print(1)', 'python');
      const result = await tool.executeCell(cell);

      // 闲置会话被回收：stopREPL 收到 idle 会话
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(stopSpy.mock.calls[0][0]).toBe(idle);
      // 回收后无 RUNNING 可复用，重新 startREPL
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(result.success).toBe(true);
      // 会话数量不净增长：idle 回收 + 新建 1
      expect(replSessionManager.getSessionCount()).toBe(1);
    } finally {
      stopSpy.mockRestore();
    }
  });
});

describe('Notebook Feature 开关 (P0-2)', () => {
  it('feature 关闭时 /notebook 命令禁用（命令层/工具层一致性）', async () => {
    const prev = process.env.FEATURE_NOTEBOOK;
    // D1 接线（2026-10-11）：coding 变体下 `NOTEBOOK` **默认开** ⇒ 用 env 覆盖（最高优先层）
    // 显式关闭，以继续覆盖"禁用分支"，而非依赖旧默认值。
    process.env.FEATURE_NOTEBOOK = 'false';
    try {
      // load 为 Command 接口可选属性、execute 需 context 参数：非空断言 + 空 context
      const cmd = await notebookCommand.load!();
      const result = await cmd.execute!('', {});
      expect(result.success).toBe(false);
      expect(result.error).toContain('Notebook 功能未启用');
    } finally {
      if (prev === undefined) delete process.env.FEATURE_NOTEBOOK;
      else process.env.FEATURE_NOTEBOOK = prev;
    }
  });

  it('feature 开启时命令放行（help 分支可执行）', async () => {
    const prev = process.env.FEATURE_NOTEBOOK;
    process.env.FEATURE_NOTEBOOK = 'true';
    try {
      const cmd = await notebookCommand.load!();
      const result = await cmd.execute!('', {});
      expect(result.success).toBe(true);
      expect(result.message).toContain('notebook help');
    } finally {
      if (prev === undefined) delete process.env.FEATURE_NOTEBOOK;
      else process.env.FEATURE_NOTEBOOK = prev;
    }
  });
});

describe('Notebook 导出存储 (P0-3)', () => {
  it('导出注册到 notebook zone 的 exports 子目录', async () => {
    const spy = spyOn(FileRegistry.prototype, 'registerFile').mockResolvedValue(
      {
        action: 'created',
        fileId: 'x',
        savedPath: '/tmp/x.md',
        savedName: 'x.md',
        originalName: 'x.md',
        md5: 'abc',
      }
    );
    try {
      const adapter = new NotebookToolAdapter();
      const created = (await adapter.execute(
        { action: 'create', name: 'p0-3-test' },
        {} as any
      )) as any;
      const notebookId = created.data?.notebookId as string | undefined;
      expect(notebookId).toBeDefined();

      const exported = (await adapter.execute(
        { action: 'export', notebookId, format: 'markdown' },
        {} as any
      )) as any;

      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ storeZone: 'notebook', subDir: 'exports' })
      );
      expect(exported.data).toMatchObject({
        format: 'markdown',
        fileId: 'x',
        savedPath: '/tmp/x.md',
      });
      expect(exported.data.content).toBeUndefined();
    } finally {
      spy.mockRestore();
      notebookManager.clearNotebooks();
    }
  });
});

describe('JupyterNotebookConverter (P1-1 标准 nbformat 对齐)', () => {
  it('isJupyterFormat 识别标准 nbformat（cell_type）与自定义格式（type）', () => {
    expect(
      JupyterNotebookConverter.isJupyterFormat({ nbformat: 4, cells: [] })
    ).toBe(true);
    expect(
      JupyterNotebookConverter.isJupyterFormat({
        cells: [{ cell_type: 'code' }],
      })
    ).toBe(true);
    expect(
      JupyterNotebookConverter.isJupyterFormat({
        id: 'x',
        cells: [{ type: 'code' }],
      })
    ).toBe(false);
  });

  it('toJupyter 输出标准 nbformat 4.x（cell_type/source 行数组）', () => {
    const nb = new NotebookImpl('nb-1', 'Test');
    nb.addCell(new CodeCellImpl('c1', 'print(1)', 'python'));
    nb.addCell(new MarkdownCellImpl('c2', '# Title'));
    const j = JupyterNotebookConverter.toJupyter(nb) as any;
    expect(j.nbformat).toBe(4);
    expect(j.cells[0].cell_type).toBe('code');
    expect(j.cells[0].source.join('')).toBe('print(1)');
    expect(j.cells[1].cell_type).toBe('markdown');
    expect(j.cells[1].source.join('')).toBe('# Title');
  });

  it('toJupyter 满足 nbformat.validate 必填（cell.id + kernelspec.display_name）', () => {
    const nb = new NotebookImpl('nb-1', 'Test');
    nb.addCell(new CodeCellImpl('c1', 'print(1)', 'python'));
    nb.addCell(new MarkdownCellImpl('c2', '# Title'));
    const j = JupyterNotebookConverter.toJupyter(nb) as any;
    // cell 必须带 id（nbformat 5.x 起为硬性要求）
    expect(j.cells[0].id).toBe('c1');
    expect(j.cells[1].id).toBe('c2');
    // 内部默认 kernelspec 仅有 language/name，必须补齐 display_name
    expect(j.metadata.kernelspec.display_name).toBe('Python 3');
    expect(j.metadata.kernelspec.language).toBe('python');
  });

  it('fromJupyter → toJupyter roundtrip 保留内容', () => {
    const nb = new NotebookImpl('nb-1', 'RT');
    nb.addCell(new CodeCellImpl('c1', 'x = 1', 'python'));
    nb.addCell(new MarkdownCellImpl('c2', '## Doc'));
    const back = JupyterNotebookConverter.fromJupyter(
      JupyterNotebookConverter.toJupyter(nb)
    );
    expect(back.cells.length).toBe(2);
    expect(back.cells[0].type).toBe('code');
    expect((back.cells[0] as any).code).toBe('x = 1');
    expect(back.cells[1].type).toBe('markdown');
    expect((back.cells[1] as any).content).toBe('## Doc');
  });

  it('fromJupyter → toJupyter 保留 cell id、execution_count、输出与 raw cell', () => {
    const source = {
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {
        title: 'Roundtrip',
        kernelspec: {
          display_name: 'Python 3',
          language: 'python',
          name: 'python3',
        },
      },
      cells: [
        {
          id: 'code-1',
          cell_type: 'code',
          metadata: { tags: ['demo'] },
          execution_count: 3,
          source: ['x = 1\n', 'print(x)'],
          outputs: [
            {
              output_type: 'stream',
              name: 'stdout',
              text: ['1\n'],
            },
            {
              output_type: 'execute_result',
              execution_count: 3,
              data: { 'text/plain': ['1'] },
              metadata: {},
            },
          ],
        },
        {
          id: 'md-1',
          cell_type: 'markdown',
          metadata: {},
          source: ['# Hi'],
        },
        {
          id: 'raw-1',
          cell_type: 'raw',
          metadata: { format: 'text/plain' },
          source: ['raw text'],
        },
      ],
    };
    const nb = JupyterNotebookConverter.fromJupyter(source) as any;
    expect(nb.cells.map((c: any) => c.id)).toEqual(['code-1', 'md-1', 'raw-1']);
    expect(nb.cells[0].executionCount).toBe(3);
    expect(nb.cells[0].output?.length).toBe(2);

    const back = JupyterNotebookConverter.toJupyter(nb) as any;
    expect(back.cells[0].id).toBe('code-1');
    expect(back.cells[0].execution_count).toBe(3);
    expect(back.cells[0].outputs).toEqual(source.cells[0].outputs);
    expect(back.cells[0].metadata.originalCellType).toBeUndefined();
    expect(back.cells[1].id).toBe('md-1');
    expect(back.cells[1].metadata.originalCellType).toBeUndefined();
    expect(back.cells[2].id).toBe('raw-1');
    expect(back.cells[2].cell_type).toBe('raw');
    expect(back.cells[2].source.join('')).toBe('raw text');
  });

  it('toJupyter 将内部文本/错误输出编码为标准 outputs', () => {
    const nb = new NotebookImpl('nb-out', 'Out');
    const cell = new CodeCellImpl('c1', 'print(1)', 'python');
    cell.output = [
      { type: 'text', content: '1\n' },
      { type: 'error', content: 'boom' },
    ];
    nb.addCell(cell);
    const j = JupyterNotebookConverter.toJupyter(nb) as any;
    expect(j.cells[0].outputs[0]).toMatchObject({
      output_type: 'stream',
      name: 'stdout',
      text: ['1\n'],
    });
    expect(j.cells[0].outputs[1]).toMatchObject({
      output_type: 'error',
      ename: 'Error',
      evalue: 'boom',
    });
  });

  it('NotebookManager 保存写标准格式且可回读（含打开标准 ipynb）', () => {
    const dir = join(tmpdir(), `pyapp-notebook-p1-${randomUUID()}`);
    try {
      const manager = new NotebookManager(dir);
      const nb = manager.createNotebook('p1-test') as NotebookImpl;
      nb.addCell(new CodeCellImpl('c1', 'print("hi")', 'python'));
      manager.saveNotebook(nb);

      const raw = JSON.parse(
        readFileSync(join(dir, 'p1-test.ipynb'), 'utf8')
      ) as any;
      expect(raw.nbformat).toBe(4);
      expect(raw.cells[0].cell_type).toBe('code');
      expect(raw.cells[0].source.join('')).toBe('print("hi")');

      // 从标准文件回读
      const loaded = manager.openNotebook(join(dir, 'p1-test.ipynb'));
      expect(loaded.cells.length).toBe(1);
      expect((loaded.cells[0] as any).code).toBe('print("hi")');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('打开存量自定义格式文件后保存写回标准 nbformat（P1-1 迁移兼容）', () => {
    const dir = join(tmpdir(), `pyapp-notebook-migrate-${randomUUID()}`);
    try {
      mkdirSync(dir, { recursive: true });
      // 构造存量自定义格式（NotebookImpl.toJSON：cells[].type/createdAt，非标准）
      const legacy = new NotebookImpl('nb-legacy', '旧格式');
      legacy.addCell(new CodeCellImpl('c1', 'print(1)', 'python'));
      legacy.addCell(new MarkdownCellImpl('c2', '# Old'));
      const legacyPath = join(dir, 'legacy.ipynb');
      writeFileSync(legacyPath, JSON.stringify(legacy.toJSON()));

      const manager = new NotebookManager(dir);
      // 旧格式可正常读取（fromJSON 兜底，isJupyterFormat 识别为非标准）
      const opened = manager.openNotebook(legacyPath);
      expect(opened.cells.length).toBe(2);
      expect((opened.cells[0] as any).code).toBe('print(1)');

      // 保存后写回标准 nbformat（首次打开写回，§六 风险提示预期行为）
      manager.saveNotebook(opened);
      const saved = JSON.parse(readFileSync(legacyPath, 'utf8')) as any;
      expect(saved.nbformat).toBe(4);
      expect(saved.cells[0].cell_type).toBe('code');
      expect(saved.cells[0].source.join('')).toBe('print(1)');
      expect(saved.cells[1].cell_type).toBe('markdown');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('NotebookToolImpl 导出安全与格式（P0 修复）', () => {
  it('HTML 导出转义 notebook 名称与 markdown 内容，避免脚本注入', async () => {
    const tool = new NotebookToolImpl();
    const nb = new NotebookImpl('nb-xss', '<script>alert("name")</script>');
    nb.addCell(
      new MarkdownCellImpl(
        'c-md',
        '<img src=x onerror=alert(1)> **bold**'
      )
    );
    const html = (await tool.exportNotebook(nb, 'html')).toString('utf8');
    expect(html).not.toContain('<script>alert("name")</script>');
    expect(html).not.toContain('<img src=x onerror=alert(1)>');
    expect(html).toContain('&lt;script&gt;alert(&quot;name&quot;)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('PDF 导出返回真实 PDF 内容（不是 HTML 伪装）', async () => {
    const tool = new NotebookToolImpl();
    const nb = new NotebookImpl('nb-pdf', 'PDF Demo');
    nb.addCell(new CodeCellImpl('c1', 'print(1)', 'python'));
    const pdf = await tool.exportNotebook(nb, 'pdf');
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  });
});

describe('NotebookToolAdapter 参数契约（P1 修复）', () => {
  const adapter = new NotebookToolAdapter();

  it('action 枚举包含 executeAllCells 且声明为非并发安全', () => {
    const actionParam = adapter.params.find((p) => p.name === 'action');
    expect(actionParam?.enum).toContain('executeAllCells');
    expect(adapter.isConcurrencySafe()).toBe(false);
  });

  it('validateParams 拒绝未知 action 与缺失必填参数', () => {
    expect(adapter.validateParams({}).result).toBe(false);
    expect(adapter.validateParams({ action: 'unknown' }).result).toBe(false);
    expect(adapter.validateParams({ action: 'open' }).result).toBe(false);
    expect(
      adapter.validateParams({ action: 'export', notebookId: 'nb' }).result
    ).toBe(false);
    expect(
      adapter.validateParams({
        action: 'export',
        notebookId: 'nb',
        format: 'docx',
      }).result
    ).toBe(false);
    expect(
      adapter.validateParams({ action: 'executeCell', notebookId: 'nb' })
        .result
    ).toBe(false);
    expect(
      adapter.validateParams({
        action: 'executeCell',
        notebookId: 'nb',
        cell_index: 0,
      }).result
    ).toBe(true);
    expect(
      adapter.validateParams({ action: 'addCodeCell', notebookId: 'nb' })
        .result
    ).toBe(false);
    expect(
      adapter.validateParams({
        action: 'addCodeCell',
        notebookId: 'nb',
        code: 'x = 1',
      }).result
    ).toBe(true);
    expect(adapter.validateParams({ action: 'list' }).result).toBe(true);
  });
});

describe('NotebookToolAdapter.executeAllCells (P2-1 批量执行)', () => {
  it('批量执行所有代码单元格（跳过 markdown）', async () => {
    const startSpy = spyOn(
      REPLToolImpl.prototype,
      'startREPL'
    ).mockImplementation(async (language: string) => {
      const s = replSessionManager.createSession(language);
      s.setStatus(REPLSessionStatus.RUNNING);
      return s;
    });
    const execSpy = spyOn(
      REPLToolImpl.prototype,
      'executeCode'
    ).mockImplementation(async () => ({
      success: true,
      output: 'ok',
      executionTime: 1,
    }));
    try {
      const adapter = new NotebookToolAdapter();
      const created = (await adapter.execute(
        { action: 'create', name: 'p2-1' },
        {} as any
      )) as any;
      const notebookId = created.data?.notebookId as string | undefined;
      expect(notebookId).toBeDefined();

      await adapter.execute(
        {
          action: 'addCodeCell',
          notebookId,
          code: 'a = 1',
          language: 'python',
        },
        {} as any
      );
      await adapter.execute(
        {
          action: 'addCodeCell',
          notebookId,
          code: 'a = 2',
          language: 'python',
        },
        {} as any
      );
      await adapter.execute(
        { action: 'addMarkdownCell', notebookId, content: '# doc' },
        {} as any
      );

      const res = (await adapter.execute(
        { action: 'executeAllCells', notebookId },
        {} as any
      )) as any;
      expect(res.success).toBe(true);
      expect(res.data.total).toBe(2); // 仅代码单元格被批量执行
      expect(res.data.succeeded).toBe(2);
      expect(res.data.failed).toBe(0);
    } finally {
      startSpy.mockRestore();
      execSpy.mockRestore();
      replSessionManager.clearSessions();
      notebookManager.clearNotebooks();
    }
  });
});
