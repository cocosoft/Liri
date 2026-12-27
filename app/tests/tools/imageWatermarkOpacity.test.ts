/**
 * Issue #1075：ImageProcessor.watermark 的 opacity 参数必须真实影响渲染结果。
 * 通过 raw 像素断言锁定 0 / 0.5 / 1 与越界/非法值行为。
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import sharp from 'sharp';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { imageProcessor } from '@openliri/infra/media/image/ImageProcessor';

const dir = mkdtempSync(join(tmpdir(), 'watermark-opacity-'));
const whiteBase = join(dir, 'white.png');
const darkBase = join(dir, 'dark.png');

beforeAll(async () => {
  await sharp({
    create: {
      width: 320,
      height: 120,
      channels: 3,
      background: { r: 255, g: 255, b: 255 },
    },
  })
    .png()
    .toFile(whiteBase);
  await sharp({
    create: {
      width: 320,
      height: 120,
      channels: 3,
      background: { r: 0, g: 0, b: 0 },
    },
  })
    .png()
    .toFile(darkBase);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface RawImage {
  data: Buffer;
  channels: number;
}

async function renderWatermark(
  name: string,
  basePath: string,
  options: {
    color?: string;
    opacity?: number;
  }
): Promise<RawImage> {
  const outPath = join(dir, `${name}.png`);
  const result = await imageProcessor.watermark(basePath, outPath, {
    text: 'TEST',
    position: 'center',
    fontSize: 60,
    ...(options.color !== undefined ? { color: options.color } : {}),
    ...(options.opacity !== undefined ? { opacity: options.opacity } : {}),
  });
  expect(result.success).toBe(true);
  const { data, info } = await sharp(outPath)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, channels: info.channels };
}

function channelRange(
  img: RawImage,
  channel: number
): { min: number; max: number } {
  let min = 255;
  let max = 0;
  for (let i = channel; i < img.data.length; i += img.channels) {
    const v = img.data[i];
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return { min, max };
}

describe('ImageProcessor.watermark opacity（Issue #1075）', () => {
  it('红色水印：opacity=0 不可见，0.5 半透明，1 不透明', async () => {
    const invisible = await renderWatermark('red-0', whiteBase, {
      color: '#ff0000',
      opacity: 0,
    });
    const half = await renderWatermark('red-half', whiteBase, {
      color: '#ff0000',
      opacity: 0.5,
    });
    const solid = await renderWatermark('red-1', whiteBase, {
      color: '#ff0000',
      opacity: 1,
    });

    // 白底上红色文字的 G/B 通道下降；opacity=0 应保持纯白
    const invisibleG = channelRange(invisible, 1);
    expect(invisibleG.min).toBe(255);
    expect(invisibleG.max).toBe(255);

    const solidG = channelRange(solid, 1);
    expect(solidG.min).toBeLessThan(10);

    const halfG = channelRange(half, 1);
    expect(halfG.min).toBeGreaterThan(80);
    expect(halfG.min).toBeLessThan(200);
    expect(halfG.min).toBeGreaterThan(solidG.min);
  });

  it('越界值钳制到 0-1，NaN 不崩溃且按未传处理', async () => {
    const over = await renderWatermark('red-over', whiteBase, {
      color: '#ff0000',
      opacity: 2,
    });
    expect(channelRange(over, 1).min).toBeLessThan(10);

    const negative = await renderWatermark('red-neg', whiteBase, {
      color: '#ff0000',
      opacity: -1,
    });
    expect(channelRange(negative, 1).min).toBe(255);

    const nan = await renderWatermark('red-nan', whiteBase, {
      color: '#ff0000',
      opacity: Number.NaN,
    });
    expect(channelRange(nan, 1).min).toBeLessThan(10);
  });

  it('显式 opacity 且未传 color：1 为不透明白字，未传保持半透明默认效果', async () => {
    const opaque = await renderWatermark('white-opaque', darkBase, {
      opacity: 1,
    });
    expect(channelRange(opaque, 0).max).toBeGreaterThan(240);
    expect(channelRange(opaque, 1).max).toBeGreaterThan(240);

    const defaultColor = await renderWatermark('white-default', darkBase, {});
    const defaultMax = channelRange(defaultColor, 0).max;
    expect(defaultMax).toBeGreaterThan(100);
    expect(defaultMax).toBeLessThan(180);
  });
});
