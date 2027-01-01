import { degrees, rgb, type Color, type PDFFont, type PDFPage } from 'pdf-lib';

export interface PdfOverlayTextRenderOptions {
  font: PDFFont;
  fontSize: number;
  color: Color;
  opacity: number;
  rotation: number;
  bold?: boolean;
  textShadow?: boolean;
  shadowColor?: Color;
  shadowVector?: { dx: number; dy: number };
  textStroke?: boolean;
  strokeColor?: Color;
  strokeWidth?: number;
  gradientStart?: Color;
  gradientEnd?: Color;
}

interface RgbComponents {
  red?: number;
  green?: number;
  blue?: number;
}

function colorComponents(color: Color): { r: number; g: number; b: number } {
  const c = color as unknown as RgbComponents;
  return {
    r: typeof c.red === 'number' ? c.red : 0,
    g: typeof c.green === 'number' ? c.green : 0,
    b: typeof c.blue === 'number' ? c.blue : 0,
  };
}

function interpolateColor(start: Color, end: Color, t: number): Color {
  const a = colorComponents(start);
  const b = colorComponents(end);
  const clamped = Math.min(1, Math.max(0, t));
  return rgb(
    a.r + (b.r - a.r) * clamped,
    a.g + (b.g - a.g) * clamped,
    a.b + (b.b - a.b) * clamped
  );
}

function drawStyledText(
  page: PDFPage,
  text: string,
  x: number,
  y: number,
  options: PdfOverlayTextRenderOptions,
  color: Color
): void {
  const { font, fontSize, opacity, rotation } = options;
  const base = {
    x,
    y,
    size: fontSize,
    font,
    color,
    opacity,
    rotate: degrees(rotation),
  };
  if (options.textStroke && options.strokeColor) {
    const strokeWidth = options.strokeWidth ?? Math.max(0.4, fontSize * 0.04);
    for (const [ox, oy] of [
      [-1, 0],
      [1, 0],
      [0, -1],
      [0, 1],
    ] as Array<[number, number]>) {
      page.drawText(text, {
        ...base,
        x: x + ox * strokeWidth,
        y: y + oy * strokeWidth,
        color: options.strokeColor,
        opacity: Math.min(1, opacity * 0.85),
      });
    }
  }
  if (options.textShadow && options.shadowVector) {
    page.drawText(text, {
      ...base,
      x: x + options.shadowVector.dx,
      y: y + options.shadowVector.dy,
      color: options.shadowColor ?? rgb(0, 0, 0),
      opacity: Math.min(1, opacity * 0.35),
    });
  }
  page.drawText(text, base);
  if (options.bold) {
    page.drawText(text, {
      ...base,
      x: x + Math.max(0.2, fontSize * 0.03),
    });
  }
}

/** 绘制单行叠加文字（支持描边/阴影/加粗/水平渐变）。 */
export function drawPdfOverlayText(
  page: PDFPage,
  text: string,
  x: number,
  y: number,
  options: PdfOverlayTextRenderOptions
): void {
  if (!options.gradientStart || !options.gradientEnd) {
    drawStyledText(page, text, x, y, options, options.color);
    return;
  }
  const chars = Array.from(text);
  const totalWidth = Math.max(
    1e-6,
    options.font.widthOfTextAtSize(text, options.fontSize)
  );
  const rad = (options.rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  let advance = 0;
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index]!;
    const width = options.font.widthOfTextAtSize(char, options.fontSize);
    const t = chars.length === 1 ? 0 : (advance + width / 2) / totalWidth;
    const color = interpolateColor(
      options.gradientStart,
      options.gradientEnd,
      t
    );
    drawStyledText(
      page,
      char,
      x + cos * advance,
      y + sin * advance,
      options,
      color
    );
    advance += width;
  }
}
