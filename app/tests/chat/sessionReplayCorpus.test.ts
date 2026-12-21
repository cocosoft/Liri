// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 会话回放语料回归（P0-2，2026-12-21）
 *
 * 将历史问题模式固化为脱敏事件 fixture，断言 session-doctor 能稳定、可重复地
 * 给出预期诊断码；fixture 覆盖范围必须与目录中的 jsonl 一一对应。
 */

import { describe, expect, test } from 'bun:test';
import { readdirSync } from 'fs';
import { join } from 'path';
import {
  inspectSessionEvents,
  readSessionEventFile,
} from '../../scripts/session-doctor';

const FIXTURE_DIR = join(
  import.meta.dir,
  '..',
  'fixtures',
  'session-replay'
);

interface FixtureExpectation {
  file: string;
  violations: string[];
}

const FIXTURE_EXPECTATIONS: FixtureExpectation[] = [
  { file: 'approval-resume.jsonl', violations: [] },
  { file: 'approval-expiry.jsonl', violations: [] },
  { file: 'disconnect-resume.jsonl', violations: [] },
  {
    file: 'switch-session-async-return.jsonl',
    violations: ['TURN_OVERLAP'],
  },
  {
    file: 'compaction-non-monotonic.jsonl',
    violations: ['COMPACTION_NON_MONOTONIC'],
  },
  { file: 'crash-recovery.jsonl', violations: ['TURN_UNCLOSED'] },
];

describe('session replay corpus', () => {
  for (const fixture of FIXTURE_EXPECTATIONS) {
    test(`${fixture.file} → ${fixture.violations.join(', ') || '无违规'}`, () => {
      const { events, invalidLines } = readSessionEventFile(
        join(FIXTURE_DIR, fixture.file)
      );
      expect(invalidLines).toBe(0);
      expect(events.length).toBeGreaterThan(0);
      const diagnostic = inspectSessionEvents(events);
      expect(diagnostic.violations.map((v) => v.code)).toEqual(
        fixture.violations
      );
    });
  }

  test('fixture 目录中每个 jsonl 都有期望登记', () => {
    const actual = readdirSync(FIXTURE_DIR)
      .filter((name) => name.endsWith('.jsonl'))
      .sort();
    const expected = FIXTURE_EXPECTATIONS.map((f) => f.file).sort();
    expect(actual).toEqual(expected);
  });
});
