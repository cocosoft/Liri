/**
 * Issue #1470：EvidenceLocator 损坏 sidecar 形状守卫。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadSidecar,
  locateQuote,
  locateQuoteInPages,
} from '@openliri/knowledge/evidence/EvidenceLocator';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kb-evidence-shape-'));
});

afterEach(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('EvidenceLocator sidecar 形状守卫', () => {
  it('损坏 locators/pagesText 不抛错；正常 sidecar/loadSidecar 不回归', async () => {
    expect(
      locateQuote(
        { pagesText: ['hello world'], locators: { bad: true } as never },
        'hello'
      )
    ).toEqual({ page: 1 });

    expect(
      locateQuote(
        {
          pagesText: ['hello world'],
          locators: [
            null,
            { lineStart: 1, lineEnd: 1, page: 1, section: '台账' },
          ] as never,
        },
        'hello'
      )
    ).toEqual({ page: 1, section: '台账' });

    expect(locateQuoteInPages('hello' as never, 'h')).toBeUndefined();

    const raw = join(dir, 'doc.pdf');
    writeFileSync(
      `${raw}.locators.json`,
      JSON.stringify({
        path: 'doc.pdf',
        ext: '.pdf',
        locators: [],
        pagesText: ['hello'],
      }),
      'utf-8'
    );
    const sidecar = await loadSidecar(raw);
    expect(sidecar).not.toBeNull();
    expect(locateQuote(sidecar, 'hello')).toEqual({ page: 1 });

    writeFileSync(`${raw}.locators.json`, JSON.stringify([1, 2, 3]), 'utf-8');
    expect(await loadSidecar(raw)).toBeNull();
  });
});
