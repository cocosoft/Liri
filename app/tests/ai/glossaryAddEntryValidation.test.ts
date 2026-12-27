/**
 * GlossaryManager.addEntry 条目校验回归（Issue #1574）
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { GlossaryManager } from '../../src/ai/translation/GlossaryManager';

afterEach(() => {
  GlossaryManager.getInstance().clear();
});

describe('GlossaryManager.addEntry 校验', () => {
  it('拒绝空语言/空白术语/非字符串条目', () => {
    const manager = GlossaryManager.getInstance();
    manager.clear();

    expect(
      manager.addEntry({
        sourceLang: '',
        targetLang: 'en',
        sourceTerm: 'a',
        targetTerm: 'b',
      })
    ).toBe(false);
    expect(
      manager.addEntry({
        sourceLang: 'zh',
        targetLang: 'en',
        sourceTerm: '   ',
        targetTerm: 'b',
      })
    ).toBe(false);
    expect(
      manager.addEntry({
        sourceLang: null as never,
        targetLang: 'en',
        sourceTerm: 'a',
        targetTerm: 'b',
      })
    ).toBe(false);
    expect(manager.size).toBe(0);
  });

  it('合法条目 trim 后写入', () => {
    const manager = GlossaryManager.getInstance();
    manager.clear();

    expect(
      manager.addEntry({
        sourceLang: ' zh ',
        targetLang: ' en ',
        sourceTerm: ' hello ',
        targetTerm: ' 你好 ',
      })
    ).toBe(true);
    expect(manager.size).toBe(1);
    expect(manager.exportJSON('zh', 'en')).toEqual({ hello: '你好' });
  });
});
