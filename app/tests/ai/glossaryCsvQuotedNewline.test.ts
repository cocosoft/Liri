/**
 * GlossaryManager.importCSV 引号字段内换行回归（issue #2217）。
 */
import { describe, expect, it } from 'bun:test';
import { GlossaryManager } from '../../src/ai/translation/GlossaryManager';

describe('GlossaryManager CSV 引号换行（issue #2217）', () => {
  it('支持引号字段内换行且不拆分/破坏记录', () => {
    const csv =
      'sourceLang,targetLang,sourceTerm,targetTerm\n' +
      'zh,en,"第一行\n第二行","line1\nline2"\n' +
      'zh,en,术语,term\n';
    const manager = GlossaryManager.getInstance();
    manager.clear();
    expect(manager.importCSV(csv)).toBe(2);
    const entries = manager.getAllEntries();
    const multiline = entries.find((e) => e.sourceTerm.includes('\n'));
    expect(multiline?.sourceTerm).toBe('第一行\n第二行');
    expect(multiline?.targetTerm).toBe('line1\nline2');
    expect(entries.some((e) => e.sourceTerm === '术语')).toBe(true);
    manager.clear();
  });
});
