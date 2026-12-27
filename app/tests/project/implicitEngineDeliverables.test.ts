import { describe, it, expect } from 'bun:test';
import { ImplicitEngineHook } from '@modules/project/ImplicitEngineHook';

describe('ImplicitEngineHook — 产物路径提取', () => {
  it('含空格的 Windows 路径完整提取', () => {
    const result = ImplicitEngineHook.process(
      '产出：E:\\My Docs\\report.pdf'
    );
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

  it('同一产物多次命中时去重', () => {
    const result = ImplicitEngineHook.process(
      '产出：E:\\out\\invoice.pdf\n完成：E:\\out\\invoice.pdf'
    );
    expect(result.deliverables).toEqual(['E:\\out\\invoice.pdf']);
  });
});
