/** Node/DSH 版本解析与 engines 范围判定（支持 ^ / >= 与 || 并集）。 */

import { DSH_COMPAT_NODE_ENGINE_RANGE } from './constants';
import { DshCompatError } from './errors';

export type SemverTuple = [number, number, number];

export function parseNodeVersion(raw: string): SemverTuple {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/u.exec(String(raw).trim());
  if (!match) {
    throw new DshCompatError('INVALID_VERSION', `无法解析版本号：${raw}`);
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareSemver(a: SemverTuple, b: SemverTuple): number {
  for (let index = 0; index < 3; index += 1) {
    const diff = a[index]! - b[index]!;
    if (diff !== 0) return diff;
  }
  return 0;
}

interface RangeComparator {
  op: '^' | '>=';
  version: SemverTuple;
}

function parseComparator(token: string): RangeComparator | null {
  const match = /^(\^|>=)?\s*v?(\d+)\.(\d+)\.(\d+)$/u.exec(token.trim());
  if (!match) return null;
  return {
    op: match[1] === '^' ? '^' : '>=',
    version: [Number(match[2]), Number(match[3]), Number(match[4])],
  };
}

function matchesComparator(
  version: SemverTuple,
  comparator: RangeComparator
): boolean {
  if (compareSemver(version, comparator.version) < 0) return false;
  if (comparator.op === '>=') return true;
  // caret：同 major 且 >= 下限（基线 major > 0，无需 0.x 特殊规则）
  if (comparator.version[0] > 0) {
    return version[0] === comparator.version[0];
  }
  return true;
}

/** 判定 Node 版本是否满足 DSH engines（默认 `^24.22.3 || >=26.13.1`）。 */
export function satisfiesNodeEngine(
  version: string,
  range: string = DSH_COMPAT_NODE_ENGINE_RANGE
): boolean {
  const parsed = parseNodeVersion(version);
  const alternatives = range
    .split('||')
    .map((part) => part.trim())
    .filter(Boolean);
  if (alternatives.length === 0) return false;
  for (const alternative of alternatives) {
    const comparators = alternative
      .split(/\s+/u)
      .filter(Boolean)
      .map(parseComparator);
    if (
      comparators.length > 0 &&
      comparators.every(
        (comparator): comparator is RangeComparator => comparator !== null
      )
    ) {
      if (
        (comparators as RangeComparator[]).every((comparator) =>
          matchesComparator(parsed, comparator)
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

export function isSupportedNodeVersion(version: string): boolean {
  return satisfiesNodeEngine(version);
}
