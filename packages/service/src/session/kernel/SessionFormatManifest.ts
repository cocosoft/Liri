/**
 * Task 19：format.json 可选 manifest 校验。
 *
 * 无 manifest 的旧 format.json 继续兼容；只要出现任一 manifest 字段，
 * 就要求与扫描得到的事件计数/lastSeq 及 checksum 完全一致。
 */
import { createHash } from "crypto";

export interface SessionFormatManifest {
  lastSeq: number;
  eventCount: number;
  checksum: string;
}

export function sessionFormatManifestChecksum(
  generation: number,
  eventCount: number,
  lastSeq: number,
): string {
  return createHash("sha256")
    .update(`${generation}:${eventCount}:${lastSeq}`)
    .digest("hex");
}

export type FormatManifestVerification =
  | { present: false; valid: true }
  | { present: true; valid: true }
  | { present: true; valid: false; reason: string };

export function verifyFormatManifest(params: {
  generation: number;
  eventCount: number;
  lastSeq: number;
  formatRaw: string;
}): FormatManifestVerification {
  let parsed: {
    lastSeq?: unknown;
    eventCount?: unknown;
    checksum?: unknown;
  };
  try {
    parsed = JSON.parse(params.formatRaw) as typeof parsed;
  } catch {
    // @ignore-catch — 纯校验函数以结果对象表达损坏，不抛解析异常
    return { present: true, valid: false, reason: "invalid format.json" };
  }
  const hasAny =
    parsed.lastSeq !== undefined ||
    parsed.eventCount !== undefined ||
    parsed.checksum !== undefined;
  if (!hasAny) return { present: false, valid: true };
  if (
    typeof parsed.lastSeq !== "number" ||
    typeof parsed.eventCount !== "number" ||
    typeof parsed.checksum !== "string"
  ) {
    return {
      present: true,
      valid: false,
      reason: "incomplete format manifest",
    };
  }
  if (parsed.lastSeq !== params.lastSeq) {
    return {
      present: true,
      valid: false,
      reason: `manifest lastSeq mismatch: ${parsed.lastSeq}`,
    };
  }
  if (parsed.eventCount !== params.eventCount) {
    return {
      present: true,
      valid: false,
      reason: `manifest eventCount mismatch: ${parsed.eventCount}`,
    };
  }
  const expected = sessionFormatManifestChecksum(
    params.generation,
    params.eventCount,
    params.lastSeq,
  );
  if (parsed.checksum !== expected) {
    return {
      present: true,
      valid: false,
      reason: "manifest checksum mismatch",
    };
  }
  return { present: true, valid: true };
}
