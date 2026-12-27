/**
 * Issue #1361: 搜索片段与 notesContext 安全截断，不劈开 emoji 代理对
 */
import { describe, expect, it } from 'bun:test';
import { noteSearchSnippet } from '@openliri/tool-code';

describe('笔记搜索片段代理对安全截断 (#1361)', () => {
  it('片段起点/终点边界落在 emoji 中间时包含完整 emoji', () => {
    const startContent = `${'a'.repeat(39)}😀${'b'.repeat(39)}needle`;
    const startSnippet = noteSearchSnippet(startContent, 'needle');
    expect(startSnippet?.startsWith('…😀')).toBe(true);

    const endContent = `needle${'b'.repeat(59)}😀${'c'.repeat(10)}`;
    const endSnippet = noteSearchSnippet(endContent, 'needle');
    expect(endSnippet?.startsWith(`needle${'b'.repeat(59)}😀`)).toBe(true);
  });

  it('truncateTextSafe 在 max 边界为高代理项时回退，长度不超过 max', async () => {
    const mod =
      (await import('@openliri/tool-code')) as typeof import('@openliri/tool-code') & {
        truncateTextSafe?: (text: string, max: number) => string;
      };
    expect(typeof mod.truncateTextSafe).toBe('function');
    const truncateTextSafe = mod.truncateTextSafe!;
    const cutInput = `${'a'.repeat(139)}😀`;
    const cut = truncateTextSafe(cutInput, 140);
    expect(cut).toBe('a'.repeat(139));
    expect(cut.length).toBeLessThanOrEqual(140);

    const fullInput = `${'a'.repeat(138)}😀`;
    expect(truncateTextSafe(fullInput, 150)).toBe(fullInput);
  });
});
