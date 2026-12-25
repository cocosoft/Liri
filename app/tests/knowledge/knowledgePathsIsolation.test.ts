/**
 * 知识库路径/配置运行时解析回归（P2-04）
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { KnowledgeConfig } from '@openliri/knowledge/KnowledgeConfig';
import { knowledgeMonitor } from '@openliri/knowledge/KnowledgeMonitor';
import { writeAuditLog } from '@openliri/knowledge/KnowledgeAuditLogger';

let previousOverride: string | null;
let homeA: string;
let homeB: string;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  homeA = mkdtempSync(join(tmpdir(), 'kb-path-a-'));
  homeB = mkdtempSync(join(tmpdir(), 'kb-path-b-'));
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  rmSync(homeA, { recursive: true, force: true });
  rmSync(homeB, { recursive: true, force: true });
});

describe('知识库配置/监控/审计路径运行时解析', () => {
  it('KnowledgeConfig 保存/加载跟随当前用户目录 override', async () => {
    setUserDataDirOverride(homeA);
    const cfg = new KnowledgeConfig();
    cfg.update({ linter: { staleDays: 7, maxIssues: 10 } });
    await cfg.save();

    expect(existsSync(join(homeA, 'config', 'knowledge.json'))).toBe(true);

    setUserDataDirOverride(homeB);
    const loaded = await KnowledgeConfig.load();
    expect(loaded.linter.staleDays).toBe(90);
  });

  it('KnowledgeMonitor/KnowledgeAuditLogger 写到当前数据目录', async () => {
    setUserDataDirOverride(homeA);
    await knowledgeMonitor.record('test.metric', 1);
    await writeAuditLog({
      timestamp: Date.now(),
      action: 'create',
      target: { title: 't', filePath: 'f' },
      result: 'success',
    });

    expect(existsSync(join(homeA, 'data', 'knowledge', 'metrics.jsonl'))).toBe(
      true
    );
    expect(existsSync(join(homeA, 'data', 'knowledge-audit.log'))).toBe(true);
  });
});
