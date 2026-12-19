// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * P1-3（2026-12-19）：DeepSeek 视觉 token 计量与请求尺寸目标。
 *
 * 参考 DSH `llm-deepseek/src/image-tokens.ts`（取 DeepSeek 官方文档公开的 v41 图像 token
 * 计算器口径）：把图片按 14px patch 对齐、每轴 3:1 下采样为 token cell，单图视觉 token 上限
 * 1024（求解保持宽高比的最大网格）；小图按 544×544 总面积下限放大。
 * 用它在请求前确定「provider 期望的尺寸」：未超预算时原样发送（不重编码），超预算时按求解
 * 出的长边降采样，既避免 provider 侧二次缩放/拒收，也避免浪费视觉 token。
 */

import { DEEPSEEK_IMAGE_MAX_SIDE } from '../../constants/mediaLimits';

/** Vision patch edge in pixels. */
const PATCH_SIZE = 14;
/** Per-axis patch-to-token downsampling ratio. */
const DOWNSAMPLE_RATIO = 3;
/** Provider cap on tokens for one request image. */
const MAX_IMAGE_TOKENS = 1024;
/** Total-pixel floor; smaller images are scaled up before grid projection. */
const MIN_PIXELS = 544 * 544;
/** Pixels covered by one token cell along either axis. */
const CELL_SIZE = PATCH_SIZE * DOWNSAMPLE_RATIO;

const intDiv = (value: number, divisor: number): number =>
  Math.floor(value / divisor);
const ceilDiv = (value: number, divisor: number): number =>
  Math.floor((value + divisor - 1) / divisor);

interface GridResize {
  readonly gridHeight: number;
  readonly gridWidth: number;
  readonly bestHeight: number;
  readonly bestWidth: number;
  readonly numTokens: number;
}

/** Token count of one grid: every row carries a separator, plus two framing tokens. */
function gridTokens(gridHeight: number, gridWidth: number): number {
  return gridHeight * (gridWidth + 1) + 2;
}

/** Token-cell count along one padded pixel axis. */
function gridCells(paddedLength: number): number {
  return ceilDiv(intDiv(paddedLength, PATCH_SIZE), DOWNSAMPLE_RATIO);
}

/** Solve the largest grid within `budget` tokens preserving the aspect ratio. */
function solveResizeRatio(
  height: number,
  width: number,
  budget: number
): GridResize {
  const aspect = height / width;
  const idealGridWidth = Math.sqrt((budget - 2) / aspect + 0.25) - 0.5;
  const idealGridHeight = idealGridWidth * aspect;
  let bestHeight: number;
  let bestWidth: number;
  if (idealGridWidth < 1) {
    const solvedGridWidth = 1;
    const solvedGridHeight = intDiv(budget - 2, solvedGridWidth + 1);
    bestWidth = solvedGridWidth * CELL_SIZE;
    bestHeight = solvedGridHeight * CELL_SIZE;
  } else if (idealGridHeight < 1) {
    const solvedGridHeight = 1;
    const solvedGridWidth = intDiv(budget - 2, solvedGridHeight) - 1;
    bestWidth = solvedGridWidth * CELL_SIZE;
    bestHeight = solvedGridHeight * CELL_SIZE;
  } else {
    const solvedGridWidth = Math.trunc(idealGridWidth);
    const solvedGridHeight = Math.trunc(idealGridHeight);
    const scale = Math.min(
      (solvedGridWidth * CELL_SIZE) / width,
      (solvedGridHeight * CELL_SIZE) / height
    );
    bestWidth = Math.trunc((width * scale) / PATCH_SIZE) * PATCH_SIZE;
    bestHeight = Math.trunc((height * scale) / PATCH_SIZE) * PATCH_SIZE;
  }
  const gridHeight = gridCells(bestHeight);
  const gridWidth = gridCells(bestWidth);
  return {
    gridHeight,
    gridWidth,
    bestHeight,
    bestWidth,
    numTokens: gridTokens(gridHeight, gridWidth),
  };
}

/** Project padded pixel dimensions onto the largest in-budget token grid. */
function safeResize(
  height: number,
  width: number,
  paddedHeight: number,
  paddedWidth: number
): GridResize {
  const gridHeight = gridCells(paddedHeight);
  const gridWidth = gridCells(paddedWidth);
  const direct: GridResize = {
    gridHeight,
    gridWidth,
    bestHeight: paddedHeight,
    bestWidth: paddedWidth,
    numTokens: gridTokens(gridHeight, gridWidth),
  };
  if (direct.numTokens <= MAX_IMAGE_TOKENS) return direct;
  const solved = solveResizeRatio(height, width, MAX_IMAGE_TOKENS);
  if (solved.numTokens > MAX_IMAGE_TOKENS) {
    throw new Error(
      `deepseek image tokens: no grid fits the token budget for ${width}x${height}`
    );
  }
  return solved;
}

/** One scale-pad-project pass; the caller iterates it to a fixpoint. */
function resizeOnce(width: number, height: number): GridResize {
  let scaledWidth = width;
  let scaledHeight = height;
  const pixels = scaledWidth * scaledHeight;
  if (pixels < MIN_PIXELS && pixels > 0) {
    const scale = Math.sqrt(MIN_PIXELS / pixels);
    scaledWidth = Math.trunc(scaledWidth * scale);
    scaledHeight = Math.trunc(scaledHeight * scale);
  }
  const paddedWidth = ceilDiv(scaledWidth, PATCH_SIZE) * PATCH_SIZE;
  const paddedHeight = ceilDiv(scaledHeight, PATCH_SIZE) * PATCH_SIZE;
  return safeResize(scaledHeight, scaledWidth, paddedHeight, paddedWidth);
}

function sameResize(a: GridResize, b: GridResize): boolean {
  return (
    a.gridHeight === b.gridHeight &&
    a.gridWidth === b.gridWidth &&
    a.bestHeight === b.bestHeight &&
    a.bestWidth === b.bestWidth &&
    a.numTokens === b.numTokens
  );
}

/**
 * DeepSeek 单张图片的视觉 token 数（≤1024；与官方计算器同口径）。
 *
 * @param width - 图片宽度（正像素）
 * @param height - 图片高度（正像素）
 */
export function deepSeekImageTokens(width: number, height: number): number {
  let result = resizeOnce(width, height);
  for (let iteration = 1; iteration < 10; iteration += 1) {
    const next = resizeOnce(result.bestWidth, result.bestHeight);
    if (sameResize(next, result)) return result.numTokens;
    result = next;
  }
  throw new Error(
    `deepseek image tokens: resize did not converge for ${width}x${height}`
  );
}

/**
 * 按精确长边缩放（短边四舍五入，与 DSH `longEdgeDimensions` 同口径；不放大）。
 */
export function capImageLongEdge(
  width: number,
  height: number,
  maxEdge: number
): { width: number; height: number } {
  if (maxEdge >= Math.max(width, height)) return { width, height };
  return width >= height
    ? {
        width: maxEdge,
        height: Math.max(1, Math.round((maxEdge * height) / width)),
      }
    : {
        width: Math.max(1, Math.round((maxEdge * width) / height)),
        height: maxEdge,
      };
}

/**
 * DeepSeek 路由的请求图片目标尺寸（保持宽高比、不放大）：
 * - 源图 patch-padded 网格已 ≤1024 tokens ⇒ 原样返回；
 * - 否则按求解网格的长边缩小（单边硬上限 4096 由调用方 `capImageLongEdge` 施加）。
 */
export function deepSeekRequestImageDimensions(
  width: number,
  height: number
): { width: number; height: number } {
  const paddedWidth = ceilDiv(width, PATCH_SIZE) * PATCH_SIZE;
  const paddedHeight = ceilDiv(height, PATCH_SIZE) * PATCH_SIZE;
  if (
    gridTokens(gridCells(paddedHeight), gridCells(paddedWidth)) <=
    MAX_IMAGE_TOKENS
  ) {
    return { width, height };
  }
  const solved = solveResizeRatio(height, width, MAX_IMAGE_TOKENS);
  return capImageLongEdge(
    width,
    height,
    width >= height ? solved.bestWidth : solved.bestHeight
  );
}
