import { describe, expect, it, vi } from "vitest";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import {
  inlinePptxBlobImages,
  normalizePptxForPreview,
  PPTX_JUSTIFY_MARKER,
  PPTX_TEXT_WARP_MARKERS,
  takePptxTextWarpAdj,
} from "../pptxPreviewNormalize";

function buildPptx(files: Record<string, string>): ArrayBuffer {
  const zipped = zipSync(
    Object.fromEntries(
      Object.entries(files).map(([name, text]) => [name, strToU8(text)]),
    ),
  );
  return zipped.buffer.slice(
    zipped.byteOffset,
    zipped.byteOffset + zipped.byteLength,
  ) as ArrayBuffer;
}

describe("normalizePptxForPreview", () => {
  it("绝对关系路径转相对，并展开 mc:AlternateContent 的 Fallback 文本", () => {
    const input = buildPptx({
      "_rels/.rels":
        '<Relationships><Relationship Target="/ppt/presentation.xml"/></Relationships>',
      "ppt/_rels/presentation.xml.rels":
        '<Relationships><Relationship Target="/ppt/slides/slide1.xml"/></Relationships>',
      "ppt/slides/slide1.xml":
        '<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p>' +
        '<mc:AlternateContent><mc:Choice Requires="a14"><a14:m><m:oMath/></a14:m></mc:Choice>' +
        "<mc:Fallback><a:r><a:t>E = mc²</a:t></a:r></mc:Fallback></mc:AlternateContent>" +
        "</a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>",
    });
    const output = normalizePptxForPreview(input);
    expect(output).not.toBe(input);
    const files = unzipSync(new Uint8Array(output));
    expect(strFromU8(files["_rels/.rels"]!)).toContain(
      'Target="ppt/presentation.xml"',
    );
    expect(strFromU8(files["ppt/_rels/presentation.xml.rels"]!)).toContain(
      'Target="slides/slide1.xml"',
    );
    const slide = strFromU8(files["ppt/slides/slide1.xml"]!);
    expect(slide).not.toContain("AlternateContent");
    expect(slide).toContain("E = mc²");
  });

  it("slide 关系早于 slideMaster 时重排，避免误把幻灯片当母版解析", () => {
    const input = buildPptx({
      "ppt/_rels/presentation.xml.rels":
        '<Relationships>' +
        '<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide4.xml"/>' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>' +
        "</Relationships>",
    });
    const output = normalizePptxForPreview(input);
    expect(output).not.toBe(input);
    const rels = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/_rels/presentation.xml.rels"]!,
    );
    expect(rels.indexOf("slideMaster1.xml")).toBeLessThan(
      rels.indexOf("slide4.xml"),
    );
  });

  it("展开分组并按 chOff/chExt 缩放坐标（嵌套分组累积变换）", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
      "<p:cSld><p:spTree>" +
      '<p:grpSp><p:nvGrpSpPr><p:cNvPr id="2" name="outer"/></p:nvGrpSpPr>' +
      '<p:grpSpPr><a:xfrm><a:off x="1000" y="2000"/><a:ext cx="4000" cy="2000"/>' +
      '<a:chOff x="0" y="0"/><a:chExt cx="1000" cy="1000"/></a:xfrm></p:grpSpPr>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="3" name="direct"/></p:nvSpPr><p:spPr>' +
      '<a:xfrm><a:off x="100" y="200"/><a:ext cx="300" cy="100"/></a:xfrm>' +
      "</p:spPr></p:sp>" +
      '<p:grpSp><p:nvGrpSpPr><p:cNvPr id="4" name="nested"/></p:nvGrpSpPr>' +
      '<p:grpSpPr><a:xfrm><a:off x="500" y="500"/><a:ext cx="500" cy="500"/>' +
      '<a:chOff x="0" y="0"/><a:chExt cx="1000" cy="1000"/></a:xfrm></p:grpSpPr>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="5" name="inner"/></p:nvSpPr><p:spPr>' +
      '<a:xfrm><a:off x="200" y="200"/><a:ext cx="100" cy="100"/></a:xfrm>' +
      "</p:spPr></p:sp></p:grpSp>" +
      "</p:grpSp></p:spTree></p:cSld></p:sld>";
    const output = normalizePptxForPreview(
      buildPptx({ "ppt/slides/slide1.xml": slideXml }),
    );
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    expect(xml).not.toContain("grpSp");
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const shapes = Array.from(doc.getElementsByTagNameNS("*", "sp"));
    expect(shapes).toHaveLength(2);
    const bounds = (shape: Element) => {
      const xfrm = shape.getElementsByTagNameNS("*", "xfrm")[0]!;
      const off = xfrm.getElementsByTagNameNS("*", "off")[0]!;
      const ext = xfrm.getElementsByTagNameNS("*", "ext")[0]!;
      return [
        off.getAttribute("x"),
        off.getAttribute("y"),
        ext.getAttribute("cx"),
        ext.getAttribute("cy"),
      ];
    };
    // 外层分组 x 缩放 4 倍、y 缩放 2 倍
    expect(bounds(shapes[0]!)).toEqual(["1400", "2400", "1200", "200"]);
    // 内层分组先缩放 0.5，再经外层变换
    expect(bounds(shapes[1]!)).toEqual(["3400", "3200", "200", "100"]);
  });

  it("展开分组时旋转 90° 的子形状按分组轴交换 x/y 缩放比例", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
      "<p:cSld><p:spTree>" +
      '<p:grpSp><p:nvGrpSpPr><p:cNvPr id="2" name="grp"/></p:nvGrpSpPr>' +
      '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="4000" cy="2000"/>' +
      '<a:chOff x="0" y="0"/><a:chExt cx="1000" cy="1000"/></a:xfrm></p:grpSpPr>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="3" name="rotated"/></p:nvSpPr><p:spPr>' +
      '<a:xfrm rot="5400000"><a:off x="100" y="200"/><a:ext cx="300" cy="100"/></a:xfrm>' +
      "</p:spPr></p:sp></p:grpSp>" +
      "</p:spTree></p:cSld></p:sld>";
    const output = normalizePptxForPreview(
      buildPptx({ "ppt/slides/slide1.xml": slideXml }),
    );
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const xfrm = doc
      .getElementsByTagNameNS("*", "sp")[0]!
      .getElementsByTagNameNS("*", "xfrm")[0]!;
    const off = xfrm.getElementsByTagNameNS("*", "off")[0]!;
    const ext = xfrm.getElementsByTagNameNS("*", "ext")[0]!;
    // 分组 x 缩放 4 倍、y 缩放 2 倍；90° 旋转后本地宽对应 y 轴、高对应 x 轴
    expect([
      off.getAttribute("x"),
      off.getAttribute("y"),
      ext.getAttribute("cx"),
      ext.getAttribute("cy"),
      xfrm.getAttribute("rot"),
    ]).toEqual(["700", "300", "600", "400", "5400000"]);
  });

  it("把 pptx-viewer 不支持的圈码自动编号具体化为 ①② 文本", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
      "<p:cSld><p:spTree>" +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="list"/></p:nvSpPr><p:spPr/>' +
      "<p:txBody><a:bodyPr/><a:lstStyle/>" +
      '<a:p><a:pPr indent="-36195"><a:buAutoNum type="circleNumDbPlain"/></a:pPr>' +
      '<a:r><a:rPr sz="1200"/><a:t>甲</a:t></a:r></a:p>' +
      '<a:p><a:pPr indent="-36195"><a:buAutoNum type="circleNumDbPlain"/></a:pPr>' +
      '<a:r><a:rPr sz="1200"/><a:t>乙</a:t></a:r></a:p>' +
      '<a:p><a:pPr><a:buAutoNum type="arabicPeriod"/></a:pPr>' +
      '<a:r><a:rPr sz="1200"/><a:t>丙</a:t></a:r></a:p>' +
      "</p:txBody></p:sp>" +
      "</p:spTree></p:cSld></p:sld>";
    const output = normalizePptxForPreview(
      buildPptx({ "ppt/slides/slide1.xml": slideXml }),
    );
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const paragraphs = Array.from(doc.getElementsByTagNameNS("*", "p"));
    const texts = paragraphs.map((p) =>
      Array.from(p.getElementsByTagNameNS("*", "t"))
        .map((t) => t.textContent)
        .join(""),
    );
    expect(texts).toEqual(["①甲", "②乙", "丙"]);
    expect(xml).not.toContain("circleNumDbPlain");
    // 原生支持的 arabicPeriod 保留给 pptx-viewer 渲染
    expect(xml).toContain("buAutoNum");
    expect(xml).toContain("arabicPeriod");
  });

  it("版式里的页码字段按页注入到幻灯片并替换为当前页号", () => {
    const ns =
      'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
    const input = buildPptx({
      "ppt/presentation.xml":
        `<p:presentation ${ns}><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`,
      "ppt/_rels/presentation.xml.rels":
        '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>',
      "ppt/slides/slide1.xml":
        `<p:sld ${ns}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/></p:spTree></p:cSld></p:sld>`,
      "ppt/slides/_rels/slide1.xml.rels":
        '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>',
      "ppt/slideLayouts/slideLayout1.xml":
        `<p:sldLayout ${ns}><p:cSld><p:spTree>` +
        '<p:sp><p:nvSpPr><p:cNvPr id="2" name="页码"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>' +
        '<p:spPr><a:xfrm><a:off x="100" y="200"/><a:ext cx="300" cy="50"/></a:xfrm></p:spPr>' +
        '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:fld id="{A}" type="slidenum">' +
        '<a:rPr lang="en-US" sz="1200"/></a:fld></a:p></p:txBody></p:sp>' +
        "</p:spTree></p:cSld></p:sldLayout>",
    });
    const output = normalizePptxForPreview(input);
    const slide = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    expect(slide).toContain("页码");
    expect(slide).toContain('<a:t>1</a:t>');
    expect(slide).not.toContain("slidenum");
  });

  it("展开分组时把子形状的 grpFill 解析为最近分组的填充", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
      "<p:cSld><p:spTree>" +
      '<p:grpSp><p:nvGrpSpPr><p:cNvPr id="2" name="grp"/></p:nvGrpSpPr>' +
      '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm>' +
      '<a:solidFill><a:srgbClr val="619FD7"/></a:solidFill></p:grpSpPr>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="3" name="inner"/></p:nvSpPr><p:spPr>' +
      '<a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm>' +
      '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:grpFill/>' +
      "</p:spPr></p:sp></p:grpSp>" +
      "</p:spTree></p:cSld></p:sld>";
    const output = normalizePptxForPreview(
      buildPptx({ "ppt/slides/slide1.xml": slideXml }),
    );
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    expect(xml).not.toContain("grpFill");
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const fill = doc
      .getElementsByTagNameNS("*", "sp")[0]!
      .getElementsByTagNameNS("*", "solidFill")[0];
    expect(fill).toBeDefined();
    expect(fill!.getElementsByTagNameNS("*", "srgbClr")[0]!.getAttribute("val")).toBe(
      "619FD7",
    );
  });

  it("烘焙颜色算子（lumMod/tint）并解析 sysClr，主题色取自母版链", () => {
    const files = {
      "ppt/slides/slide1.xml":
        '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
        'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>' +
        "<p:sp><p:spPr><a:solidFill>" +
        '<a:schemeClr val="accent5"><a:lumMod val="75000"/></a:schemeClr>' +
        "</a:solidFill><a:ln><a:solidFill>" +
        '<a:srgbClr val="112233"><a:tint val="50000"/></a:srgbClr>' +
        "</a:solidFill></a:ln></p:spPr></p:sp>" +
        "<p:sp><p:spPr><a:solidFill><a:sysClr val=\"window\" lastClr=\"FFFFFF\"/></a:solidFill></p:spPr></p:sp>" +
        "<p:sp><p:spPr><a:solidFill><a:schemeClr val=\"accent5\"/></a:solidFill></p:spPr></p:sp>" +
        "<p:sp><p:spPr><a:prstGeom prst=\"roundRect\"><a:avLst/></a:prstGeom></p:spPr>" +
        "<p:style><a:fontRef idx=\"minor\"><a:schemeClr val=\"bg1\"/></a:fontRef></p:style>" +
        "<p:txBody><a:bodyPr/><a:p><a:r><a:rPr lang=\"zh-CN\"/><a:t>白字</a:t></a:r></a:p></p:txBody></p:sp>" +
        "</p:spTree></p:cSld></p:sld>",
      "ppt/slides/_rels/slide1.xml.rels":
        '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>',
      "ppt/slideLayouts/slideLayout1.xml":
        '<p:sldLayout xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree/></p:cSld></p:sldLayout>',
      "ppt/slideLayouts/_rels/slideLayout1.xml.rels":
        '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>',
      "ppt/slideMasters/slideMaster1.xml":
        '<p:sldMaster xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree/></p:cSld></p:sldMaster>',
      "ppt/slideMasters/_rels/slideMaster1.xml.rels":
        '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/></Relationships>',
      "ppt/theme/theme1.xml":
        '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements><a:clrScheme name="t">' +
        '<a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>' +
        '<a:accent5><a:srgbClr val="4472C4"/></a:accent5>' +
        "</a:clrScheme></a:themeElements></a:theme>",
    };
    const output = normalizePptxForPreview(buildPptx(files));
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    expect(xml).not.toContain("lumMod");
    expect(xml).not.toContain("tint");
    expect(xml).not.toContain("sysClr");
    expect(xml).toContain('val="2F5597"');
    // tint 50%：112233 → 889199（向白色混合一半）
    expect(xml).toContain('val="889199"');
    expect(xml).toContain('val="FFFFFF"');
    // 无变换的 schemeClr 也按所属主题固化为 srgbClr（避免多主题取色错误）
    expect(xml).not.toContain('val="accent5"');
    expect(xml).toContain('val="4472C4"');
    // p:style/fontRef 的默认文字颜色落到无颜色 run 上（bg1 解析为白色）
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const textRun = Array.from(
      doc.getElementsByTagNameNS("*", "r"),
    ).find((r) => (r.textContent ?? "").includes("白字"))!;
    expect(
      textRun
        .getElementsByTagNameNS("*", "rPr")[0]!
        .getElementsByTagNameNS("*", "srgbClr")[0]!
        .getAttribute("val"),
    ).toBe("FFFFFF");
  });

  it("按母版链解析主题字体引用（+mn-lt/+mn-ea 固化为该母版主题字体）", () => {
    const files = {
      "ppt/slides/slide1.xml":
        '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
        'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>' +
        "<p:sp><p:txBody><a:bodyPr/><a:p><a:r><a:rPr lang=\"en-US\">" +
        '<a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/>' +
        "</a:rPr><a:t>Theme font</a:t></a:r></a:p></p:txBody></p:sp>" +
        "</p:spTree></p:cSld></p:sld>",
      "ppt/slides/_rels/slide1.xml.rels":
        '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>',
      "ppt/slideLayouts/slideLayout1.xml":
        '<p:sldLayout xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree/></p:cSld></p:sldLayout>',
      "ppt/slideLayouts/_rels/slideLayout1.xml.rels":
        '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>',
      "ppt/slideMasters/slideMaster1.xml":
        '<p:sldMaster xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree/></p:cSld></p:sldMaster>',
      "ppt/slideMasters/_rels/slideMaster1.xml.rels":
        '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme2.xml"/></Relationships>',
      "ppt/theme/theme2.xml":
        '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements>' +
        '<a:fontScheme name="t"><a:majorFont><a:latin typeface="等线 Light"/><a:ea typeface=""/>' +
        '<a:font script="Hans" typeface="等线 Light"/></a:majorFont>' +
        '<a:minorFont><a:latin typeface="微软雅黑"/><a:ea typeface="微软雅黑"/></a:minorFont>' +
        "</a:fontScheme></a:themeElements></a:theme>",
    };
    const output = normalizePptxForPreview(buildPptx(files));
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    expect(xml).not.toContain("+mn-lt");
    expect(xml).not.toContain("+mn-ea");
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const latin = doc.getElementsByTagNameNS("*", "latin")[0]!;
    const ea = doc.getElementsByTagNameNS("*", "ea")[0]!;
    expect(latin.getAttribute("typeface")).toBe("微软雅黑");
    expect(ea.getAttribute("typeface")).toBe("微软雅黑");
  });

  it("页码字段（a:fld slidenum）按页序补成文本 run", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>' +
      "<p:sp><p:txBody><a:bodyPr/><a:p>" +
      "<a:r><a:t>- </a:t></a:r>" +
      '<a:fld id="{11111111-1111-1111-1111-111111111111}" type="slidenum">' +
      '<a:rPr lang="zh-CN" sz="1400"/></a:fld>' +
      "<a:r><a:t> -</a:t></a:r>" +
      "</a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>";
    const output = normalizePptxForPreview(
      buildPptx({
        "ppt/presentation.xml":
          '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
          'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
          '<p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>',
        "ppt/_rels/presentation.xml.rels":
          '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>',
        "ppt/slides/slide1.xml": slideXml,
      }),
    );
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    expect(xml).not.toContain("slidenum");
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const texts = Array.from(doc.getElementsByTagNameNS("*", "t")).map(
      (node) => node.textContent ?? "",
    );
    expect(texts).toHaveLength(3);
    expect(texts[1]).toBe("1");
  });

  it("系统预设虚线映射为 pptx-viewer 支持的 dash/dot/dashDot", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>' +
      "<p:sp><p:spPr><a:ln><a:solidFill><a:srgbClr val=\"808080\"/></a:solidFill>" +
      '<a:prstDash val="sysDash"/></a:ln></p:spPr></p:sp>' +
      "<p:sp><p:spPr><a:ln><a:solidFill><a:srgbClr val=\"808080\"/></a:solidFill>" +
      '<a:prstDash val="sysDot"/></a:ln></p:spPr></p:sp>' +
      "<p:sp><p:spPr><a:ln><a:solidFill><a:srgbClr val=\"808080\"/></a:solidFill>" +
      '<a:prstDash val="lgDashDot"/></a:ln></p:spPr></p:sp>' +
      "</p:spTree></p:cSld></p:sld>";
    const output = normalizePptxForPreview(
      buildPptx({ "ppt/slides/slide1.xml": slideXml }),
    );
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    expect(xml).not.toContain("sysDash");
    expect(xml).not.toContain("sysDot");
    expect(xml).not.toContain("lgDashDot");
    expect(xml).toContain('val="dash"');
    expect(xml).toContain('val="dot"');
    expect(xml).toContain('val="dashDot"');
  });

  it("bodyPr wrap=none 的文本体加零宽不折行标记", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>' +
      "<p:sp><p:txBody><a:bodyPr wrap=\"none\" anchor=\"ctr\"/>" +
      "<a:p><a:r><a:rPr sz=\"800\"/><a:t>综合管理体系</a:t></a:r></a:p>" +
      "</p:txBody></p:sp>" +
      "<p:sp><p:txBody><a:bodyPr wrap=\"square\"/>" +
      "<a:p><a:r><a:rPr sz=\"800\"/><a:t>正常换行</a:t></a:r></a:p>" +
      "</p:txBody></p:sp>" +
      "</p:spTree></p:cSld></p:sld>";
    const output = normalizePptxForPreview(
      buildPptx({ "ppt/slides/slide1.xml": slideXml }),
    );
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    expect(xml).toContain("\u2063综合管理体系");
    expect(xml).not.toContain("\u2063正常换行");
  });

  it("非占位符缺省字号补 18pt，无母版样式的标题占位符按 PowerPoint 默认 44pt", () => {
    const runXml = "<a:r><a:rPr lang=\"zh-CN\"/><a:t>标题</a:t></a:r>";
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>' +
      "<p:sp><p:nvSpPr><p:cNvPr id=\"2\" name=\"textbox\"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>" +
      "<p:txBody><a:bodyPr/><a:p>" +
      runXml +
      '</a:p><a:p><a:r><a:rPr lang="zh-CN" sz="1400"/><a:t>指定字号</a:t></a:r></a:p></p:txBody></p:sp>' +
      "<p:sp><p:nvSpPr><p:cNvPr id=\"3\" name=\"placeholder\"/><p:cNvSpPr/><p:nvPr><p:ph type=\"title\"/></p:nvPr></p:nvSpPr>" +
      "<p:txBody><a:bodyPr/><a:p>" +
      runXml +
      "</a:p></p:txBody></p:sp>" +
      "</p:spTree></p:cSld></p:sld>";
    const output = normalizePptxForPreview(
      buildPptx({ "ppt/slides/slide1.xml": slideXml }),
    );
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const shapes = Array.from(doc.getElementsByTagNameNS("*", "sp"));
    const runSz = (shape: Element, index: number) => {
      const run = shape.getElementsByTagNameNS("*", "r")[index]!;
      return run.getElementsByTagNameNS("*", "rPr")[0]!.getAttribute("sz");
    };
    expect(runSz(shapes[0]!, 0)).toBe("1800");
    expect(runSz(shapes[0]!, 1)).toBe("1400");
    expect(runSz(shapes[1]!, 0)).toBe("4400");
  });

  it("正文占位符套用 PowerPoint 默认级别样式（28pt、项目符号、行距与缩进）", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>' +
      "<p:sp><p:nvSpPr><p:cNvPr id=\"2\" name=\"body\"/><p:cNvSpPr/><p:nvPr><p:ph type=\"body\" idx=\"1\"/></p:nvPr></p:nvSpPr>" +
      "<p:txBody><a:bodyPr/><a:p><a:r><a:rPr lang=\"zh-CN\"/><a:t>正文段落</a:t></a:r></a:p></p:txBody></p:sp>" +
      "</p:spTree></p:cSld></p:sld>";
    const output = normalizePptxForPreview(
      buildPptx({ "ppt/slides/slide1.xml": slideXml }),
    );
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const rPr = doc.getElementsByTagNameNS("*", "r")[0]!.getElementsByTagNameNS("*", "rPr")[0]!;
    expect(rPr.getAttribute("sz")).toBe("2800");
    const pPr = doc.getElementsByTagNameNS("*", "pPr")[0]!;
    expect(pPr.getAttribute("marL")).toBe("228600");
    expect(pPr.getAttribute("indent")).toBe("-228600");
    expect(pPr.getElementsByTagNameNS("*", "buChar")[0]!.getAttribute("char")).toBe("•");
    expect(
      pPr.getElementsByTagNameNS("*", "spcPct")[0]!.getAttribute("val"),
    ).toBe("144000");
  });

  it("表格单元格缺省字号补 18pt（避免落到浏览器默认 16px）", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>' +
      "<p:graphicFrame><a:graphic><a:graphicData uri=\"http://schemas.openxmlformats.org/drawingml/2006/table\"><a:tbl>" +
      "<a:tr h=\"370840\"><a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang=\"zh-CN\"/><a:t>单元格</a:t></a:r></a:p></a:txBody></a:tc></a:tr>" +
      "</a:tbl></a:graphicData></a:graphic></p:graphicFrame>" +
      "</p:spTree></p:cSld></p:sld>";
    const output = normalizePptxForPreview(
      buildPptx({ "ppt/slides/slide1.xml": slideXml }),
    );
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const rPr = doc.getElementsByTagNameNS("*", "r")[0]!.getElementsByTagNameNS("*", "rPr")[0]!;
    expect(rPr.getAttribute("sz")).toBe("1800");
  });

  it("Wingdings 项目符号字符换算为 Unicode 字形，普通字体项目符号保持不变", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>' +
      "<p:sp><p:txBody><a:bodyPr/><a:p><a:pPr><a:buFont typeface=\"Wingdings\"/><a:buChar char=\"Ø\"/></a:pPr>" +
      "<a:r><a:t>箭头条目</a:t></a:r></a:p><a:p><a:pPr><a:buFont typeface=\"Arial\"/><a:buChar char=\"•\"/></a:pPr>" +
      "<a:r><a:t>圆点条目</a:t></a:r></a:p></p:txBody></p:sp>" +
      "</p:spTree></p:cSld></p:sld>";
    const output = normalizePptxForPreview(
      buildPptx({ "ppt/slides/slide1.xml": slideXml }),
    );
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const chars = Array.from(doc.getElementsByTagNameNS("*", "buChar"));
    expect(chars[0]!.getAttribute("char")).toBe("➢");
    expect(chars[1]!.getAttribute("char")).toBe("•");
    const fonts = Array.from(doc.getElementsByTagNameNS("*", "buFont"));
    expect(fonts[0]!.getAttribute("typeface")).toBe("Segoe UI Symbol");
    expect(fonts[1]!.getAttribute("typeface")).toBe("Arial");
  });

  it("空段落不保留项目符号（PowerPoint 仅对含文字段落渲染符号）", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>' +
      "<p:sp><p:txBody><a:bodyPr/><a:p><a:pPr><a:buFont typeface=\"Wingdings\"/><a:buChar char=\"n\"/></a:pPr>" +
      "<a:endParaRPr lang=\"zh-CN\"/></a:p>" +
      "<a:p><a:pPr><a:buFont typeface=\"Wingdings\"/><a:buChar char=\"Ø\"/></a:pPr>" +
      "<a:r><a:t>有文字的条目</a:t></a:r></a:p></p:txBody></p:sp>" +
      "</p:spTree></p:cSld></p:sld>";
    const output = normalizePptxForPreview(
      buildPptx({ "ppt/slides/slide1.xml": slideXml }),
    );
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const paragraphs = Array.from(doc.getElementsByTagNameNS("*", "p"));
    expect(paragraphs[0]!.getElementsByTagNameNS("*", "buChar")).toHaveLength(0);
    expect(paragraphs[0]!.getElementsByTagNameNS("*", "buNone")).toHaveLength(1);
    const chars = Array.from(doc.getElementsByTagNameNS("*", "buChar"));
    expect(chars).toHaveLength(1);
    expect(chars[0]!.getAttribute("char")).toBe("➢");
  });

  it("优先使用 svgBlip 的 SVG 源（位图回退可能为空文件）", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
      'xmlns:asvg="http://schemas.microsoft.com/office/drawing/2016/SVG/main"><p:cSld><p:spTree>' +
      "<p:pic><p:blipFill><a:blip r:embed=\"rId1\"><a:extLst><a:ext uri=\"{96DAC541-7B7A-43D3-8B79-37D633B846F1}\">" +
      "<asvg:svgBlip r:embed=\"rId2\"/></a:ext></a:extLst></a:blip></p:blipFill></p:pic>" +
      "</p:spTree></p:cSld></p:sld>";
    const output = normalizePptxForPreview(
      buildPptx({
        "ppt/presentation.xml":
          '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>',
        "ppt/slides/slide1.xml": slideXml,
        "ppt/slides/_rels/slide1.xml.rels":
          '<Relationships>' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/blank.png"/>' +
          '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/icon.svg"/>' +
          "</Relationships>",
      }),
    );
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const blip = doc.getElementsByTagNameNS("*", "blip")[0]!;
    expect(blip.getAttribute("r:embed")).toBe("rId2");
  });

  it("两端对齐段落写入零宽标记（pptx-viewer 丢失 algn=just 信息）", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>' +
      "<p:sp><p:txBody><a:bodyPr/><a:p><a:pPr algn=\"just\"/>" +
      "<a:r><a:t>两端对齐正文</a:t></a:r></a:p>" +
      "<a:p><a:pPr algn=\"l\"/><a:r><a:t>左对齐正文</a:t></a:r></a:p></p:txBody></p:sp>" +
      "</p:spTree></p:cSld></p:sld>";
    const output = normalizePptxForPreview(
      buildPptx({ "ppt/slides/slide1.xml": slideXml }),
    );
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const texts = Array.from(doc.getElementsByTagNameNS("*", "t")).map(
      (node) => node.textContent ?? "",
    );
    expect(texts[0]!.startsWith(PPTX_JUSTIFY_MARKER)).toBe(true);
    expect(texts[0]).toContain("两端对齐正文");
    expect(texts[1]).toBe("左对齐正文");
  });

  it("文字渐变填充取首个色标近似为 solidFill（pptx-viewer 忽略渐变文字会变黑）", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>' +
      "<p:sp><p:txBody><a:bodyPr/><a:p><a:r><a:rPr lang=\"zh-CN\" sz=\"2000\">" +
      '<a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="0072C4"/></a:gs>' +
      '<a:gs pos="100000"><a:srgbClr val="0055AA"/></a:gs></a:gsLst><a:lin ang="5400000"/></a:gradFill>' +
      "</a:rPr><a:t>蓝色标题</a:t></a:r></a:p></p:txBody></p:sp>" +
      "</p:spTree></p:cSld></p:sld>";
    const output = normalizePptxForPreview(
      buildPptx({ "ppt/slides/slide1.xml": slideXml }),
    );
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const rPr = doc.getElementsByTagNameNS("*", "rPr")[0]!;
    expect(rPr.getElementsByTagNameNS("*", "gradFill")).toHaveLength(0);
    const fill = rPr.getElementsByTagNameNS("*", "solidFill")[0]!;
    expect(
      fill.getElementsByTagNameNS("*", "srgbClr")[0]!.getAttribute("val"),
    ).toBe("0072C4");
  });

  it("解析 p:style 的 lnRef/fillRef，并把渐变描边近似为纯色", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>' +
      "<p:cxnSp><p:nvCxnSpPr><p:cNvPr id=\"5\" name=\"conn\"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr>" +
      "<p:spPr><a:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"914400\" cy=\"0\"/></a:xfrm>" +
      "<a:prstGeom prst=\"straightConnector1\"><a:avLst/></a:prstGeom>" +
      "<a:ln w=\"25400\"><a:tailEnd type=\"triangle\"/></a:ln></p:spPr>" +
      "<p:style><a:lnRef idx=\"2\"><a:schemeClr val=\"accent1\"/></a:lnRef>" +
      "<a:fillRef idx=\"0\"><a:srgbClr val=\"FFFFFF\"/></a:fillRef>" +
      "<a:effectRef idx=\"0\"><a:srgbClr val=\"FFFFFF\"/></a:effectRef>" +
      "<a:fontRef idx=\"minor\"><a:schemeClr val=\"tx1\"/></a:fontRef></p:style></p:cxnSp>" +
      "<p:sp><p:nvSpPr><p:cNvPr id=\"6\" name=\"styled\"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>" +
      "<p:spPr><a:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"914400\" cy=\"914400\"/></a:xfrm>" +
      "<a:prstGeom prst=\"rect\"><a:avLst/></a:prstGeom></p:spPr>" +
      "<p:style><a:lnRef idx=\"0\"><a:srgbClr val=\"000000\"/></a:lnRef>" +
      "<a:fillRef idx=\"1\"><a:srgbClr val=\"00FF00\"/></a:fillRef>" +
      "<a:effectRef idx=\"0\"><a:srgbClr val=\"FFFFFF\"/></a:effectRef>" +
      "<a:fontRef idx=\"minor\"><a:schemeClr val=\"tx1\"/></a:fontRef></p:style></p:sp>" +
      "<p:sp><p:nvSpPr><p:cNvPr id=\"7\" name=\"border\"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>" +
      "<p:spPr><a:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"914400\" cy=\"914400\"/></a:xfrm>" +
      "<a:prstGeom prst=\"rect\"><a:avLst/></a:prstGeom><a:noFill/>" +
      "<a:ln w=\"12700\"><a:gradFill><a:gsLst>" +
      "<a:gs pos=\"0\"><a:srgbClr val=\"FFFFFF\"><a:alpha val=\"0\"/></a:srgbClr></a:gs>" +
      "<a:gs pos=\"100000\"><a:srgbClr val=\"0055AA\"/></a:gs>" +
      "</a:gsLst></a:gradFill></a:ln></p:spPr></p:sp>" +
      "<p:sp useBgFill=\"1\"><p:nvSpPr><p:cNvPr id=\"8\" name=\"bgfill\"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>" +
      "<p:spPr><a:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"914400\" cy=\"914400\"/></a:xfrm>" +
      "<a:prstGeom prst=\"roundRect\"><a:avLst/></a:prstGeom><a:ln w=\"12700\"><a:noFill/></a:ln></p:spPr>" +
      "<p:style><a:lnRef idx=\"0\"><a:srgbClr val=\"000000\"/></a:lnRef>" +
      "<a:fillRef idx=\"1\"><a:srgbClr val=\"5B9BD5\"/></a:fillRef>" +
      "<a:effectRef idx=\"0\"><a:srgbClr val=\"FFFFFF\"/></a:effectRef>" +
      "<a:fontRef idx=\"minor\"><a:schemeClr val=\"tx1\"/></a:fontRef></p:style></p:sp>" +
      "</p:spTree></p:cSld></p:sld>";
    const output = normalizePptxForPreview(
      buildPptx({ "ppt/slides/slide1.xml": slideXml }),
    );
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const shapes = Array.from(doc.getElementsByTagName("*")).filter(
      (el) => el.localName === "cxnSp" || el.localName === "sp",
    );
    const connectorLn = shapes[0]!.getElementsByTagNameNS("*", "ln")[0]!;
    expect(
      connectorLn.getElementsByTagNameNS("*", "solidFill")[0]!
        .getElementsByTagNameNS("*", "schemeClr")[0]!
        .getAttribute("val"),
    ).toBe("accent1");
    const styledFill = shapes[1]!
      .getElementsByTagNameNS("*", "spPr")[0]!
      .getElementsByTagNameNS("*", "solidFill")[0]!;
    expect(
      styledFill.getElementsByTagNameNS("*", "srgbClr")[0]!.getAttribute("val"),
    ).toBe("00FF00");
    const borderLn = shapes[2]!.getElementsByTagNameNS("*", "ln")[0]!;
    expect(borderLn.getElementsByTagNameNS("*", "gradFill")).toHaveLength(0);
    expect(
      borderLn.getElementsByTagNameNS("*", "srgbClr")[0]!.getAttribute("val"),
    ).toBe("0055AA");
    // useBgFill 的形状取幻灯片背景填充，不得套用 fillRef 变成色块
    const bgFillShape = shapes[3]!;
    expect(
      bgFillShape
        .getElementsByTagNameNS("*", "spPr")[0]!
        .getElementsByTagNameNS("*", "solidFill"),
    ).toHaveLength(0);
  });

  it("保留文本首尾空格的显示间距（「2. 」不丢空格）", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>' +
      "<p:sp><p:txBody><a:bodyPr/><a:p><a:r><a:t>2. </a:t></a:r><a:r><a:t>预期成效 标题</a:t></a:r></a:p></p:txBody></p:sp>" +
      "</p:spTree></p:cSld></p:sld>";
    const output = normalizePptxForPreview(
      buildPptx({ "ppt/slides/slide1.xml": slideXml }),
    );
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const texts = Array.from(doc.getElementsByTagNameNS("*", "t")).map(
      (t) => t.textContent,
    );
    expect(texts[0]).toBe("2.\uE000");
    expect(texts[1]).toBe("预期成效 标题");
  });

  it("bentArrow 改写为等效 custGeom 路径（按调整值生成圆角折弯箭头）", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>' +
      "<p:sp><p:nvSpPr><p:cNvPr id=\"8\" name=\"bent\"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>" +
      "<p:spPr><a:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"914400\" cy=\"228600\"/></a:xfrm>" +
      "<a:prstGeom prst=\"bentArrow\"><a:avLst>" +
      "<a:gd name=\"adj1\" fmla=\"val 8071\"/><a:gd name=\"adj2\" fmla=\"val 10958\"/>" +
      "<a:gd name=\"adj3\" fmla=\"val 11410\"/><a:gd name=\"adj4\" fmla=\"val 43719\"/>" +
      "</a:avLst></a:prstGeom><a:solidFill><a:srgbClr val=\"70AD47\"/></a:solidFill>" +
      "</p:spPr></p:sp>" +
      "</p:spTree></p:cSld></p:sld>";
    const output = normalizePptxForPreview(
      buildPptx({ "ppt/slides/slide1.xml": slideXml }),
    );
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    expect(xml).not.toContain('prst="bentArrow"');
    expect(xml).toContain("custGeom");
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const path = doc.getElementsByTagNameNS("*", "path")[0]!;
    expect(path.getAttribute("w")).toBe("100000");
    expect(path.getElementsByTagNameNS("*", "cubicBezTo").length).toBe(2);
    const tip = path
      .getElementsByTagNameNS("*", "moveTo")[0]!
      .getElementsByTagNameNS("*", "pt")[0]!;
    expect(tip.getAttribute("x")).toBe("100000");
  });

  it("百分比行距按 1.2em 基准换算，固定磅值行距折算为等效比例", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>' +
      "<p:sp><p:txBody><a:bodyPr/><a:p><a:pPr><a:lnSpc><a:spcPct val=\"150000\"/></a:lnSpc></a:pPr>" +
      "<a:r><a:rPr sz=\"2000\"/><a:t>百分比行距</a:t></a:r></a:p>" +
      "<a:p><a:pPr><a:lnSpc><a:spcPts val=\"2400\"/></a:lnSpc></a:pPr>" +
      "<a:r><a:rPr sz=\"2000\"/><a:t>固定行距</a:t></a:r></a:p></p:txBody></p:sp>" +
      "</p:spTree></p:cSld></p:sld>";
    const output = normalizePptxForPreview(
      buildPptx({ "ppt/slides/slide1.xml": slideXml }),
    );
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const lnSpcs = Array.from(doc.getElementsByTagNameNS("*", "lnSpc"));
    expect(
      lnSpcs[0]!.getElementsByTagNameNS("*", "spcPct")[0]!.getAttribute("val"),
    ).toBe("180000");
    // 24pt 固定行距 / 20pt 字号 = 1.2 倍 → 120000
    expect(
      lnSpcs[1]!.getElementsByTagNameNS("*", "spcPct")[0]!.getAttribute("val"),
    ).toBe("120000");
  });

  it("把 lstStyle 与 pPr/defRPr 的字号/加粗/颜色/对齐/行距具体化到段落与 run", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>' +
      "<p:sp><p:txBody><a:bodyPr/><a:lstStyle><a:lvl1pPr algn=\"ctr\">" +
      "<a:lnSpc><a:spcPct val=\"100000\"/></a:lnSpc>" +
      "<a:defRPr sz=\"3600\" b=\"1\"><a:solidFill><a:srgbClr val=\"70AD47\"/></a:solidFill>" +
      "<a:latin typeface=\"Arial\"/></a:defRPr></a:lvl1pPr></a:lstStyle>" +
      "<a:p><a:r><a:rPr lang=\"zh-CN\" i=\"1\"/><a:t>02</a:t></a:r></a:p>" +
      "<a:p><a:pPr><a:defRPr sz=\"1400\"><a:solidFill><a:srgbClr val=\"0055AA\"/></a:solidFill></a:defRPr></a:pPr>" +
      "<a:r><a:rPr lang=\"zh-CN\" b=\"1\"/><a:t>覆盖字号与颜色</a:t></a:r></a:p>" +
      "</p:txBody></p:sp>" +
      "</p:spTree></p:cSld></p:sld>";
    const output = normalizePptxForPreview(
      buildPptx({ "ppt/slides/slide1.xml": slideXml }),
    );
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const paragraphs = Array.from(doc.getElementsByTagNameNS("*", "p"));
    const firstPPr = paragraphs[0]!.getElementsByTagNameNS("*", "pPr")[0]!;
    expect(firstPPr.getAttribute("algn")).toBe("ctr");
    expect(firstPPr.getElementsByTagNameNS("*", "spcPct")[0]!.getAttribute("val")).toBe(
      "120000",
    );
    const firstRPr = paragraphs[0]!.getElementsByTagNameNS("*", "r")[0]!
      .getElementsByTagNameNS("*", "rPr")[0]!;
    expect(firstRPr.getAttribute("sz")).toBe("3600");
    expect(firstRPr.getAttribute("b")).toBe("1");
    expect(firstRPr.getAttribute("i")).toBe("1");
    expect(
      firstRPr.getElementsByTagNameNS("*", "srgbClr")[0]!.getAttribute("val"),
    ).toBe("70AD47");
    expect(
      firstRPr.getElementsByTagNameNS("*", "latin")[0]!.getAttribute("typeface"),
    ).toBe("Arial");
    // 段落自身 defRPr 优先于 lstStyle
    const secondRPr = paragraphs[1]!.getElementsByTagNameNS("*", "r")[0]!
      .getElementsByTagNameNS("*", "rPr")[0]!;
    expect(secondRPr.getAttribute("sz")).toBe("1400");
    expect(secondRPr.getAttribute("b")).toBe("1");
    expect(
      secondRPr.getElementsByTagNameNS("*", "srgbClr")[0]!.getAttribute("val"),
    ).toBe("0055AA");
  });

  it("flowChartOffpageConnector 改写为带下尖角的 custGeom 路径", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>' +
      "<p:sp><p:nvSpPr><p:cNvPr id=\"9\" name=\"offpage\"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>" +
      "<p:spPr><a:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"914400\" cy=\"914400\"/></a:xfrm>" +
      "<a:prstGeom prst=\"flowChartOffpageConnector\"><a:avLst/></a:prstGeom>" +
      "<a:solidFill><a:srgbClr val=\"4472C4\"/></a:solidFill></p:spPr></p:sp>" +
      "</p:spTree></p:cSld></p:sld>";
    const output = normalizePptxForPreview(
      buildPptx({ "ppt/slides/slide1.xml": slideXml }),
    );
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    expect(xml).not.toContain("flowChartOffpageConnector");
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const points = Array.from(doc.getElementsByTagNameNS("*", "pt")).map(
      (pt) => [pt.getAttribute("x"), pt.getAttribute("y")],
    );
    expect(points).toEqual([
      ["0", "0"],
      ["100000", "0"],
      ["100000", "80000"],
      ["50000", "100000"],
      ["0", "80000"],
    ]);
  });

  it("arc 弧形按起止角改写为等效 custGeom 圆弧路径", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>' +
      "<p:sp><p:nvSpPr><p:cNvPr id=\"10\" name=\"arc\"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>" +
      "<p:spPr><a:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"914400\" cy=\"914400\"/></a:xfrm>" +
      "<a:prstGeom prst=\"arc\"><a:avLst>" +
      "<a:gd name=\"adj1\" fmla=\"val 16200000\"/><a:gd name=\"adj2\" fmla=\"val 2528165\"/>" +
      "</a:avLst></a:prstGeom><a:noFill/></p:spPr></p:sp>" +
      "</p:spTree></p:cSld></p:sld>";
    const output = normalizePptxForPreview(
      buildPptx({ "ppt/slides/slide1.xml": slideXml }),
    );
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    expect(xml).not.toContain('prst="arc"');
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const arcTo = doc.getElementsByTagNameNS("*", "arcTo")[0]!;
    expect(arcTo.getAttribute("wR")).toBe("50000");
    // 270° → 42.14°，顺时针跨 0° 得 132.14° = 7928165
    expect(arcTo.getAttribute("swAng")).toBe("7928165");
    const move = doc.getElementsByTagNameNS("*", "moveTo")[0]!;
    const pt = move.getElementsByTagNameNS("*", "pt")[0]!;
    expect(pt.getAttribute("x")).toBe("50000");
    expect(pt.getAttribute("y")).toBe("0");
  });

  it("弧形/曲线文字（prstTxWarp arch/curve 族）注入零宽标记供预览层还原", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
      "<p:cSld><p:spTree>" +
      '<p:sp><p:txBody><a:bodyPr><a:prstTxWarp prst="textArchUp"/></a:bodyPr>' +
      "<a:p><a:r><a:t>企业决策视图</a:t></a:r></a:p></p:txBody></p:sp>" +
      '<p:sp><p:txBody><a:bodyPr><a:prstTxWarp prst="textArchDown"/></a:bodyPr>' +
      "<a:p><a:r><a:t>个人操作视图</a:t></a:r></a:p></p:txBody></p:sp>" +
      '<p:sp><p:txBody><a:bodyPr><a:prstTxWarp prst="textCurveUp"/></a:bodyPr>' +
      "<a:p><a:r><a:t>曲线向上</a:t></a:r></a:p></p:txBody></p:sp>" +
      '<p:sp><p:txBody><a:bodyPr><a:prstTxWarp prst="textArchDownPour"/></a:bodyPr>' +
      "<a:p><a:r><a:t>弧形向下填充</a:t></a:r></a:p></p:txBody></p:sp>" +
      '<p:sp><p:txBody><a:bodyPr><a:prstTxWarp prst="textWave2"/></a:bodyPr>' +
      "<a:p><a:r><a:t>双波文字</a:t></a:r></a:p></p:txBody></p:sp>" +
      '<p:sp><p:txBody><a:bodyPr><a:prstTxWarp prst="textDoubleWave1"/></a:bodyPr>' +
      "<a:p><a:r><a:t>双波纹</a:t></a:r></a:p></p:txBody></p:sp>" +
      "</p:spTree></p:cSld></p:sld>";
    const output = normalizePptxForPreview(
      buildPptx({ "ppt/slides/slide1.xml": slideXml }),
    );
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const contents = Array.from(doc.getElementsByTagNameNS("*", "t")).map(
      (node) => node.textContent ?? "",
    );
    expect(contents[0]?.startsWith(PPTX_TEXT_WARP_MARKERS.archUp)).toBe(true);
    expect(contents[0]).toContain("企业决策视图");
    expect(contents[1]?.startsWith(PPTX_TEXT_WARP_MARKERS.archDown)).toBe(
      true,
    );
    expect(contents[2]?.startsWith(PPTX_TEXT_WARP_MARKERS.archUp)).toBe(true);
    expect(contents[3]?.startsWith(PPTX_TEXT_WARP_MARKERS.archDown)).toBe(
      true,
    );
    expect(contents[4]?.startsWith(PPTX_TEXT_WARP_MARKERS.wave2)).toBe(true);
    expect(contents[5]?.startsWith(PPTX_TEXT_WARP_MARKERS.wave1)).toBe(true);
  });

  it("弧形文字 adj 以零宽位串随标记传递，多级段落显式零缩进不被默认缩进覆盖", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
      "<p:cSld><p:spTree>" +
      '<p:sp><p:txBody><a:bodyPr><a:prstTxWarp prst="textArchDown">' +
      '<a:avLst><a:gd name="adj" fmla="val 941061"/></a:avLst>' +
      "</a:prstTxWarp></a:bodyPr>" +
      '<a:p><a:pPr lvl="1" marL="0"/><a:r><a:t>个人操作视图</a:t></a:r></a:p>' +
      "</p:txBody></p:sp>" +
      "</p:spTree></p:cSld></p:sld>";
    const output = normalizePptxForPreview(
      buildPptx({ "ppt/slides/slide1.xml": slideXml }),
    );
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const text = doc.getElementsByTagNameNS("*", "t")[0]?.textContent ?? "";
    expect(text.startsWith(PPTX_TEXT_WARP_MARKERS.archDown)).toBe(true);
    const decoded = takePptxTextWarpAdj(
      text.slice(PPTX_TEXT_WARP_MARKERS.archDown.length),
    );
    expect(decoded).toEqual({ adj: 941061, rest: "个人操作视图" });
    const pPr = doc.getElementsByTagNameNS("*", "pPr")[0];
    expect(pPr?.getAttribute("marL")).toBe("1");
  });

  it("竖排文本（bodyPr vert）逐字换行以保留竖排方向", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
      "<p:cSld><p:spTree><p:sp><p:txBody>" +
      '<a:bodyPr vert="eaVert"/>' +
      "<a:p><a:r><a:t>竖排</a:t></a:r><a:r><a:t>文字</a:t></a:r></a:p>" +
      "</p:txBody></p:sp></p:spTree></p:cSld></p:sld>";
    const output = normalizePptxForPreview(
      buildPptx({ "ppt/slides/slide1.xml": slideXml }),
    );
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const contents = Array.from(doc.getElementsByTagNameNS("*", "t")).map(
      (node) => node.textContent,
    );
    expect(contents).toEqual(["竖\n排", "\n文\n字"]);
  });

  it("normAutofit lnSpcReduction 为缺少行距的段落补 100% 行距占位", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
      "<p:cSld><p:spTree><p:sp><p:txBody>" +
      '<a:bodyPr><a:normAutofit fontScale="80000" lnSpcReduction="10000"/></a:bodyPr>' +
      "<a:p><a:r><a:t>自动缩放文本</a:t></a:r></a:p>" +
      "</p:txBody></p:sp></p:spTree></p:cSld></p:sld>";
    const output = normalizePptxForPreview(
      buildPptx({ "ppt/slides/slide1.xml": slideXml }),
    );
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const lnSpc = doc.getElementsByTagNameNS("*", "lnSpc")[0];
    expect(lnSpc).toBeDefined();
    const spcPct = lnSpc?.getElementsByTagNameNS("*", "spcPct")[0];
    // 100% 单倍行距按 PowerPoint 基准 1.2em 预编码为等效 CSS 倍数
    expect(spcPct?.getAttribute("val")).toBe("120000");
  });

  it("不支持的图表与 SmartArt 图示降级为带文本的可见占位框，表格保持原样", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
      'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" ' +
      'xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram">' +
      "<p:cSld><p:spTree>" +
      '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="10" name="Radar Chart"/></p:nvGraphicFramePr>' +
      '<p:xfrm><a:off x="100" y="200"/><a:ext cx="500" cy="300"/></p:xfrm>' +
      '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">' +
      '<c:chart r:id="rIdChart"/></a:graphicData></a:graphic></p:graphicFrame>' +
      '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="11" name="Diagram"/></p:nvGraphicFramePr>' +
      '<p:xfrm><a:off x="700" y="200"/><a:ext cx="400" cy="200"/></p:xfrm>' +
      '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/diagram">' +
      '<dgm:relIds r:dm="rIdDiagram"/></a:graphicData></a:graphic></p:graphicFrame>' +
      '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="12" name="Table"/></p:nvGraphicFramePr>' +
      '<p:xfrm><a:off x="100" y="600"/><a:ext cx="400" cy="120"/></p:xfrm>' +
      '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">' +
      '<a:tbl><a:tblGrid><a:gridCol w="400"/></a:tblGrid>' +
      '<a:tr h="60000"><a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>表格单元格</a:t></a:r></a:p></a:txBody></a:tc></a:tr>' +
      "</a:tbl></a:graphicData></a:graphic></p:graphicFrame>" +
      '<p:pic><p:nvPicPr><p:cNvPr id="13" name="Video" descr="演示视频"/><p:cNvPicPr/>' +
      '<p:nvPr><a:videoFile r:link="rIdVideo"/></p:nvPr></p:nvPicPr>' +
      '<p:spPr><a:xfrm><a:off x="700" y="600"/><a:ext cx="320" cy="180"/></a:xfrm></p:spPr>' +
      "</p:pic>" +
      "</p:spTree></p:cSld></p:sld>";
    const chartXml =
      "<c:chartSpace><c:chart>" +
      "<c:title><c:tx><c:rich><a:p><a:r><a:t>渠道占比</a:t></a:r></a:p></c:rich></c:tx></c:title>" +
      "<c:plotArea><c:radarChart><c:ser>" +
      "<c:tx><c:strRef><c:strCache><c:pt idx=\"0\"><c:v>销售额</c:v></c:pt></c:strCache></c:strRef></c:tx>" +
      "<c:val><c:numRef><c:numCache>" +
      '<c:pt idx="0"><c:v>10</c:v></c:pt><c:pt idx="1"><c:v>20</c:v></c:pt><c:pt idx="2"><c:v>30</c:v></c:pt>' +
      "</c:numCache></c:numRef></c:val></c:ser></c:radarChart></c:plotArea></c:chart></c:chartSpace>";
    const diagramXml =
      '<dgm:dataModel><dgm:ptLst><dgm:pt><dgm:t><a:p><a:r><a:t>步骤一</a:t></a:r></a:p></dgm:t></dgm:pt>' +
      "<dgm:pt><dgm:t><a:p><a:r><a:t>步骤二</a:t></a:r></a:p></dgm:t></dgm:pt></dgm:ptLst></dgm:dataModel>";
    const input = buildPptx({
      "ppt/slides/slide1.xml": slideXml,
      "ppt/slides/_rels/slide1.xml.rels":
        '<Relationships>' +
        '<Relationship Id="rIdChart" Type="http://x/chart" Target="../charts/chart1.xml"/>' +
        '<Relationship Id="rIdDiagram" Type="http://x/diagramData" Target="../diagrams/data1.xml"/>' +
        "</Relationships>",
      "ppt/charts/chart1.xml": chartXml,
      "ppt/diagrams/data1.xml": diagramXml,
    });
    const output = normalizePptxForPreview(input);
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    // 不支持的图表与图示已替换为文本框占位，表格仍保留交给 viewer 渲染
    expect(doc.getElementsByTagNameNS("*", "graphicFrame")).toHaveLength(1);
    expect(doc.getElementsByTagNameNS("*", "tbl")).toHaveLength(1);
    const text = Array.from(doc.getElementsByTagNameNS("*", "t"))
      .map((node) => node.textContent)
      .join(" | ");
    expect(text).toContain("渠道占比");
    expect(text).toContain("销售额：10 / 20 / 30");
    expect(text).toContain("步骤一");
    expect(text).toContain("步骤二");
    expect(text).toContain("表格单元格");
    // 视频媒体无可用播放画面时显示占位框
    expect(doc.getElementsByTagNameNS("*", "pic")).toHaveLength(0);
    expect(text).toContain("视频：演示视频");
    expect(text).toContain("预览中暂不播放媒体文件");
  });

  it("受支持的图表类型保持原样交由 viewer 渲染", () => {
    const slideXml =
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
      'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart">' +
      "<p:cSld><p:spTree>" +
      '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="10" name="Bar Chart"/></p:nvGraphicFramePr>' +
      '<p:xfrm><a:off x="100" y="200"/><a:ext cx="500" cy="300"/></p:xfrm>' +
      '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">' +
      '<c:chart r:id="rIdChart"/></a:graphicData></a:graphic></p:graphicFrame>' +
      "</p:spTree></p:cSld></p:sld>";
    const input = buildPptx({
      "ppt/slides/slide1.xml": slideXml,
      "ppt/slides/_rels/slide1.xml.rels":
        '<Relationships><Relationship Id="rIdChart" Type="http://x/chart" Target="../charts/chart1.xml"/></Relationships>',
      "ppt/charts/chart1.xml":
        "<c:chartSpace><c:chart><c:plotArea><c:barChart><c:barDir val=\"col\"/></c:barChart></c:plotArea></c:chart></c:chartSpace>",
    });
    const output = normalizePptxForPreview(input);
    const xml = strFromU8(
      unzipSync(new Uint8Array(output))["ppt/slides/slide1.xml"]!,
    );
    expect(xml).toContain("graphicFrame");
    expect(xml).not.toContain("暂不支持预览此图表类型");
  });

  it("内部幻灯片超链接改写为 #pptx-slide-N 标记，展示关系保持不变", () => {
    const input = buildPptx({
      "ppt/presentation.xml":
        '<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst>' +
        '<p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/>' +
        "</p:sldIdLst></p:presentation>",
      "ppt/_rels/presentation.xml.rels":
        "<Relationships>" +
        '<Relationship Id="rId1" Type="http://x/slide" Target="slides/slide1.xml"/>' +
        '<Relationship Id="rId2" Type="http://x/slide" Target="slides/slide2.xml"/>' +
        "</Relationships>",
      "ppt/slides/slide1.xml": "<p:sld/>",
      "ppt/slides/slide2.xml": "<p:sld/>",
      "ppt/slides/_rels/slide1.xml.rels":
        '<Relationships><Relationship Id="rIdJump" Type="http://x/slide" Target="slide2.xml"/></Relationships>',
    });
    const output = normalizePptxForPreview(input);
    const files = unzipSync(new Uint8Array(output));
    expect(
      strFromU8(files["ppt/slides/_rels/slide1.xml.rels"]!),
    ).toContain('Target="#pptx-slide-1"');
    expect(
      strFromU8(files["ppt/_rels/presentation.xml.rels"]!),
    ).toContain('Target="slides/slide2.xml"');
  });

  it("非 zip 输入原样返回", () => {
    const buf = new Uint8Array([1, 2, 3]).buffer;
    expect(normalizePptxForPreview(buf)).toBe(buf);
  });
});

describe("inlinePptxBlobImages", () => {
  it("内联 0 字节 blob 图片时移除 image 元素，避免空 data URI 破图", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(
      async () =>
        new Response(new Uint8Array(0), {
          headers: { "content-type": "image/jpeg" },
        }),
    ) as unknown as typeof fetch;
    try {
      const svg =
        '<svg><g><image href="blob:http://localhost/empty" width="10" height="10"><title>broken</title></image></g>' +
        '<image href="data:image/png;base64,AAAA" width="5" height="5"/></svg>';
      const out = await inlinePptxBlobImages(svg);
      expect(out).not.toContain("blob:http://localhost/empty");
      expect(out).not.toMatch(/<image[^>]*href="data:[^",]*,\s*"/);
      expect(out).toContain('href="data:image/png;base64,AAAA"');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("将 SVG 中的 blob: 图片内联为 data URI", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(
      async () =>
        new Response(new Uint8Array([120]), {
          headers: { "content-type": "image/png" },
        }),
    ) as unknown as typeof fetch;
    try {
      const svg =
        '<svg><image href="blob:http://localhost/a" width="10" height="10"/></svg>';
      const out = await inlinePptxBlobImages(svg);
      expect(out).toContain("data:image/png;base64,");
      expect(out).not.toContain("blob:http://localhost/a");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
