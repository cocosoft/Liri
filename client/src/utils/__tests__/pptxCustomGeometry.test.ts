import { describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import {
  applyPptxCustomGeometry,
  extractPptxCustomGeometryShapes,
} from "../pptxCustomGeometry";
import { preparePptxForPreview } from "../pptxPreviewNormalize";

const NS_DECL =
  'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

function customShapeXml(options: {
  off: readonly [number, number];
  ext: readonly [number, number];
  pathW: number;
  pathH: number;
  extraXfrmAttrs?: string;
}, pathXml: string): string {
  const [x, y] = options.off;
  const [cx, cy] = options.ext;
  return (
    "<p:sp><p:nvSpPr><p:cNvPr id=\"2\" name=\"Freeform 1\"/><p:cNvSpPr/></p:nvSpPr>" +
    "<p:spPr>" +
    `<a:xfrm${options.extraXfrmAttrs ?? ""}><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
    `<a:custGeom><a:avLst/><a:pathLst><a:path w="${options.pathW}" h="${options.pathH}">` +
    pathXml +
    "</a:path></a:pathLst></a:custGeom>" +
    "<a:solidFill><a:srgbClr val=\"4F81BD\"/></a:solidFill>" +
    "</p:spPr></p:sp>"
  );
}

const TRAPEZOID_PATH =
  "<a:moveTo><a:pt x=\"0\" y=\"50\"/></a:moveTo>" +
  "<a:lnTo><a:pt x=\"100\" y=\"50\"/></a:lnTo>" +
  "<a:lnTo><a:pt x=\"80\" y=\"0\"/></a:lnTo>" +
  "<a:lnTo><a:pt x=\"20\" y=\"0\"/></a:lnTo>" +
  "<a:close/>";

describe("extractPptxCustomGeometryShapes", () => {
  it("把 custGeom 路径换算为形状外接框坐标（EMU→px@96dpi）", () => {
    const xml =
      `<p:sld ${NS_DECL}><p:cSld><p:spTree>` +
      customShapeXml(
        { off: [914400, 914400], ext: [1828800, 914400], pathW: 100, pathH: 50 },
        TRAPEZOID_PATH,
      ) +
      "</p:spTree></p:cSld></p:sld>";
    const shapes = extractPptxCustomGeometryShapes(xml);
    expect(shapes).toHaveLength(1);
    expect(shapes[0]).toMatchObject({
      x: 96,
      y: 96,
      width: 192,
      height: 96,
      rotation: 0,
      flipH: false,
      flipV: false,
    });
    expect(shapes[0]!.d).toBe(
      "M 0 96 L 192 96 L 153.6 0 L 38.4 0 Z",
    );
  });

  it("支持翻转与旋转，并把曲线指令转换为 SVG 路径", () => {
    const curvePath =
      "<a:moveTo><a:pt x=\"0\" y=\"0\"/></a:moveTo>" +
      "<a:cubicBezTo><a:pt x=\"25\" y=\"50\"/><a:pt x=\"75\" y=\"0\"/><a:pt x=\"100\" y=\"50\"/></a:cubicBezTo>" +
      "<a:close/>";
    const xml =
      `<p:sld ${NS_DECL}><p:cSld><p:spTree>` +
      customShapeXml(
        {
          off: [0, 0],
          ext: [914400, 914400],
          pathW: 100,
          pathH: 50,
          extraXfrmAttrs: ' rot="5400000" flipH="1"',
        },
        curvePath,
      ) +
      "</p:spTree></p:cSld></p:sld>";
    const shapes = extractPptxCustomGeometryShapes(xml);
    expect(shapes).toHaveLength(1);
    expect(shapes[0]).toMatchObject({ rotation: 90, flipH: true, flipV: false });
    // x 方向镜像：0→96、25→72、75→24、100→0；y 按 50→96 比例放大
    expect(shapes[0]!.d).toBe(
      "M 96 0 C 72 96 24 0 0 96 Z",
    );
  });

  it("路径点使用非数值引用时跳过该形状（保留占位矩形）", () => {
    const guidePath =
      "<a:moveTo><a:pt x=\"hc\" y=\"0\"/></a:moveTo>" +
      "<a:lnTo><a:pt x=\"100\" y=\"50\"/></a:lnTo>";
    const xml =
      `<p:sld ${NS_DECL}><p:cSld><p:spTree>` +
      customShapeXml(
        { off: [0, 0], ext: [914400, 914400], pathW: 100, pathH: 50 },
        guidePath,
      ) +
      "</p:spTree></p:cSld></p:sld>";
    expect(extractPptxCustomGeometryShapes(xml)).toEqual([]);
  });
});

describe("applyPptxCustomGeometry", () => {
  it("把匹配外接框与旋转的占位 rect 替换为路径并沿用填充/描边", () => {
    const markup =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">' +
      '<g data-layer="slide-content">' +
      '<g transform="translate(96, 96)">' +
      '<rect width="192" height="96" fill="url(#gradient_1)" stroke="#4F81BD" stroke-width="1.33"/>' +
      "<foreignObject width=\"192\" height=\"96\"/>" +
      "</g>" +
      '<g transform="translate(10, 10) rotate(90, 5, 5)">' +
      '<rect width="10" height="10" fill="#000000" stroke="none"/>' +
      "</g>" +
      "</g></svg>";
    const doc = new DOMParser().parseFromString(markup, "image/svg+xml");
    const root = doc.documentElement;
    const changed = applyPptxCustomGeometry(root, [
      {
        x: 96,
        y: 96,
        width: 192,
        height: 96,
        rotation: 0,
        flipH: false,
        flipV: false,
        d: "M 0 96 L 192 96 L 153.6 0 L 38.4 0 Z",
      },
    ]);
    expect(changed).toBe(true);
    const group = root.querySelector("g[data-layer] > g")!;
    const path = group.firstElementChild!;
    expect(path.localName).toBe("path");
    expect(path.getAttribute("d")).toBe(
      "M 0 96 L 192 96 L 153.6 0 L 38.4 0 Z",
    );
    expect(path.getAttribute("fill")).toBe("url(#gradient_1)");
    expect(path.getAttribute("stroke")).toBe("#4F81BD");
    // 同组的外接框文字保持不动
    expect(group.querySelector("foreignObject")).not.toBeNull();
    // 未匹配的其它形状不受影响
    expect(
      root.querySelectorAll("g[data-layer] > g")[1]!.firstElementChild!
        .localName,
    ).toBe("rect");
    expect(applyPptxCustomGeometry(root, [])).toBe(false);
  });
});

describe("preparePptxForPreview 自定义几何归集", () => {
  it("按幻灯片下标合并母版、版式与幻灯片自身的 custGeom", () => {
    const files: Record<string, string> = {
      "ppt/presentation.xml":
        `<p:presentation ${NS_DECL}><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`,
      "ppt/_rels/presentation.xml.rels":
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>' +
        "</Relationships>",
      "ppt/slides/slide1.xml":
        `<p:sld ${NS_DECL}><p:cSld><p:spTree>` +
        customShapeXml(
          { off: [0, 0], ext: [914400, 914400], pathW: 100, pathH: 50 },
          TRAPEZOID_PATH,
        ) +
        "</p:spTree></p:cSld></p:sld>",
      "ppt/slides/_rels/slide1.xml.rels":
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>' +
        "</Relationships>",
      "ppt/slideLayouts/slideLayout1.xml":
        `<p:sldLayout ${NS_DECL}><p:cSld><p:spTree>` +
        customShapeXml(
          { off: [914400, 0], ext: [914400, 914400], pathW: 100, pathH: 50 },
          "<a:moveTo><a:pt x=\"0\" y=\"0\"/></a:moveTo><a:lnTo><a:pt x=\"100\" y=\"50\"/></a:lnTo>",
        ) +
        "</p:spTree></p:cSld></p:sldLayout>",
      "ppt/slideLayouts/_rels/slideLayout1.xml.rels":
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>' +
        "</Relationships>",
      "ppt/slideMasters/slideMaster1.xml":
        `<p:sldMaster ${NS_DECL}><p:cSld><p:spTree>` +
        customShapeXml(
          { off: [0, 914400], ext: [914400, 914400], pathW: 100, pathH: 50 },
          "<a:moveTo><a:pt x=\"0\" y=\"0\"/></a:moveTo><a:lnTo><a:pt x=\"100\" y=\"50\"/></a:lnTo>",
        ) +
        "</p:spTree></p:cSld></p:sldMaster>",
    };
    const zipped = zipSync(
      Object.fromEntries(
        Object.entries(files).map(([name, text]) => [name, strToU8(text)]),
      ),
    );
    const buffer = zipped.buffer.slice(
      zipped.byteOffset,
      zipped.byteOffset + zipped.byteLength,
    ) as ArrayBuffer;
    const prepared = preparePptxForPreview(buffer);
    const shapes = prepared.customGeometry.get(0) ?? [];
    // 顺序：母版 → 版式 → 幻灯片
    expect(shapes).toHaveLength(3);
    expect(shapes.map((shape) => [shape.x, shape.y])).toEqual([
      [0, 96],
      [96, 0],
      [0, 0],
    ]);
  });
});
