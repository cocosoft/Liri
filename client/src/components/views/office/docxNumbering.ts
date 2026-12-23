/**
 * DOCX 编号/列表模型：解析 word/numbering.xml（abstractNum / num / lvlOverride /
 * numStyleLink），按段落 numPr 计算列表标记（有序/无序、起始值、编号格式）。
 */
import {
  attrOf,
  childElement,
  findProperty,
  type DocxStyleSheet,
} from "./docxStyleModel";

export interface DocxNumberingLevel {
  numFmt: string;
  start: number;
  lvlText: string;
}

export interface DocxNumberingModel {
  abstractLevels: Map<string, Map<number, DocxNumberingLevel>>;
  numAbstract: Map<string, string>;
  numStartOverrides: Map<string, Map<number, number>>;
  abstractStyleLink: Map<string, string>;
  styleNumId: Map<string, string>;
}

export interface DocxListMarker {
  ordered: boolean;
  ordinal?: number;
  listStyleType?: string;
}

const LIST_STYLE_TYPE_MAP: Record<string, string> = {
  decimal: "decimal",
  decimalZero: "decimal-leading-zero",
  lowerLetter: "lower-alpha",
  upperLetter: "upper-alpha",
  lowerRoman: "lower-roman",
  upperRoman: "upper-roman",
  chineseCounting: "simp-chinese-informal",
  chineseCountingThousand: "simp-chinese-informal",
  ideographDigital: "cjk-ideographic",
};

export function listStyleTypeForNumFmt(numFmt: string | undefined): string | undefined {
  if (!numFmt) return undefined;
  return LIST_STYLE_TYPE_MAP[numFmt];
}

function readLevel(levelEl: Element): { ilvl: number; level: DocxNumberingLevel } | null {
  const ilvlRaw = attrOf(levelEl, "ilvl");
  const ilvl = ilvlRaw !== undefined ? Number(ilvlRaw) : 0;
  if (!Number.isInteger(ilvl) || ilvl < 0) return null;
  const numFmtEl = childElement(levelEl, "numFmt");
  const numFmt = numFmtEl ? attrOf(numFmtEl, "val") ?? "decimal" : "decimal";
  const startEl = childElement(levelEl, "start");
  const startRaw = startEl ? Number(attrOf(startEl, "val")) : Number.NaN;
  const start = Number.isFinite(startRaw) ? Math.trunc(startRaw) : 1;
  const lvlTextEl = childElement(levelEl, "lvlText");
  const lvlText = lvlTextEl ? attrOf(lvlTextEl, "val") ?? "" : "";
  return { ilvl, level: { numFmt, start, lvlText } };
}

/** 解析 numbering.xml（损坏或缺失时返回 undefined） */
export function parseDocxNumbering(
  xml: string | undefined,
  styles?: DocxStyleSheet,
): DocxNumberingModel | undefined {
  if (!xml) return undefined;
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(xml, "application/xml");
    if (doc.getElementsByTagName("parsererror").length > 0) return undefined;
  } catch {
    // @ignore-catch — numbering.xml 损坏时退化为 mammoth 默认列表样式
    return undefined;
  }
  const model: DocxNumberingModel = {
    abstractLevels: new Map(),
    numAbstract: new Map(),
    numStartOverrides: new Map(),
    abstractStyleLink: new Map(),
    styleNumId: new Map(styles?.numberingStyles ?? []),
  };
  for (const abstractEl of Array.from(
    doc.getElementsByTagNameNS("*", "abstractNum"),
  )) {
    const id = attrOf(abstractEl, "abstractNumId");
    if (id === undefined) continue;
    const levels = new Map<number, DocxNumberingLevel>();
    for (const lvlEl of Array.from(abstractEl.children).filter(
      (child) => child.localName === "lvl",
    )) {
      const parsed = readLevel(lvlEl);
      if (parsed) levels.set(parsed.ilvl, parsed.level);
    }
    model.abstractLevels.set(id, levels);
    const linkEl = childElement(abstractEl, "numStyleLink");
    const link = linkEl ? attrOf(linkEl, "val") : undefined;
    if (link) model.abstractStyleLink.set(id, link);
  }
  for (const numEl of Array.from(doc.getElementsByTagNameNS("*", "num"))) {
    const numId = attrOf(numEl, "numId");
    if (numId === undefined) continue;
    const abstractIdEl = childElement(numEl, "abstractNumId");
    const abstractId = abstractIdEl ? attrOf(abstractIdEl, "val") : undefined;
    if (abstractId !== undefined) model.numAbstract.set(numId, abstractId);
    const overrides = new Map<number, number>();
    for (const ovEl of Array.from(numEl.children).filter(
      (child) => child.localName === "lvlOverride",
    )) {
      const ilvlRaw = attrOf(ovEl, "ilvl");
      const ilvl = ilvlRaw !== undefined ? Number(ilvlRaw) : Number.NaN;
      const startEl = childElement(ovEl, "startOverride");
      const startRaw = startEl ? Number(attrOf(startEl, "val")) : Number.NaN;
      if (Number.isInteger(ilvl) && ilvl >= 0 && Number.isFinite(startRaw)) {
        overrides.set(ilvl, Math.trunc(startRaw));
      }
    }
    if (overrides.size > 0) model.numStartOverrides.set(numId, overrides);
  }
  return model;
}

function resolveLevelDef(
  model: DocxNumberingModel,
  numId: string,
  ilvl: number,
  depth = 0,
): { level: DocxNumberingLevel; startOverride?: number } | undefined {
  if (depth > 4) return undefined;
  const abstractId = model.numAbstract.get(numId);
  if (!abstractId) return undefined;
  const linkStyleId = model.abstractStyleLink.get(abstractId);
  if (linkStyleId) {
    const linkedNumId = model.styleNumId.get(linkStyleId);
    if (linkedNumId) {
      return resolveLevelDef(model, linkedNumId, ilvl, depth + 1);
    }
  }
  const level = model.abstractLevels.get(abstractId)?.get(ilvl);
  if (!level) return undefined;
  const startOverride = model.numStartOverrides.get(numId)?.get(ilvl);
  return startOverride !== undefined
    ? { level, startOverride }
    : { level };
}

/** 段落编号状态（按 numId 累计各层级序号，高层级递增时重置更深层级） */
export type DocxNumberingState = Map<string, Array<number | undefined>>;

export function createDocxNumberingState(): DocxNumberingState {
  return new Map();
}

/** 计算段落列表标记（非编号段落返回 undefined） */
export function resolveDocxListMarker(
  pPrSources: Array<Element | null | undefined>,
  model: DocxNumberingModel | undefined,
  state: DocxNumberingState,
): DocxListMarker | undefined {
  if (!model) return undefined;
  const numPr = findProperty(pPrSources, "numPr");
  if (!numPr) return undefined;
  const numIdEl = childElement(numPr, "numId");
  const numId = numIdEl ? attrOf(numIdEl, "val") : undefined;
  if (!numId || numId === "0") return undefined;
  const ilvlEl = childElement(numPr, "ilvl");
  const ilvlRaw = ilvlEl ? Number(attrOf(ilvlEl, "val")) : 0;
  const ilvl = Number.isInteger(ilvlRaw) && ilvlRaw >= 0 ? ilvlRaw : 0;
  const resolved = resolveLevelDef(model, numId, ilvl);
  if (!resolved) return undefined;
  if (resolved.level.numFmt === "bullet") {
    return { ordered: false };
  }
  const start = resolved.startOverride ?? resolved.level.start;
  const existing = state.get(numId) ?? [];
  const ordinals = existing.slice();
  while (ordinals.length <= ilvl) ordinals.push(undefined);
  const previous = ordinals[ilvl];
  const ordinal = previous === undefined ? start : previous + 1;
  ordinals[ilvl] = ordinal;
  for (let deeper = ilvl + 1; deeper < ordinals.length; deeper += 1) {
    ordinals[deeper] = undefined;
  }
  state.set(numId, ordinals);
  return {
    ordered: true,
    ordinal,
    listStyleType: listStyleTypeForNumFmt(resolved.level.numFmt),
  };
}
