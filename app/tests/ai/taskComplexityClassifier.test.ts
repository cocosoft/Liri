// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * B7（2026-12-06）：任务复杂度分类器的行为与词表适配。
 *
 * 背景：`classifyComplexity` 曾存在误导性死变量 `text`（注释写「关键词判断」但实际只比长度），
 * 且三档 `simple/medium/complex` 与编排选择的两档 `simple/complex` 词表不一致。
 * 本用例锁定：分档边界、执行中双向迁移、置信度阈值、以及 `toPatternComplexity` 的映射。
 */
import { describe, expect, it } from 'bun:test';

import {
  classifyComplexity,
  getConfidenceThreshold,
  toPatternComplexity,
  transitionComplexity,
  type Complexity,
} from '../../src/ai/router/TaskComplexityClassifier';

describe('classifyComplexity：Prompt-Time 分档', () => {
  it('已读 ≤1 且短描述 ⇒ simple', () => {
    expect(classifyComplexity({ descriptionLength: 20, filesRead: 0 })).toBe(
      'simple'
    );
    expect(classifyComplexity({ descriptionLength: 99, filesRead: 1 })).toBe(
      'simple'
    );
  });

  it('已读 >5 ⇒ 至少 medium（优先于长度分档）', () => {
    expect(classifyComplexity({ descriptionLength: 999, filesRead: 6 })).toBe(
      'medium'
    );
  });

  it('长度分档：>200 complex；>100 medium；其余 simple', () => {
    expect(classifyComplexity({ descriptionLength: 201, filesRead: 2 })).toBe(
      'complex'
    );
    expect(classifyComplexity({ descriptionLength: 200, filesRead: 2 })).toBe(
      'medium'
    );
    // 边界为**开区间**：100 不 >100 ⇒ 仍为 simple（200 同理：不 >200 ⇒ medium）
    expect(classifyComplexity({ descriptionLength: 100, filesRead: 2 })).toBe(
      'simple'
    );
    expect(classifyComplexity({ descriptionLength: 50, filesRead: 2 })).toBe(
      'simple'
    );
  });
});

describe('transitionComplexity：执行中双向迁移', () => {
  it('写操作工具 ⇒ 逐级升级（complex 不再升级）', () => {
    expect(transitionComplexity('simple', 'file_write', 0)).toBe('medium');
    expect(transitionComplexity('medium', 'file_edit', 0)).toBe('complex');
    expect(transitionComplexity('complex', 'agent', 0)).toBe('complex');
  });

  it('连续只读 ≥3 ⇒ 逐级降级（simple 不再降级）', () => {
    expect(transitionComplexity('complex', 'file_read', 3)).toBe('medium');
    expect(transitionComplexity('medium', 'grep', 3)).toBe('simple');
    expect(transitionComplexity('simple', 'grep', 5)).toBe('simple');
  });

  it('只读 streak 不足 3 ⇒ 保持原档', () => {
    expect(transitionComplexity('complex', 'file_read', 2)).toBe('complex');
  });
});

describe('getConfidenceThreshold：复杂度 → 验证阈值', () => {
  it('simple/medium/complex ⇒ 0.8 / 0.7 / 0.6', () => {
    expect(getConfidenceThreshold('simple')).toBe(0.8);
    expect(getConfidenceThreshold('medium')).toBe(0.7);
    expect(getConfidenceThreshold('complex')).toBe(0.6);
  });
});

describe('toPatternComplexity：三档 → 编排两档', () => {
  it('simple 保持；medium / complex 归入 complex', () => {
    const cases: Array<[Complexity, 'simple' | 'complex']> = [
      ['simple', 'simple'],
      ['medium', 'complex'],
      ['complex', 'complex'],
    ];
    for (const [input, expected] of cases) {
      expect(toPatternComplexity(input)).toBe(expected);
    }
  });
});
