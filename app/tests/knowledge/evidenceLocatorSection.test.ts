/**
 * Issue #1423：EvidenceLocator 同页多 locator 同 section 时带回 section。
 */
import { describe, expect, it } from 'bun:test';
import {
  buildDocCitation,
  locateQuote,
} from '@openliri/knowledge/evidence/EvidenceLocator';

describe('EvidenceLocator 章节推断', () => {
  it('同页多个同 section locator 带回 section；不同 section 不误带', () => {
    const sameSection = {
      pagesText: ['hello world'],
      locators: [
        { lineStart: 1, lineEnd: 1, page: 1, section: '台账' },
        { lineStart: 2, lineEnd: 2, page: 1, section: '台账' },
      ],
    };
    const loc = locateQuote(sameSection, 'hello');
    expect(loc).toEqual({ page: 1, section: '台账' });
    expect(buildDocCitation('doc.xlsx', loc)).toBe('doc.xlsx#p.1§台账');

    const multiSection = {
      pagesText: ['hello world'],
      locators: [
        { lineStart: 1, lineEnd: 1, page: 1, section: '台账' },
        { lineStart: 2, lineEnd: 2, page: 1, section: '汇总' },
      ],
    };
    expect(locateQuote(multiSection, 'hello')).toEqual({ page: 1 });
  });
});
