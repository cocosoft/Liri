import { describe, it, expect } from 'bun:test';
import { ImplicitEngineHook } from '@modules/project/ImplicitEngineHook';

describe('ImplicitEngineHook — 产物路径提取', () => {
  it('含空格的 Windows 路径完整提取', () => {
    const result = ImplicitEngineHook.process('产出：E:\\My Docs\\report.pdf');
    expect(result.deliverables).toEqual(['E:\\My Docs\\report.pdf']);
  });

  it('反引号包裹的含空格路径完整提取（忽略尾部截断标记）', () => {
    const result = ImplicitEngineHook.process(
      '产出：`E:\\My Docs\\report.pdf`（363'
    );
    expect(result.deliverables).toEqual(['E:\\My Docs\\report.pdf']);
  });

  it('多行回复中后续行的产物也能被识别', () => {
    const result = ImplicitEngineHook.process(
      '先说明一下。\n生成报告\n产出：E:\\out\\invoice.pdf'
    );
    expect(result.deliverables).toEqual(['E:\\out\\invoice.pdf']);
  });

  it('目录名含扩展名时路径不被提前截断', () => {
    const result = ImplicitEngineHook.process('产出：E:\\notes.md\\report.pdf');
    expect(result.deliverables).toEqual(['E:\\notes.md\\report.pdf']);

    const nested = ImplicitEngineHook.process(
      '产出：D:\\backup.pdf\\files\\a.docx'
    );
    expect(nested.deliverables).toEqual(['D:\\backup.pdf\\files\\a.docx']);
  });

  it('同一行多个产物全部提取并保持顺序去重', () => {
    expect(
      ImplicitEngineHook.process('产出：E:\\a.pdf 和 E:\\b.pdf').deliverables
    ).toEqual(['E:\\a.pdf', 'E:\\b.pdf']);

    expect(
      ImplicitEngineHook.process(
        '产出：`E:\\My Docs\\a.pdf`、`E:\\b.docx`'
      ).deliverables
    ).toEqual(['E:\\My Docs\\a.pdf', 'E:\\b.docx']);
  });

  it('同一产物多次命中时去重', () => {
    const result = ImplicitEngineHook.process(
      '产出：E:\\out\\invoice.pdf\n完成：E:\\out\\invoice.pdf'
    );
    expect(result.deliverables).toEqual(['E:\\out\\invoice.pdf']);
  });
});
