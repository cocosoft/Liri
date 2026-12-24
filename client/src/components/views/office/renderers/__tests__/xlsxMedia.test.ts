// MIT License
// Copyright (c) 2026 190615273@qq.com

import { describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import {
  buildXlsxChartSvg,
  extractXlsxSheetMedia,
  type XlsxSheetChart,
} from "../xlsxMedia";

const REL_NS =
  'xmlns="http://schemas.openxmlformats.org/package/2006/relationships"';

const DRAWING_NS =
  'xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" ' +
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
  'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"';

function buildMediaZip(options: {
  drawing?: string;
  drawingRels?: string;
  extras?: Record<string, Uint8Array | string>;
}): Uint8Array {
  const files: Record<string, Uint8Array> = {
    "xl/workbook.xml": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<sheets><sheet name="数据" sheetId="1" r:id="rId1"/></sheets></workbook>',
    ),
    "xl/_rels/workbook.xml.rels": strToU8(
      `<Relationships ${REL_NS}>` +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
        "</Relationships>",
    ),
    "xl/worksheets/sheet1.xml": strToU8("<worksheet><sheetData/></worksheet>"),
  };
  if (options.drawing !== undefined) {
    files["xl/worksheets/_rels/sheet1.xml.rels"] = strToU8(
      `<Relationships ${REL_NS}>` +
        '<Relationship Id="rIdDraw" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/>' +
        "</Relationships>",
    );
    files["xl/drawings/drawing1.xml"] = strToU8(options.drawing);
  }
  if (options.drawingRels !== undefined) {
    files["xl/drawings/_rels/drawing1.xml.rels"] = strToU8(
      options.drawingRels,
    );
  }
  for (const [path, content] of Object.entries(options.extras ?? {})) {
    files[path] = typeof content === "string" ? strToU8(content) : content;
  }
  return zipSync(files);
}

const COLUMN_CHART_XML =
  '<?xml version="1.0" encoding="UTF-8"?>' +
  '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" ' +
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
  "<c:chart>" +
  "<c:title><c:tx><c:rich><a:p><a:r><a:t>销售趋势</a:t></a:r></a:p></c:rich></c:tx></c:title>" +
  "<c:plotArea><c:barChart><c:barDir val=\"col\"/>" +
  "<c:ser><c:idx val=\"0\"/><c:order val=\"0\"/>" +
  "<c:tx><c:strRef><c:strCache><c:pt idx=\"0\"><c:v>销售额</c:v></c:pt></c:strCache></c:strRef></c:tx>" +
  '<c:spPr><a:solidFill><a:srgbClr val="ED7D31"/></a:solidFill></c:spPr>' +
  "<c:cat><c:strRef><c:strCache><c:ptCount val=\"3\"/>" +
  '<c:pt idx="0"><c:v>一月</c:v></c:pt><c:pt idx="1"><c:v>二月</c:v></c:pt><c:pt idx="2"><c:v>三月</c:v></c:pt>' +
  "</c:strCache></c:strRef></c:cat>" +
  "<c:val><c:numRef><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val=\"3\"/>" +
  '<c:pt idx="0"><c:v>10</c:v></c:pt><c:pt idx="1"><c:v>20</c:v></c:pt><c:pt idx="2"><c:v>30</c:v></c:pt>' +
  "</c:numCache></c:numRef></c:val>" +
  "</c:ser></c:barChart><c:catAx/><c:valAx/></c:plotArea>" +
  '<c:legend><c:legendPos val="b"/></c:legend>' +
  "</c:chart></c:chartSpace>";

describe("xlsxMedia 内嵌图片与图表", () => {
  it("解析图片锚点/尺寸与柱状图数据，并生成含标题/分类/图例的 SVG", () => {
    const drawing =
      `<xdr:wsDr ${DRAWING_NS}>` +
      "<xdr:twoCellAnchor>" +
      "<xdr:from><xdr:col>1</xdr:col><xdr:colOff>95250</xdr:colOff><xdr:row>2</xdr:row><xdr:rowOff>47625</xdr:rowOff></xdr:from>" +
      "<xdr:to><xdr:col>3</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>5</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>" +
      '<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="2" name="Picture 1" descr="公司 Logo"/></xdr:nvPicPr>' +
      '<xdr:blipFill><a:blip r:embed="rIdImg1"/></xdr:blipFill>' +
      '<xdr:spPr><a:xfrm rot="5400000"/></xdr:spPr></xdr:pic>' +
      "<xdr:clientData/></xdr:twoCellAnchor>" +
      "<xdr:oneCellAnchor>" +
      "<xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>" +
      '<xdr:ext cx="952500" cy="476250"/>' +
      "<xdr:pic><xdr:nvPicPr><xdr:cNvPr id=\"3\" name=\"Legacy\"/></xdr:nvPicPr>" +
      '<xdr:blipFill><a:blip r:embed="rIdImg2"/></xdr:blipFill></xdr:pic>' +
      "</xdr:oneCellAnchor>" +
      "<xdr:twoCellAnchor>" +
      "<xdr:from><xdr:col>4</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>" +
      "<xdr:to><xdr:col>10</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>12</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>" +
      '<xdr:graphicFrame><xdr:nvGraphicFramePr><xdr:cNvPr id="4" name="Chart 1"/></xdr:nvGraphicFramePr>' +
      '<xdr:xfrm rot="2700000"/>' +
      "<a:graphic><a:graphicData uri=\"http://schemas.openxmlformats.org/drawingml/2006/chart\">" +
      '<c:chart r:id="rIdChart1"/></a:graphicData></a:graphic></xdr:graphicFrame>' +
      "</xdr:twoCellAnchor></xdr:wsDr>";
    const drawingRels =
      `<Relationships ${REL_NS}>` +
      '<Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>' +
      '<Relationship Id="rIdImg2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/legacy.emf"/>' +
      '<Relationship Id="rIdChart1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/>' +
      "</Relationships>";
    const zip = buildMediaZip({
      drawing,
      drawingRels,
      extras: {
        "xl/media/image1.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
        "xl/media/legacy.emf": new Uint8Array([1, 2, 3]),
        "xl/charts/chart1.xml": COLUMN_CHART_XML,
      },
    });

    const media = extractXlsxSheetMedia(zip).get("数据");
    expect(media).toBeDefined();
    expect(media?.images).toHaveLength(2);

    const png = media!.images[0]!;
    expect(png.src).toBe("data:image/png;base64,iVBORw==");
    expect(png.title).toBe("公司 Logo");
    expect(png.fromCol).toBe(1);
    expect(png.fromRow).toBe(2);
    expect(png.fromColOffsetPx).toBe(10);
    expect(png.fromRowOffsetPx).toBe(5);
    expect(png.toCol).toBe(3);
    expect(png.toRow).toBe(5);
    expect(png.unsupportedFormat).toBeUndefined();
    expect(png.rotation).toBe(90);

    const emf = media!.images[1]!;
    expect(emf.src).toBeUndefined();
    expect(emf.unsupportedFormat).toBe("emf");
    expect(emf.width).toBe(100);
    expect(emf.height).toBe(50);

    expect(media?.charts).toHaveLength(1);
    const chart = media!.charts[0]!;
    expect(chart.kind).toBe("column");
    expect(chart.title).toBe("销售趋势");
    expect(chart.showLegend).toBe(true);
    expect(chart.fromCol).toBe(4);
    expect(chart.toRow).toBe(12);
    expect(chart.rotation).toBe(45);
    expect(chart.series[0]).toMatchObject({
      name: "销售额",
      categories: ["一月", "二月", "三月"],
      values: [10, 20, 30],
      color: "#ED7D31",
    });

    const svg = buildXlsxChartSvg(chart, 360, 220);
    expect(svg).toContain("<svg");
    expect(svg).toContain("销售趋势");
    expect(svg).toContain("一月");
    expect(svg).toContain("销售额");
    expect(svg).toContain('fill="#ED7D31"');
    expect(svg).toContain("data-chart-legend");
    expect(svg).toContain("<rect");
  });

  it("识别横向条形图与折线/饼/散点类型，复杂图表标记降级", () => {
    const drawing = (chartRid: string) =>
      `<xdr:wsDr ${DRAWING_NS}><xdr:twoCellAnchor>` +
      "<xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>" +
      "<xdr:to><xdr:col>8</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>15</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>" +
      `<xdr:graphicFrame><a:graphic><a:graphicData><c:chart r:id="${chartRid}"/></a:graphicData></a:graphic></xdr:graphicFrame>` +
      "</xdr:twoCellAnchor></xdr:wsDr>";
    const rels =
      `<Relationships ${REL_NS}>` +
      '<Relationship Id="rIdChart" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/>' +
      "</Relationships>";

    const parseChart = (chartXml: string): XlsxSheetChart =>
      extractXlsxSheetMedia(
        buildMediaZip({
          drawing: drawing("rIdChart"),
          drawingRels: rels,
          extras: { "xl/charts/chart1.xml": chartXml },
        }),
      ).get("数据")!.charts[0]!;

    const bar = parseChart(
      "<chartSpace><chart><plotArea><barChart><barDir val=\"bar\"/><ser><tx><v>数量</v></tx>" +
        "<cat><strRef><strCache><pt idx=\"0\"><v>A</v></pt></strCache></strRef></cat>" +
        "<val><numRef><numCache><pt idx=\"0\"><v>5</v></pt></numCache></numRef></val></ser></barChart></plotArea></chart></chartSpace>",
    );
    expect(bar.kind).toBe("bar");
    expect(bar.series[0]?.values).toEqual([5]);

    const line = parseChart(
      "<chartSpace><chart><plotArea><lineChart><ser><tx><v>趋势</v></tx>" +
        "<cat><strRef><strCache><pt idx=\"0\"><v>Q1</v></pt><pt idx=\"1\"><v>Q2</v></pt></strCache></strRef></cat>" +
        "<val><numRef><numCache><pt idx=\"0\"><v>1</v></pt><pt idx=\"1\"><v>3</v></pt></numCache></numRef></val></ser></lineChart></plotArea></chart></chartSpace>",
    );
    expect(line.kind).toBe("line");
    expect(line.series[0]?.values).toEqual([1, 3]);
    const lineSvg = buildXlsxChartSvg(line, 320, 200);
    expect(lineSvg).toContain("<polyline");
    expect(lineSvg).toContain("Q1");

    const pie = parseChart(
      "<chartSpace><chart><plotArea><pieChart><ser><tx><v>占比</v></tx>" +
        "<cat><strRef><strCache><pt idx=\"0\"><v>甲</v></pt><pt idx=\"1\"><v>乙</v></pt></strCache></strRef></cat>" +
        "<val><numRef><numCache><pt idx=\"0\"><v>60</v></pt><pt idx=\"1\"><v>40</v></pt></numCache></numRef></val></ser></pieChart></plotArea><c:legend/></chart></chartSpace>",
    );
    expect(pie.kind).toBe("pie");
    const pieSvg = buildXlsxChartSvg(pie, 320, 220);
    expect(pieSvg).toContain("<path");
    expect(pieSvg).toContain("甲");

    const scatter = parseChart(
      "<chartSpace><chart><plotArea><scatterChart><ser><tx><v>分布</v></tx>" +
        "<xVal><numRef><numCache><pt idx=\"0\"><v>1</v></pt><pt idx=\"1\"><v>2</v></pt></numCache></numRef></xVal>" +
        "<yVal><numRef><numCache><pt idx=\"0\"><v>4</v></pt><pt idx=\"1\"><v>9</v></pt></numCache></numRef></yVal></ser></scatterChart></plotArea></chart></chartSpace>",
    );
    expect(scatter.kind).toBe("scatter");
    expect(scatter.series[0]?.xs).toEqual([1, 2]);
    expect(scatter.series[0]?.values).toEqual([4, 9]);
    const scatterSvg = buildXlsxChartSvg(scatter, 320, 200);
    expect(scatterSvg).toContain("<circle");

    const radar = parseChart(
      "<chartSpace><chart><title><tx><rich><a:p><a:r><a:t>雷达图</a:t></a:r></a:p></rich></tx></title>" +
        "<plotArea><radarChart/></plotArea></chart></chartSpace>",
    );
    expect(radar.kind).toBeUndefined();
    expect(radar.unsupportedKind).toBe("radarChart");
    expect(radar.title).toBe("雷达图");

    const combo = parseChart(
      "<chartSpace><chart><plotArea><barChart/><lineChart/></plotArea></chart></chartSpace>",
    );
    expect(combo.kind).toBeUndefined();
    expect(combo.unsupportedKind).toBe("combo");
  });

  it("解析预设形状锚点/填充/线条/文本/旋转，自定义几何标记不支持", () => {
    const shape = (prst: string) =>
      "<xdr:sp macro=\"\" textlink=\"\">" +
      "<xdr:nvSpPr><xdr:cNvPr id=\"2\" name=\"Shape 1\"/><xdr:cNvSpPr/></xdr:nvSpPr>" +
      "<xdr:spPr>" +
      '<a:xfrm rot="5400000"><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/></a:xfrm>' +
      `<a:prstGeom prst="${prst}"><a:avLst/></a:prstGeom>` +
      '<a:solidFill><a:srgbClr val="4472C4"/></a:solidFill>' +
      '<a:ln w="19050"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:ln>' +
      "</xdr:spPr>" +
      '<xdr:txBody><a:bodyPr anchor="ctr"/><a:lstStyle/>' +
      '<a:p><a:pPr algn="ctr"/><a:r><a:rPr sz="1600" b="1" i="1">' +
      '<a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr><a:t>标题</a:t></a:r></a:p>' +
      "</xdr:txBody></xdr:sp>";
    const drawing =
      `<xdr:wsDr ${DRAWING_NS}><xdr:twoCellAnchor>` +
      "<xdr:from><xdr:col>1</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>2</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>" +
      "<xdr:to><xdr:col>3</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>5</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>" +
      shape("roundRect") +
      "</xdr:twoCellAnchor>" +
      "<xdr:oneCellAnchor>" +
      "<xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>" +
      '<xdr:ext cx="952500" cy="476250"/>' +
      shape("customGeometryPlaceholder").replace(
        '<a:prstGeom prst="customGeometryPlaceholder"><a:avLst/></a:prstGeom>',
        "<a:custGeom/>",
      ) +
      "</xdr:oneCellAnchor>" +
      "<xdr:oneCellAnchor>" +
      "<xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>" +
      '<xdr:ext cx="952500" cy="476250"/>' +
      shape("rect").replace(
        '<a:solidFill><a:srgbClr val="4472C4"/></a:solidFill>',
        '<a:gradFill><a:gsLst>' +
          '<a:gs pos="0"><a:srgbClr val="FF0000"/></a:gs>' +
          '<a:gs pos="100000"><a:srgbClr val="0000FF"/></a:gs>' +
          '</a:gsLst><a:lin ang="5400000" scaled="1"/></a:gradFill>',
      ) +
      "</xdr:oneCellAnchor></xdr:wsDr>";
    const media = extractXlsxSheetMedia(buildMediaZip({ drawing })).get("数据");
    expect(media?.shapes).toHaveLength(3);
    const roundRect = media!.shapes[0]!;
    expect(roundRect).toMatchObject({
      geometry: "roundRect",
      fromCol: 1,
      fromRow: 2,
      toCol: 3,
      toRow: 5,
      fill: "#4472C4",
      line: "#FF0000",
      lineWidth: 2,
      text: "标题",
      textColor: "#FFFFFF",
      fontSize: 21.33,
      bold: true,
      italic: true,
      align: "center",
      verticalAlign: "middle",
      rotation: 90,
    });
    expect(roundRect.unsupported).toBeUndefined();
    const custom = media!.shapes[1]!;
    expect(custom.geometry).toBe("custom");
    expect(custom.unsupported).toBe(true);
    expect(custom.width).toBe(100);
    expect(custom.height).toBe(50);
    const gradient = media!.shapes[2]!;
    expect(gradient.fill).toBeUndefined();
    expect(gradient.fillGradient).toContain("linear-gradient");
    expect(gradient.fillGradient).toContain("#FF0000");
    expect(gradient.fillGradient).toContain("#0000FF");
  });

  it("解析连接线颜色/线宽/翻转/箭头，非直线连接器标记不支持", () => {
    const connector = (prst: string) =>
      '<xdr:cxnSp macro=""><xdr:nvCxnSpPr><xdr:cNvPr id="5" name="Connector"/></xdr:nvCxnSpPr>' +
      '<xdr:spPr><a:xfrm flipH="1" rot="5400000"><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/></a:xfrm>' +
      `<a:prstGeom prst="${prst}"><a:avLst/></a:prstGeom>` +
      '<a:ln w="19050"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>' +
      '<a:headEnd type="none"/><a:tailEnd type="triangle"/></a:ln>' +
      "</xdr:spPr></xdr:cxnSp>";
    const anchor = (xdr: string) =>
      "<xdr:twoCellAnchor>" +
      "<xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>" +
      "<xdr:to><xdr:col>2</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>2</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>" +
      xdr +
      "</xdr:twoCellAnchor>";
    const drawing =
      `<xdr:wsDr ${DRAWING_NS}>` +
      anchor(connector("line")) +
      anchor(connector("bentConnector3")) +
      "</xdr:wsDr>";
    const media = extractXlsxSheetMedia(buildMediaZip({ drawing })).get("数据");
    expect(media?.shapes).toHaveLength(2);
    const line = media!.shapes[0]!;
    expect(line).toMatchObject({
      geometry: "line",
      line: "#FF0000",
      lineWidth: 2,
      flipH: true,
      endArrow: true,
      rotation: 90,
    });
    expect(line.startArrow).toBeUndefined();
    expect(line.unsupported).toBeUndefined();
    expect(media!.shapes[1]!.unsupported).toBe(true);
  });

  it("解析并渲染堆积柱形图 / 百分比堆积图（stacking）", () => {
    const chartXml = (grouping: string) =>
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea>' +
      `<c:barChart><c:barDir val="col"/><c:grouping val="${grouping}"/>` +
      "<c:ser><c:tx><c:v>系列A</c:v></c:tx>" +
      '<c:cat><c:strRef><c:strCache><c:ptCount val="2"/><c:pt idx="0"><c:v>一</c:v></c:pt><c:pt idx="1"><c:v>二</c:v></c:pt></c:strCache></c:strRef></c:cat>' +
      '<c:val><c:numRef><c:numCache><c:ptCount val="2"/><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>2</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser>' +
      "<c:ser><c:tx><c:v>系列B</c:v></c:tx>" +
      '<c:cat><c:strRef><c:strCache><c:ptCount val="2"/><c:pt idx="0"><c:v>一</c:v></c:pt><c:pt idx="1"><c:v>二</c:v></c:pt></c:strCache></c:strRef></c:cat>' +
      '<c:val><c:numRef><c:numCache><c:ptCount val="2"/><c:pt idx="0"><c:v>3</c:v></c:pt><c:pt idx="1"><c:v>2</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser>' +
      "</c:barChart></c:plotArea></c:chart></c:chartSpace>";
    const drawing =
      `<xdr:wsDr ${DRAWING_NS}>` +
      "<xdr:twoCellAnchor>" +
      "<xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>" +
      "<xdr:to><xdr:col>6</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>8</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>" +
      '<xdr:graphicFrame><xdr:nvGraphicFramePr><xdr:cNvPr id="4" name="Chart 1"/></xdr:nvGraphicFramePr>' +
      '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">' +
      '<c:chart r:id="rIdChart1"/></a:graphicData></a:graphic></xdr:graphicFrame>' +
      "</xdr:twoCellAnchor></xdr:wsDr>";
    const drawingRels =
      `<Relationships ${REL_NS}>` +
      '<Relationship Id="rIdChart1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/>' +
      "</Relationships>";
    const parse = (grouping: string) =>
      extractXlsxSheetMedia(
        buildMediaZip({
          drawing,
          drawingRels,
          extras: { "xl/charts/chart1.xml": chartXml(grouping) },
        }),
      ).get("数据")!.charts[0]!;
    const stacked = parse("stacked");
    expect(stacked.stacking).toBe("stacked");
    const stackedSvg = buildXlsxChartSvg(stacked, 360, 220);
    expect((stackedSvg.match(/<rect /g) ?? []).length).toBeGreaterThanOrEqual(4);

    const percent = parse("percentStacked");
    expect(percent.stacking).toBe("percentStacked");
    const percentSvg = buildXlsxChartSvg(percent, 360, 220);
    expect(percentSvg).toContain("100%");
  });

  it("折线图支持堆积与百分比堆积（百分比刻度与累计折线）", () => {
    const chart: XlsxSheetChart = {
      fromRow: 0,
      fromCol: 0,
      fromRowOffsetPx: 0,
      fromColOffsetPx: 0,
      width: 300,
      height: 200,
      kind: "line",
      stacking: "percentStacked",
      showLegend: true,
      series: [
        { name: "A", categories: ["一", "二"], values: [1, 2] },
        { name: "B", categories: ["一", "二"], values: [3, 2] },
      ],
    };
    const svg = buildXlsxChartSvg(chart, 360, 220);
    expect(svg).toContain("100%");
    expect((svg.match(/<polyline/g) ?? []).length).toBe(2);
  });

  it("环形图渲染中心白色圆孔并保留占比标签与分类图例", () => {
    const chart: XlsxSheetChart = {
      fromRow: 0,
      fromCol: 0,
      fromRowOffsetPx: 0,
      fromColOffsetPx: 0,
      width: 300,
      height: 200,
      kind: "doughnut",
      showLegend: true,
      series: [
        { name: "占比", categories: ["甲", "乙"], values: [40, 60] },
      ],
    };
    const svg = buildXlsxChartSvg(chart, 360, 220);
    expect(svg).toContain("40%");
    expect(svg).toContain("60%");
    expect(svg).toMatch(/<circle[^>]*fill="#ffffff"\/>/);
    expect(svg).toContain("甲");
    expect(svg).toContain("乙");
  });

  it("饼图/环形图含 0 或负值时图例与有效扇区颜色顺序一致", () => {
    const chart: XlsxSheetChart = {
      fromRow: 0,
      fromCol: 0,
      fromRowOffsetPx: 0,
      fromColOffsetPx: 0,
      width: 300,
      height: 200,
      kind: "pie",
      showLegend: true,
      series: [
        {
          name: "占比",
          categories: ["甲", "乙(零值)", "丙(负值)", "丁"],
          values: [10, 0, -5, 30],
        },
      ],
    };
    const svg = buildXlsxChartSvg(chart, 360, 220);
    const legend = /<g data-chart-legend="true">([\s\S]*?)<\/g>/.exec(svg)?.[1] ?? "";
    expect(legend).toContain(">甲<");
    expect(legend).not.toContain("乙(零值)");
    expect(legend).not.toContain("丙(负值)");
    expect(legend).toContain(">丁<");
    // 有效扇区为「甲」「丁」，颜色依次为调色板第 1/2 色
    expect(legend).toContain('fill="#4472C4"');
    expect(legend).toContain('fill="#ED7D31"');
  });
});
