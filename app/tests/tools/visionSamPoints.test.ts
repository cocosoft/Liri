// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * SAM 点提示（2026-12-26）：
 * - normalizeSegmentPoints 解析 [[x,y]] / ["x,y"]、过滤非法值、最多 20 点、label 对齐；
 * - 工具 schema 暴露 points / pointLabels。
 */
import { describe, expect, it } from 'bun:test';
import {
  ImageAnalysisTool,
  MAX_SEGMENT_POINTS,
  normalizeSegmentPoints,
} from '@openliri/tool-media';

describe('SAM 点提示归一化', () => {
  it('解析坐标数组与字符串并过滤非法点', () => {
    expect(
      normalizeSegmentPoints([
        [100, 200],
        '300,400',
        '[50, 60]',
        [-1, 10],
        [Number.NaN, 2],
        'bad',
      ])
    ).toEqual({
      points: [
        [100, 200],
        [300, 400],
        [50, 60],
      ],
      labels: [1, 1, 1],
    });
  });

  it('标签对齐与背景标记', () => {
    expect(
      normalizeSegmentPoints(
        [
          [1, 2],
          [3, 4],
        ],
        [0]
      )
    ).toEqual({
      points: [
        [1, 2],
        [3, 4],
      ],
      labels: [0, 1],
    });
  });

  it('最多保留 20 个点', () => {
    const many = Array.from({ length: 25 }, (_, i) => [i, i + 1]);
    const result = normalizeSegmentPoints(many);
    expect(result.points).toHaveLength(MAX_SEGMENT_POINTS);
    expect(result.labels).toHaveLength(MAX_SEGMENT_POINTS);
  });

  it('工具 schema 暴露 points / pointLabels', () => {
    const tool = new ImageAnalysisTool();
    expect(tool.params.find((p) => p.name === 'points')?.type).toBe('array');
    expect(tool.params.find((p) => p.name === 'pointLabels')?.type).toBe(
      'array'
    );
  });

  it('过滤非法点后标签按原始点位置对齐', () => {
    expect(
      normalizeSegmentPoints(
        [[-1, 10], [100, 200], 'bad', [300, 400]],
        [0, 1, 1, 0]
      )
    ).toEqual({
      points: [
        [100, 200],
        [300, 400],
      ],
      labels: [1, 0],
    });
  });

  it('首个点非法时后续有效点标签不被错配', () => {
    expect(
      normalizeSegmentPoints(
        [
          [-1, 10],
          [5, 6],
        ],
        [0, 1]
      )
    ).toEqual({
      points: [[5, 6]],
      labels: [1],
    });
  });
});
