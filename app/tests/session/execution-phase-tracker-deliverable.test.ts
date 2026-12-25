/**
 * 阶段 3（2026-12-25）：交付物/每轮变更摘要的净变化去重、上限与 oversized 标记。
 */
import { describe, expect, it } from 'bun:test';
import {
  DELIVERABLE_MAX_FILES,
  ExecutionPhaseTracker,
} from '../../../packages/service/src/session/ExecutionPhaseTracker';

function makeTracker(): ExecutionPhaseTracker {
  return new ExecutionPhaseTracker('sess-deliverable', () => {});
}

describe('ExecutionPhaseTracker.buildDeliverableData（阶段 3）', () => {
  it('一轮内多次编辑同一文件只计一条净变化：保留首轮 change/beforeBytes，合并最新 afterBytes/oversized/note', () => {
    const tracker = makeTracker();
    tracker.enter('implementing', '工具执行');
    tracker.addArtifact({
      type: 'report',
      summary: '编辑 a.docx：首次',
      files: ['/out/a.docx'],
      change: 'modified',
      beforeBytes: 100,
      afterBytes: 200,
    });
    tracker.addArtifact({
      type: 'report',
      summary: '编辑 a.docx：再次',
      files: ['/out/a.docx'],
      change: 'added',
      beforeBytes: 200,
      afterBytes: 300,
      oversized: true,
      note: '第二次说明',
    });
    const data = tracker.buildDeliverableData()!;
    expect(data.files).toHaveLength(1);
    expect(data.files[0]).toEqual({
      path: '/out/a.docx',
      change: 'modified',
      status: 'pending',
      oversized: true,
      beforeBytes: 100,
      afterBytes: 300,
      note: '第二次说明',
    });
  });

  it(`文件数上限 ${DELIVERABLE_MAX_FILES}：超出截断并在摘要注明`, () => {
    const tracker = makeTracker();
    tracker.enter('implementing', '工具执行');
    for (let i = 0; i < DELIVERABLE_MAX_FILES + 4; i += 1) {
      tracker.addArtifact({
        type: 'report',
        summary: `产物 ${i}`,
        files: [`/out/f-${i}.docx`],
        change: 'added',
      });
    }
    const data = tracker.buildDeliverableData()!;
    expect(data.files).toHaveLength(DELIVERABLE_MAX_FILES);
    expect(data.files[0]!.path).toBe('/out/f-0.docx');
    expect(data.summary).toContain('另有 4 个文件未列出');
  });

  it('相同摘要去重（避免多工具重复文案刷屏）', () => {
    const tracker = makeTracker();
    tracker.enter('implementing', '工具执行');
    tracker.addArtifact({
      type: 'report',
      summary: '生成 a.docx',
      files: ['/out/a.docx'],
    });
    tracker.addArtifact({
      type: 'report',
      summary: '生成 a.docx',
      files: ['/out/a.docx'],
    });
    const data = tracker.buildDeliverableData()!;
    expect(data.summary).toBe('生成 a.docx');
    expect(data.files).toHaveLength(1);
  });
});
