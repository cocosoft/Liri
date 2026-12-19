/**
 * PlaceholderResolver 单元测试
 *
 * 覆盖：
 *  - parsePlaceholders：占位符解析（含 id + 分号分隔）
 *  - replacePlaceholders：占位符替换
 *  - deduplicatePlaceholders：按 id 去重
 *  - buildPlaceholderText：占位符文本生成
 */

import { describe, it, expect } from 'bun:test';
import {
  parsePlaceholders,
  replacePlaceholders,
  deduplicatePlaceholders,
  buildPlaceholderText,
} from '@openliri/office/doc/placeholder/PlaceholderResolver';

describe('PlaceholderResolver', () => {
  // ─── parsePlaceholders ────────────────────────────────

  describe('parsePlaceholders', () => {
    it('解析标准占位符', () => {
      const text =
        '一些文本 ![图表描述](GENERATE:id=img-1;prompt=画一个柱状图) 后续文本';
      const result = parsePlaceholders(text);
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('img-1');
      expect(result[0].prompt).toBe('画一个柱状图');
      expect(result[0].description).toBe('图表描述');
    });

    it('解析多个占位符', () => {
      const text =
        '![图1](GENERATE:id=img-a;prompt=提示A)\n![图2](GENERATE:id=img-b;prompt=提示B)';
      const result = parsePlaceholders(text);
      expect(result).toHaveLength(2);
      expect(result[0].id).toBe('img-a');
      expect(result[1].id).toBe('img-b');
    });

    it('提示词含括号/冒号/分号时不截断', () => {
      const text = '![描述](GENERATE:id=img-1;prompt=一个：复杂（提示词）内容)';
      const result = parsePlaceholders(text);
      expect(result).toHaveLength(1);
      expect(result[0].prompt).toBe('一个：复杂（提示词）内容');

      const withAsciiParens =
        '![描述](GENERATE:id=img-2;prompt=画一个图 (含 A/B) 并标注)';
      expect(parsePlaceholders(withAsciiParens)[0]?.prompt).toBe(
        '画一个图 (含 A/B) 并标注'
      );
      expect(parsePlaceholders(withAsciiParens)[0]?.raw).toBe(withAsciiParens);

      const withSemicolon =
        '![描述](GENERATE:id=img-3;prompt=第一句;第二句;含=等号)';
      expect(parsePlaceholders(withSemicolon)[0]?.prompt).toBe(
        '第一句;第二句;含=等号'
      );

      const withUnbalancedClose =
        '![描述](GENERATE:id=img-4;prompt=方案 A) 对比方案 B)';
      expect(parsePlaceholders(withUnbalancedClose)[0]?.prompt).toBe(
        '方案 A) 对比方案 B'
      );
    });

    it('raw 包含完整闭合括号（替换不残留）', () => {
      const text = '![描述](GENERATE:id=img-1;prompt=提示词)';
      const result = parsePlaceholders(text);
      expect(result).toHaveLength(1);
      expect(result[0].raw).toBe(text);
    });

    it('无占位符时返回空数组', () => {
      const text = '普通文本，无占位符';
      const result = parsePlaceholders(text);
      expect(result).toHaveLength(0);
    });

    it('缺少 id 字段时跳过', () => {
      const text = '![描述](GENERATE:prompt=没有id的占位符)';
      const result = parsePlaceholders(text);
      expect(result).toHaveLength(0);
    });

    it('缺少 prompt 字段时跳过', () => {
      const text = '![描述](GENERATE:id=img-1)';
      const result = parsePlaceholders(text);
      expect(result).toHaveLength(0);
    });

    it('空描述也能解析', () => {
      const text = '![](GENERATE:id=img-1;prompt=提示词)';
      const result = parsePlaceholders(text);
      expect(result).toHaveLength(1);
      expect(result[0].description).toBe('');
    });
  });

  // ─── replacePlaceholders ──────────────────────────────

  describe('replacePlaceholders', () => {
    it('替换命中的占位符为图片路径（不残留多余右括号）', () => {
      const text = '文本 ![描述](GENERATE:id=img-1;prompt=提示词) 结束';
      const cache = new Map([['img-1', '/path/to/image.png']]);
      const { replaced, missed } = replacePlaceholders(text, cache);
      expect(replaced).toBe('文本 ![描述](/path/to/image.png) 结束');
      expect(replaced).not.toContain('GENERATE');
      expect(replaced).not.toContain('))');
      expect(missed).toHaveLength(0);
    });

    it('支持 prompt 含括号/分号及路径含 $ 字符', () => {
      const text = '前 ![图](GENERATE:id=img-1;prompt=画图 (A/B);带说明) 后';
      const cache = new Map([['img-1', '/tmp/a$&b.png']]);
      const { replaced, missed } = replacePlaceholders(text, cache);
      expect(replaced).toBe('前 ![图](/tmp/a$&b.png) 后');
      expect(missed).toHaveLength(0);
    });

    it('相同占位符出现多次时全部替换', () => {
      const ph = '![图](GENERATE:id=dup;prompt=p1)';
      const text = `${ph}\n${ph}`;
      const cache = new Map([['dup', '/tmp/dup.png']]);
      const { replaced, missed } = replacePlaceholders(text, cache);
      expect(replaced).toBe('![图](/tmp/dup.png)\n![图](/tmp/dup.png)');
      expect(missed).toHaveLength(0);
    });

    it('未命中的占位符记录到 missed', () => {
      const text = '文本 ![描述](GENERATE:id=img-1;prompt=提示词) 结束';
      const cache = new Map<string, string>();
      const { replaced, missed } = replacePlaceholders(text, cache);
      expect(missed).toHaveLength(1);
      expect(missed[0].id).toBe('img-1');
      // 原文不变（未命中时不替换）
      expect(replaced).toBe(text);
    });

    it('混合命中和未命中', () => {
      const text =
        '![图1](GENERATE:id=a;prompt=p1) ![图2](GENERATE:id=b;prompt=p2)';
      const cache = new Map([['a', '/img/a.png']]);
      const { replaced, missed } = replacePlaceholders(text, cache);
      expect(replaced).toContain('/img/a.png');
      expect(missed).toHaveLength(1);
      expect(missed[0].id).toBe('b');
    });
  });

  // ─── deduplicatePlaceholders ──────────────────────────

  describe('deduplicatePlaceholders', () => {
    it('相同 id 的占位符只保留首个', () => {
      const phs = parsePlaceholders(
        '![图1](GENERATE:id=dup;prompt=p1)\n![图2](GENERATE:id=dup;prompt=p2)\n![图3](GENERATE:id=uniq;prompt=p3)'
      );
      const unique = deduplicatePlaceholders(phs);
      expect(unique).toHaveLength(2);
      expect(unique[0].id).toBe('dup');
      expect(unique[0].prompt).toBe('p1'); // 保留首个
      expect(unique[1].id).toBe('uniq');
    });

    it('无重复时全部保留', () => {
      const phs = parsePlaceholders(
        '![图1](GENERATE:id=a;prompt=p1)\n![图2](GENERATE:id=b;prompt=p2)'
      );
      const unique = deduplicatePlaceholders(phs);
      expect(unique).toHaveLength(2);
    });

    it('空列表返回空', () => {
      expect(deduplicatePlaceholders([])).toHaveLength(0);
    });
  });

  // ─── buildPlaceholderText ─────────────────────────────

  describe('buildPlaceholderText', () => {
    it('生成标准格式的占位符文本', () => {
      const text = buildPlaceholderText('图表描述', 'img-test', '画柱状图');
      expect(text).toBe('![图表描述](GENERATE:id=img-test;prompt=画柱状图)');
    });

    it('生成的文本可被 parsePlaceholders 解析回来', () => {
      const text = buildPlaceholderText('描述', 'img-1', '提示词');
      const parsed = parsePlaceholders(text);
      expect(parsed).toHaveLength(1);
      expect(parsed[0].id).toBe('img-1');
      expect(parsed[0].prompt).toBe('提示词');
      expect(parsed[0].description).toBe('描述');
    });
  });
});
