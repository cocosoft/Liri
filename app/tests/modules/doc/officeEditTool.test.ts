/**
 * T1-3（2026-12-19）：office:edit 既有文档局部编辑工具回归（注入 runner，不真启 officecli）。
 */
import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOfficeEditTool } from '@openliri/office/doc/edit/OfficeEditTool';
import { createNativeDocx, createNativeXlsx } from '@openliri/tool-office';

const CTX = {} as never;

describe('office:edit（T1-3 既有文档局部编辑）', () => {
  let dir = '';
  let outDir = '';
  let source = '';

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-edit-'));
    outDir = join(dir, 'out');
    source = createNativeDocx('原始文档', '# 标题\n\n原始正文', dir).filePath;
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('set：复制副本、执行 officecli、save 并校验；原文件字节不变', async () => {
    const before = readFileSync(source);
    const calls: string[][] = [];
    const tool = createOfficeEditTool({
      isAvailable: async () => true,
      resolveOutputDir: () => outDir,
      runner: async (args) => {
        calls.push(args);
        return { ok: true, stdout: '{"ok":true}' };
      },
    });
    const r = await tool.execute(
      {
        file_path: source,
        op: 'set',
        path: '/body/p[1]',
        props: { text: '新内容', bold: true },
      },
      CTX
    );
    expect(r.status).toBe('success');
    const data = r.data as { filePath: string; sourcePath: string };
    expect(data.filePath).toBe(join(outDir, '原始文档-edited.docx'));
    expect(data.sourcePath).toBe(source);
    expect(existsSync(data.filePath)).toBe(true);
    expect(readFileSync(source).equals(before)).toBe(true);
    // 阶段 2：先取基线视图并释放源文件句柄，再对同目录临时文件（保扩展名）执行编辑/保存/视图/关闭
    expect(calls[0]).toEqual(['view', source, 'text']);
    expect(calls[1]).toEqual(['close', source, '--json']);
    const tmpPath = calls[2]?.[1] ?? '';
    expect(tmpPath).toContain('原始文档-edited.tmp-');
    expect(tmpPath.endsWith('.docx')).toBe(true);
    expect(calls[2]).toEqual([
      'set',
      tmpPath,
      '/body/p[1]',
      '--prop',
      'text=新内容',
      '--prop',
      'bold=true',
      '--json',
    ]);
    expect(calls[3]).toEqual(['save', tmpPath, '--json']);
    expect(calls[4]).toEqual(['view', tmpPath, 'text']);
    expect(calls[5]).toEqual(['close', tmpPath, '--json']);
    // OFF-DSH-44/45：编辑副本后输出附带视觉检查下一步提示
    expect(String(r.output)).toContain('document_render');
    expect(String(r.output)).toContain('attachToContext=true');
  });

  it('visual_check：编辑后尝试渲染第 1 页并如实提示（缺引擎未执行）', async () => {
    const xlsxSource = createNativeXlsx(
      '表格',
      '| A | B |\n|---|---|\n| 1 | 2 |',
      dir
    ).filePath;
    const tool = createOfficeEditTool({
      isAvailable: async () => true,
      resolveOutputDir: () => outDir,
      runner: async () => ({ ok: true, stdout: '{"ok":true}' }),
    });
    const r = await tool.execute(
      {
        file_path: xlsxSource,
        op: 'set',
        path: '/Sheet1/A1',
        props: { value: '视觉检查' },
        output_path: join(outDir, 'visual-edited.xlsx'),
        visual_check: true,
      },
      CTX
    );
    expect(r.status).toBe('success');
    const output = String(r.output ?? '');
    expect(output).toContain('视觉检查');
    if (output.includes('已渲染第 1 页')) {
      expect(Array.isArray(r.images) && r.images.length > 0).toBe(true);
    } else {
      expect(output).toContain('视觉检查未执行');
    }
  }, 60000);

  it('batch：--commands 透传命令数组', async () => {
    const calls: string[][] = [];
    const tool = createOfficeEditTool({
      isAvailable: async () => true,
      resolveOutputDir: () => outDir,
      runner: async (args) => {
        calls.push(args);
        return { ok: true };
      },
    });
    const commands = [
      { command: 'set', path: '/body/p[1]', props: { text: 'A' } },
      { command: 'remove', path: '/body/p[2]' },
    ];
    const r = await tool.execute(
      {
        file_path: source,
        op: 'batch',
        commands,
        output_path: join(outDir, 'batch-edited.docx'),
      },
      CTX
    );
    expect(r.status).toBe('success');
    const batchCall = calls.find((args) => args[0] === 'batch');
    expect(batchCall).toBeDefined();
    expect(batchCall).toContain('--commands');
    expect(batchCall).toContain(JSON.stringify(commands));
  });

  it('help：查询元素 schema（不复制文件、不 save/close）；非法 verb 报错', async () => {
    const calls: string[][] = [];
    const tool = createOfficeEditTool({
      isAvailable: async () => true,
      resolveOutputDir: () => outDir,
      runner: async (args) => {
        calls.push(args);
        return { ok: true, stdout: '{"element":"comment"}' };
      },
    });
    const r = await tool.execute(
      { file_path: source, op: 'help', type: 'comment', verb: 'add' },
      CTX
    );
    expect(r.status).toBe('success');
    expect((r.data as { format: string; result: string }).format).toBe('docx');
    expect((r.data as { result: string }).result).toContain('"comment"');
    expect(calls).toEqual([['help', 'docx', 'add', 'comment', '--json']]);

    const bad = await tool.execute(
      { file_path: source, op: 'help', verb: 'bogus' },
      CTX
    );
    expect(bad.status).toBe('failure');
    expect(String(bad.errorOutput)).toContain('verb 仅支持');
    expect(calls).toHaveLength(1);
  });

  it('缺 officecli ⇒ env_unavailable，且不产生副本', async () => {
    const target = join(outDir, 'no-cli-edited.docx');
    const tool = createOfficeEditTool({
      isAvailable: async () => false,
      resolveOutputDir: () => outDir,
    });
    const r = await tool.execute(
      { file_path: source, op: 'validate', output_path: target },
      CTX
    );
    expect(r.status).toBe('failure');
    expect((r.data as { failureKind: string }).failureKind).toBe(
      'env_unavailable'
    );
    expect(existsSync(target)).toBe(false);
  });

  it('officecli 失败：删除副本、原文件保留', async () => {
    const target = join(outDir, 'fail-edited.docx');
    const tool = createOfficeEditTool({
      isAvailable: async () => true,
      resolveOutputDir: () => outDir,
      runner: async () => ({ ok: false, error: 'node missing' }),
    });
    const r = await tool.execute(
      {
        file_path: source,
        op: 'set',
        path: '/body/p[1]',
        props: { text: 'x' },
        output_path: target,
      },
      CTX
    );
    expect(r.status).toBe('failure');
    expect(existsSync(target)).toBe(false);
    expect(existsSync(source)).toBe(true);
  });

  it('只读 op：直接读源文件，不生成副本、不 save', async () => {
    const target = join(outDir, 'readonly-edited.docx');
    const calls: string[][] = [];
    const tool = createOfficeEditTool({
      isAvailable: async () => true,
      resolveOutputDir: () => outDir,
      runner: async (args) => {
        calls.push(args);
        return { ok: true, stdout: '{"ok":true}' };
      },
    });
    const r = await tool.execute(
      { file_path: source, op: 'validate', output_path: target },
      CTX
    );
    expect(r.status).toBe('success');
    expect((r.data as { filePath: string }).filePath).toBe(source);
    expect(existsSync(target)).toBe(false);
    expect(calls).toEqual([
      ['validate', source, '--json'],
      ['close', source, '--json'],
    ]);
  });

  it('禁止覆盖原文件；目标已存在默认拒绝（overwrite=true 才允许）', async () => {
    const tool = createOfficeEditTool({
      isAvailable: async () => true,
      resolveOutputDir: () => outDir,
      runner: async () => ({ ok: true }),
    });
    const same = await tool.execute(
      {
        file_path: source,
        op: 'set',
        path: '/body/p[1]',
        props: { text: 'x' },
        output_path: source,
      },
      CTX
    );
    expect(same.status).toBe('failure');
    expect((same.output as string) || (same.errorOutput as string)).toContain(
      '不能与 file_path 相同'
    );

    const target = join(outDir, 'exists-edited.docx');
    const setArgs = {
      file_path: source,
      op: 'set',
      path: '/body/p[1]',
      props: { text: 'x' },
    };
    const first = await tool.execute({ ...setArgs, output_path: target }, CTX);
    expect(first.status).toBe('success');
    const second = await tool.execute({ ...setArgs, output_path: target }, CTX);
    expect(second.status).toBe('failure');
    const third = await tool.execute(
      { ...setArgs, output_path: target, overwrite: true },
      CTX
    );
    expect(third.status).toBe('success');
  });
});
