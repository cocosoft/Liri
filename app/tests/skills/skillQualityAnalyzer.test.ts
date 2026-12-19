/**
 * 2026-12-08（P1-2 续）：会话级技能质量分析回归。
 *
 * 守护：归因窗口（skill 执行 → 下一条 user/message）、工具成功率、
 * 重复调用（返工）识别，以及按技能聚合的平均工具调用数。
 */
import { describe, expect, it } from 'bun:test';

import {
  analyzeSkillSessionQuality,
  readSkillRunName,
} from '@modules/skills/services/SkillQualityAnalyzer';
import type { SkillQualityEvent } from '@modules/skills/services/SkillQualityAnalyzer';

function skillCall(id: string, name: string, op?: string): SkillQualityEvent {
  return {
    type: 'assistant/tool_call',
    data: { toolCallId: id, name: 'skill', args: { op, name } },
  };
}

function toolCall(
  id: string,
  name: string,
  args: Record<string, unknown>
): SkillQualityEvent {
  return {
    type: 'assistant/tool_call',
    data: { toolCallId: id, name, args },
  };
}

function toolResult(id: string, isError = false): SkillQualityEvent {
  return { type: 'tool/result', data: { toolCallId: id, isError } };
}

const USER = (): SkillQualityEvent => ({ type: 'user/message', data: {} });

describe('技能质量分析', () => {
  it('识别执行：op 缺省/run 算执行，view/list 与非 skill 工具不算', () => {
    expect(readSkillRunName('skill', { name: 'a' })).toBe('a');
    expect(readSkillRunName('skill', { op: 'run', name: 'a' })).toBe('a');
    expect(readSkillRunName('skill', { op: 'view', name: 'a' })).toBeNull();
    expect(readSkillRunName('skill', { op: 'list' })).toBeNull();
    expect(readSkillRunName('bash', { name: 'a' })).toBeNull();
  });

  it('归因窗口：统计工具调用/失败/返工，窗口外不计', () => {
    const events: SkillQualityEvent[] = [
      USER(),
      skillCall('s1', 'office-verify'),
      toolResult('s1'),
      toolCall('c1', 'read_file', { path: 'a.md' }),
      toolResult('c1'),
      toolCall('c2', 'bash', { cmd: 'ls' }),
      toolResult('c2', true),
      toolCall('c3', 'bash', { cmd: 'ls' }),
      toolResult('c3'),
      USER(),
      toolCall('c4', 'bash', { cmd: 'ls' }),
    ];

    const report = analyzeSkillSessionQuality('sess-1', events);
    expect(report.sessionId).toBe('sess-1');
    expect(report.invocations).toHaveLength(1);

    const invocation = report.invocations[0]!;
    expect(invocation.skillName).toBe('office-verify');
    expect(invocation.toolCallCount).toBe(3);
    expect(invocation.toolCompletedCount).toBe(3);
    expect(invocation.toolFailureCount).toBe(1);
    expect(invocation.toolSuccessRate).toBeCloseTo(2 / 3, 5);
    expect(invocation.reworkCount).toBe(1);
  });

  it('按技能聚合：平均工具调用数与总体成功率', () => {
    const events: SkillQualityEvent[] = [
      USER(),
      skillCall('s1', 'doc-workflow'),
      toolCall('c1', 'read_file', { path: 'a' }),
      toolResult('c1'),
      USER(),
      skillCall('s2', 'doc-workflow'),
      toolCall('c2', 'write_file', { path: 'b' }),
      toolResult('c2', true),
      toolCall('c3', 'read_file', { path: 'b' }),
      toolResult('c3'),
      USER(),
    ];

    const report = analyzeSkillSessionQuality('sess-2', events);
    expect(report.invocations).toHaveLength(2);
    expect(report.bySkill).toHaveLength(1);

    const aggregate = report.bySkill[0]!;
    expect(aggregate.skillName).toBe('doc-workflow');
    expect(aggregate.invocationCount).toBe(2);
    expect(aggregate.avgToolCalls).toBe(1.5);
    expect(aggregate.toolSuccessRate).toBeCloseTo(2 / 3, 5);
    expect(aggregate.reworkCount).toBe(0);
    // 两次都没有验收动作 ⇒ 未过验收 2 次（2026-12-08）
    expect(aggregate.unverifiedCount).toBe(2);
  });

  it('doc-workflow 未过验收可被识别（missing）', () => {
    const report = analyzeSkillSessionQuality('sess-4', [
      USER(),
      skillCall('s1', 'doc-workflow'),
      toolCall('c1', 'doc_generate', { type: 'pptx' }),
      toolResult('c1'),
      USER(),
    ]);
    expect(report.invocations[0]!.verification).toBe('missing');
    expect(report.invocations[0]!.trigger).toBe('run');
    expect(report.bySkill[0]!.unverifiedCount).toBe(1);
  });

  it('view 驱动的 doc-workflow 也纳入验收识别（trigger=view）', () => {
    const report = analyzeSkillSessionQuality('sess-7', [
      USER(),
      skillCall('s1', 'doc-workflow', 'view'),
      toolCall('c1', 'doc_generate', { type: 'pptx' }),
      toolResult('c1'),
      USER(),
    ]);
    expect(report.invocations).toHaveLength(1);
    expect(report.invocations[0]!.trigger).toBe('view');
    expect(report.invocations[0]!.verification).toBe('missing');
  });

  it('非验收要求技能的 view 不单独计入执行', () => {
    const report = analyzeSkillSessionQuality('sess-8', [
      USER(),
      skillCall('s1', 'office-inventory', 'view'),
      USER(),
    ]);
    expect(report.invocations).toHaveLength(0);
  });

  it('执行验收后标记 ran；非工作流技能为 n/a', () => {
    const report = analyzeSkillSessionQuality('sess-5', [
      USER(),
      skillCall('s1', 'office-generate'),
      toolCall('c1', 'doc_generate', { type: 'pptx' }),
      toolResult('c1'),
      toolCall('c2', 'skill', { op: 'view', name: 'office-verify' }),
      toolResult('c2'),
      USER(),
      skillCall('s2', 'office-verify'),
      USER(),
    ]);
    expect(report.invocations[0]!.verification).toBe('ran');
    expect(report.invocations[1]!.verification).toBe('n/a');
    const aggregate = report.bySkill.find(
      (item) => item.skillName === 'office-generate'
    )!;
    expect(aggregate.unverifiedCount).toBe(0);
  });

  it('bash 验收命令也计入 ran（soffice / officecli 等）', () => {
    const report = analyzeSkillSessionQuality('sess-6', [
      USER(),
      skillCall('s1', 'doc-workflow'),
      toolCall('c1', 'bash', { command: 'soffice --version' }),
      toolResult('c1', true),
      USER(),
    ]);
    expect(report.invocations[0]!.verification).toBe('ran');
    expect(report.bySkill[0]!.unverifiedCount).toBe(0);
  });

  it('渐进式子技能：doc_inspect / document_render / file_convert(pdf) 计入验收', () => {
    const cases = [
      toolCall('c1', 'doc_inspect', { filePath: 'a.docx' }),
      toolCall('c1', 'document_render', { file_path: 'a.docx' }),
      toolCall('c1', 'file_convert', {
        file_path: 'a.docx',
        target_format: 'pdf',
      }),
    ];
    for (const call of cases) {
      const report = analyzeSkillSessionQuality('sess-9', [
        USER(),
        skillCall('s1', 'office-docx'),
        call,
        toolResult('c1'),
        USER(),
      ]);
      expect(report.invocations[0]!.verification).toBe('ran');
      expect(report.bySkill[0]!.unverifiedCount).toBe(0);
    }
  });

  it('渐进式子技能未验收记为 missing（office-xlsx / office-pptx）', () => {
    for (const name of ['office-xlsx', 'office-pptx']) {
      const report = analyzeSkillSessionQuality('sess-10', [
        USER(),
        skillCall('s1', name),
        toolCall('c1', 'doc_generate', { type: 'pptx' }),
        toolResult('c1'),
        USER(),
      ]);
      expect(report.invocations[0]!.verification).toBe('missing');
      expect(report.bySkill[0]!.unverifiedCount).toBe(1);
    }
  });

  it('无工具调用时成功率为 null（不伪造 0）', () => {
    const report = analyzeSkillSessionQuality('sess-3', [
      skillCall('s1', 'office-inventory'),
      USER(),
    ]);
    expect(report.invocations[0]!.toolSuccessRate).toBeNull();
    expect(report.bySkill[0]!.toolSuccessRate).toBeNull();
  });
});
