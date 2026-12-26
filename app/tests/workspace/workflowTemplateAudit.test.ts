/**
 * 工作流模板变更审计（Phase 3 Task 3-2）：
 * JSONL 追加、主体缺省回退 local、变更前后快照保留。
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  buildWorkflowTemplateAuditEntry,
  recordWorkflowTemplateAudit,
} from '@openliri/service/runtime/api/workflowTemplateAudit';

describe('workflowTemplateAudit', () => {
  it('build：actor 缺省回退 local；无 before/after 时不写空键', () => {
    const entry = buildWorkflowTemplateAuditEntry({
      action: 'delete',
      templateId: 'user_1',
      at: '2026-12-26T00:00:00.000Z',
    });
    expect(entry).toEqual({
      action: 'delete',
      templateId: 'user_1',
      actor: 'local',
      at: '2026-12-26T00:00:00.000Z',
    });
  });

  it('record：追加 JSONL 一行，包含 actor 与 before/after', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wf-audit-'));
    const file = join(dir, 'workflow-templates.jsonl');
    try {
      recordWorkflowTemplateAudit(
        {
          action: 'update',
          templateId: 'user_1',
          actor: 'alice',
          before: { name: 'old' },
          after: { name: 'new' },
          at: '2026-12-26T01:02:03.000Z',
        },
        file
      );
      const lines = readFileSync(file, 'utf8').trim().split('\n');
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0])).toEqual({
        action: 'update',
        templateId: 'user_1',
        actor: 'alice',
        at: '2026-12-26T01:02:03.000Z',
        before: { name: 'old' },
        after: { name: 'new' },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
