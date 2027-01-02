/**
 * #2960 ST-1：app.db 大表按时间 retention 的基础能力。
 * 覆盖 llm_call_records（LLMTracker.pruneBefore）与 skill_usage_records（SkillDB.pruneUsageBefore）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LLMTracker } from '@openliri/infra/monitoring/llm/LLMTracker';
import { SkillDB } from '@modules/skills/persistence/SkillDB.js';

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

describe('#2960 ST-1 大表按时间 retention', () => {
  it('llm_call_records：pruneBefore 仅删除 cutoff 之前记录', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'liri-llm-retention-'));
    temps.push(dir);
    const tracker = new LLMTracker();
    tracker.openScopedSync(join(dir, 'app.db'));
    const base = {
      sessionId: 'sess-retention',
      model: 'model',
      provider: 'provider',
      inputTokens: 1,
      outputTokens: 1,
      costUsd: 0,
      durationMs: 1,
    };
    tracker.recordLLMCall({ ...base, requestId: 'req-retention-1' });
    tracker.recordLLMCall({ ...base, requestId: 'req-retention-2' });
    expect(await tracker.pruneBefore('2999-01-01T00:00:00.000Z')).toBe(2);
    expect(await tracker.pruneBefore('2999-01-01T00:00:00.000Z')).toBe(0);
    tracker.close();
  });

  it('skill_usage_records：pruneUsageBefore 仅删除 cutoff 之前记录', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'liri-skill-retention-'));
    temps.push(dir);
    const db = new SkillDB(join(dir, 'skills.db'));
    await db.init();
    const base = {
      skillName: 'demo-skill',
      durationMs: 1,
      success: true,
      source: 'test',
      triggeredBy: 'system' as const,
    };
    await db.insertUsage({ ...base, timestamp: 1_000 });
    await db.insertUsage({ ...base, timestamp: 10_000 });
    expect(await db.pruneUsageBefore(5_000)).toBe(1);
    expect(await db.pruneUsageBefore(5_000)).toBe(0);
    await db.close();
  });
});
