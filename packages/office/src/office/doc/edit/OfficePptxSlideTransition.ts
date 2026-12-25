/**
 * pptx 幻灯片切换（原生 OOXML，2026-12-25 二十一批）：
 * - op=slide_transition props { index: number, type: fade|push|wipe|none,
 *   speed?: slow|med|fast, direction?: left|right|up|down }
 * - 在目标幻灯片根节点维护 p:transition（位于 p:clrMapOvr 之后、p:timing/p:extLst 之前）；
 * - type=none 移除已有切换；direction 仅用于 push/wipe。
 */
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { resolvePptxSlidePath } from './NativeOfficeEdit';
import { rewriteZipEntry } from './ooxmlXml';

export type OfficePptxSlideTransitionOutcome =
  | { ok: true; buffer: Buffer; summary: string }
  | { ok: false; reason: string };

type TransitionType = 'fade' | 'push' | 'wipe';
type TransitionSpeed = 'slow' | 'med' | 'fast';
type TransitionDirection = 'left' | 'right' | 'up' | 'down';

const DIRECTION_CODES: Record<TransitionDirection, string> = {
  left: 'l',
  right: 'r',
  up: 'u',
  down: 'd',
};

const TRANSITION_PATTERN =
  /<p:transition\b[^>]*\/>|<p:transition\b[^>]*>[\s\S]*?<\/p:transition>/;
const AFTER_TRANSITION_PATTERN = /<p:(?:timing|extLst)\b/;

function parseTransitionType(
  raw: unknown
):
  | { ok: true; value: TransitionType | 'none' }
  | { ok: false; reason: string } {
  if (typeof raw !== 'string') {
    return {
      ok: false,
      reason: 'slide_transition 需要 props.type（fade/push/wipe/none）',
    };
  }
  const normalized = raw.trim();
  if (
    normalized === 'none' ||
    normalized === 'fade' ||
    normalized === 'push' ||
    normalized === 'wipe'
  ) {
    return { ok: true, value: normalized };
  }
  return {
    ok: false,
    reason: `type 非法：${raw}（支持 fade/push/wipe/none）`,
  };
}

function parseTransitionSpeed(
  raw: unknown
):
  | { ok: true; value: TransitionSpeed | undefined }
  | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== 'string') {
    return { ok: false, reason: 'speed 必须是 slow/med/fast 字符串' };
  }
  const normalized = raw.trim();
  if (normalized === 'slow' || normalized === 'med' || normalized === 'fast') {
    return { ok: true, value: normalized };
  }
  return {
    ok: false,
    reason: `speed 非法：${raw}（支持 slow/med/fast）`,
  };
}

function parseTransitionDirection(
  raw: unknown
):
  | { ok: true; value: TransitionDirection | undefined }
  | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== 'string') {
    return {
      ok: false,
      reason: 'direction 必须是 left/right/up/down 字符串',
    };
  }
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === 'left' ||
    normalized === 'right' ||
    normalized === 'up' ||
    normalized === 'down'
  ) {
    return { ok: true, value: normalized };
  }
  return {
    ok: false,
    reason: `direction 非法：${raw}（支持 left/right/up/down）`,
  };
}

function buildTransitionXml(
  type: TransitionType,
  speed: TransitionSpeed | undefined,
  direction: TransitionDirection | undefined
): string {
  const attrs = speed ? ` spd="${speed}"` : '';
  const dirAttr =
    direction && type !== 'fade' ? ` dir="${DIRECTION_CODES[direction]}"` : '';
  return `<p:transition${attrs}><p:${type}${dirAttr}/></p:transition>`;
}

export function setPptxSlideTransition(
  buffer: Buffer,
  props: Record<string, unknown>
): OfficePptxSlideTransitionOutcome {
  try {
    const indexRaw = props.index;
    const index =
      typeof indexRaw === 'number'
        ? indexRaw
        : typeof indexRaw === 'string' && indexRaw.trim() !== ''
          ? Number(indexRaw.trim())
          : NaN;
    if (!Number.isInteger(index) || index < 1) {
      return {
        ok: false,
        reason: 'slide_transition 需要 props.index（1-based 正整数）',
      };
    }
    const typeResult = parseTransitionType(props.type);
    if (!typeResult.ok) return typeResult;
    const speedResult = parseTransitionSpeed(props.speed);
    if (!speedResult.ok) return speedResult;
    const directionResult = parseTransitionDirection(props.direction);
    if (!directionResult.ok) return directionResult;
    const type = typeResult.value;
    if (type === 'none' && speedResult.value !== undefined) {
      return {
        ok: false,
        reason: 'slide_transition 清除切换（type=none）时不能同时提供 speed',
      };
    }
    if (type === 'none' && directionResult.value !== undefined) {
      return {
        ok: false,
        reason:
          'slide_transition 清除切换（type=none）时不能同时提供 direction',
      };
    }
    if (type === 'fade' && directionResult.value !== undefined) {
      return {
        ok: false,
        reason: 'slide_transition fade 不支持 direction（仅 push/wipe 支持）',
      };
    }

    const zip = ZipArchive.open(buffer);
    const slidePath = resolvePptxSlidePath(zip, index);
    if (!slidePath || !zip.names().includes(slidePath)) {
      return { ok: false, reason: `找不到第 ${index} 张幻灯片` };
    }
    const slideXml = zip.readText(slidePath);
    const openMatch = /<p:sld\b[^>]*>/.exec(slideXml);
    if (!openMatch || /\/\s*>$/.test(openMatch[0])) {
      return { ok: false, reason: `第 ${index} 张幻灯片缺少 p:sld 根节点` };
    }
    const innerStart = openMatch.index + openMatch[0].length;
    const closeIndex = slideXml.lastIndexOf('</p:sld>');
    if (closeIndex < innerStart) {
      return { ok: false, reason: `第 ${index} 张幻灯片 p:sld 缺少闭合标签` };
    }
    const inner = slideXml.slice(innerStart, closeIndex);
    const cleaned = inner.replace(
      new RegExp(TRANSITION_PATTERN.source, 'g'),
      ''
    );
    let newInner = cleaned;
    if (type !== 'none') {
      const transitionXml = buildTransitionXml(
        type,
        speedResult.value,
        directionResult.value
      );
      const following = AFTER_TRANSITION_PATTERN.exec(cleaned);
      newInner =
        following !== null
          ? cleaned.slice(0, following.index) +
            transitionXml +
            cleaned.slice(following.index)
          : cleaned + transitionXml;
    }
    const nextXml =
      slideXml.slice(0, innerStart) + newInner + slideXml.slice(closeIndex);
    const out = rewriteZipEntry(
      buffer,
      slidePath,
      Buffer.from(nextXml, 'utf8')
    );
    const speedLabel = speedResult.value ? `，速度 ${speedResult.value}` : '';
    const directionLabel = directionResult.value
      ? `，方向 ${directionResult.value}`
      : '';
    return {
      ok: true,
      buffer: out,
      summary:
        type === 'none'
          ? `第 ${index} 张幻灯片切换效果已清除（原生回退）`
          : `第 ${index} 张幻灯片切换效果已设为 ${type}${speedLabel}${directionLabel}（原生回退）`,
    };
  } catch (err) {
    // @ignore-catch — 解析/替换失败以结构化 reason 返回（调用方按 tool_error 上报）
    return {
      ok: false,
      reason: `设置幻灯片切换失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
