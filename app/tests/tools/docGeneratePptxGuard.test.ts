/**
 * 2026-12-08：pptx 空壳防线回归。
 *
 * 真机缺陷（session_mxdzglk5d965aa8649）：officecli 的 add 全部失败时，
 * save/close 仍成功 ⇒ 产出 8.9KB 的 pptx，但 `ppt/slides` 为空、零幻灯片。
 * 本用例锁定：① 幻灯片计数；② 原生生成器至少产出 1 页；③ 空壳计数为 0。
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import {
  countPptxSlideEntries,
  countPptxSlides,
  createNativePptx,
} from '@openliri/tool-office';

describe('pptx 空壳防线', () => {
  it('计数：只数 slideN.xml，忽略 rels 与重复条目', () => {
    const buf = Buffer.from(
      'ppt/slides/slide1.xml\0ppt/slides/slide2.xml\0ppt/slides/_rels/slide1.xml.rels\0ppt/slides/slide1.xml',
      'latin1'
    );
    expect(countPptxSlideEntries(buf)).toBe(2);
    expect(countPptxSlideEntries(Buffer.from(''))).toBe(0);
  });

  it('原生 pptx 至少产出 1 张幻灯片且可被计数', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pptx-guard-'));
    try {
      const out = createNativePptx(
        '空壳回归',
        '# 第一页\n- 要点\n---\n# 第二页\n- 内容',
        dir
      );
      expect(countPptxSlides(out.filePath)).toBeGreaterThanOrEqual(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('只有容器的空壳 pptx 计数为 0', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pptx-empty-'));
    try {
      const filePath = join(dir, 'empty.pptx');
      writeFileSync(
        filePath,
        Buffer.from('PK\u0003\u0004ppt/presentation.xml', 'latin1')
      );
      expect(countPptxSlides(filePath)).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
