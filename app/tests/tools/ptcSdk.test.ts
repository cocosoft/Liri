/**
 * PTC SDK 声明块生成（Phase 1）
 */
import { describe, expect, it } from 'bun:test';
import { buildPtcSdkBlock } from '@openliri/tool-code/CodeRunner/ptcSdk';

const schemas = [
  {
    name: 'file_read',
    description: 'read',
    input_schema: {
      type: 'object',
      properties: {
        file_path: { type: 'string' },
        offset: { type: 'number' },
      },
      required: ['file_path'],
    },
    output_schema: { type: 'object' },
  },
  {
    name: 'code_run',
    description: 'self',
    input_schema: { type: 'object', properties: {}, required: [] },
    output_schema: { type: 'object' },
  },
  {
    name: 'glob',
    description: 'glob',
    input_schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string' },
        mode: { type: 'string', enum: ['files', 'dirs'] },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['pattern'],
    },
    output_schema: { type: 'object' },
  },
] as never[];

describe('buildPtcSdkBlock', () => {
  it('生成确定性 TS 声明：必填/可选、enum、array，排除 PTC 禁用工具', () => {
    const a = buildPtcSdkBlock(schemas);
    const b = buildPtcSdkBlock(schemas);
    expect(a).toBe(b);
    expect(a).toContain('declare const tools: {');
    expect(a).toContain(
      'file_read: (args: { file_path: string; offset?: number }) => Promise<unknown>;'
    );
    expect(a).toContain("mode?: 'files' | 'dirs';");
    expect(a).toContain('tags?: string[] }');
    expect(a).toContain(
      'declare function inspect(...values: unknown[]): void;'
    );
    expect(a).not.toContain('code_run:');
  });

  it('超过字符上限时截断并标注', () => {
    const block = buildPtcSdkBlock(schemas, { maxChars: 80 });
    expect(block.length).toBeLessThanOrEqual(120);
    expect(block).toContain('truncated');
  });

  it('空工具面 ⇒ 仅 inspect 声明', () => {
    const block = buildPtcSdkBlock([]);
    expect(block).toContain('declare const tools: {};');
    expect(block).toContain('inspect');
  });
});
