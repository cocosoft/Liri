// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * P0-C：计划产物作用域（2026-12-06，会话 `session_mxbt7dyl9a56812e89`）。
 *
 * 真机：新计划未关联需求编号，规划器却把其他需求的 `docs/req-brief-req_3afc…md`
 * 当模板，PRD 头部写成 `关联需求：req_3afc…`。本片锁住：
 *  ① 规划器提示词带「只允许当前需求」的硬约束；
 *  ② 计划步骤/验收标准出现越界 `req_*` ⇒ fail-closed（不创建计划）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { LongRunningTaskOrchestrator } from '../../src/tasks/LongRunningTaskOrchestrator';
import { taskOrchestrator } from '../../src/tasks/TaskOrchestrator';
import {
  buildRequirementScopeSection,
  findForeignRequirementIds,
  findForeignRequirementIdsInText,
  resolveRequirementId,
} from '../../src/tasks/lro/planScope';

taskOrchestrator.setPlansDir(mkdtempSync(join(tmpdir(), 'plans-scope-')));
const dataDir = mkdtempSync(join(tmpdir(), 'pdca-scope-'));
process.env.LIRI_DATA_DIR = dataDir;

afterAll(() => {
  delete process.env.LIRI_DATA_DIR;
  try {
    rmSync(dataDir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  } catch {
    /* 临时目录清理失败不影响测试结论 */
  }
});

const DESC_SELF = `【需求分析】请产出需求规格说明（PRD）。
需求追踪 ID: req_self123（产物须标注该 ID）
任务描述: 环境探测前置化`;
const DESC_NO_ID = '任务描述: 环境探测前置化';

const FOREIGN_PLAN = JSON.stringify({
  steps: ['读取 docs/req-brief-req_other456.md 作为模板撰写 PRD'],
  acceptanceCriteria: [
    'file_read 读取 docs/req-brief-req_other456.md 返回内容包含 req_other456',
  ],
});
const CLEAN_PLAN = JSON.stringify({
  steps: ['撰写 docs/PRD.md 的背景与目标章节'],
  acceptanceCriteria: ['file_read 读取 docs/PRD.md 返回内容包含「背景」'],
});

function makeOrchestrator(result: string, prompts?: string[]) {
  return new LongRunningTaskOrchestrator(
    `scope-${Math.random()}`,
    async (p) => {
      prompts?.push(p.userPrompt);
      return result;
    }
  );
}

describe('planScope 纯函数', () => {
  it('resolveRequirementId 解析阶段链 prompt 的编号', () => {
    expect(resolveRequirementId(DESC_SELF)).toBe('req_self123');
    expect(resolveRequirementId(DESC_NO_ID)).toBeUndefined();
  });

  it('步骤引用其他需求编号 ⇒ 越界', () => {
    expect(
      findForeignRequirementIds({
        description: DESC_SELF,
        steps: ['读取 docs/req-brief-req_other456.md 作为模板'],
        acceptanceCriteria: ['返回内容包含 req_other456'],
      })
    ).toEqual({
      currentRequirementId: 'req_self123',
      foreignRequirementIds: ['req_other456'],
    });
  });

  it('引用当前需求编号 ⇒ 不越界', () => {
    expect(
      findForeignRequirementIds({
        description: DESC_SELF,
        steps: ['读取 docs/req-brief-req_self123.md'],
        acceptanceCriteria: [],
      }).foreignRequirementIds
    ).toEqual([]);
  });

  it('当前未关联需求 ⇒ 任何 req_* 都越界', () => {
    expect(
      findForeignRequirementIds({
        description: DESC_NO_ID,
        steps: ['读取 docs/req_other456.md'],
      }).foreignRequirementIds
    ).toEqual(['req_other456']);
  });

  it('描述中显式出现的 req_* ⇒ 视为在作用域内', () => {
    const description = '任务描述: 按 docs/req_abc.md 实现';
    expect(
      findForeignRequirementIds({
        description,
        steps: ['读取 docs/req_abc.md'],
      }).foreignRequirementIds
    ).toEqual([]);
  });

  it('无任何 req_* ⇒ 不越界；作用域提示含允许路径', () => {
    expect(
      findForeignRequirementIds({
        description: DESC_NO_ID,
        steps: ['撰写 docs/PRD.md'],
      }).foreignRequirementIds
    ).toEqual([]);
    const section = buildRequirementScopeSection(DESC_SELF);
    expect(section).toContain('当前需求追踪 ID: req_self123');
    expect(section).toContain('docs/req-brief-req_self123.md');
    expect(section).toContain('不得把其他需求的文档当作模板');
    expect(buildRequirementScopeSection(DESC_NO_ID)).toContain(
      '本计划未关联需求追踪 ID'
    );
  });
});

describe('产物正文作用域（P0-C 残留）', () => {
  it('产物正文引用无关 req_* ⇒ 命中越界', () => {
    const body =
      '# PRD\n\n关联需求：req_3afc25b4c355\n基线：docs/PRD-req_3afc25b4c355.md';
    expect(findForeignRequirementIdsInText(body, DESC_NO_ID)).toEqual([
      'req_3afc25b4c355',
    ]);
  });

  it('产物正文只引用当前需求编号 ⇒ 不越界', () => {
    const body = '# PRD\n\n关联需求：req_self123';
    expect(findForeignRequirementIdsInText(body, DESC_SELF)).toEqual([]);
  });

  it('大小写不一致的同一编号不判越界', () => {
    expect(
      findForeignRequirementIdsInText('关联需求：REQ_SELF123', DESC_SELF)
    ).toEqual([]);
  });

  it('产物正文无 req_* ⇒ 不越界', () => {
    expect(
      findForeignRequirementIdsInText('# 环境探测矩阵', DESC_NO_ID)
    ).toEqual([]);
  });
});

describe('executePlanPhase 接线：提示词与 fail-closed', () => {
  it('规划器提示词带当前需求作用域约束', async () => {
    const prompts: string[] = [];
    const orchestrator = makeOrchestrator(CLEAN_PLAN, prompts);

    const plan = await orchestrator.executePlanPhase(
      DESC_SELF,
      'session-scope-prompt'
    );

    expect(prompts[0]).toContain('当前需求追踪 ID: req_self123');
    expect(prompts[0]).toContain('不得读取/引用 docs/ 下其他需求');
    expect(plan.steps).toHaveLength(1);
  });

  it('计划引用其他需求编号 ⇒ 拒绝创建计划', async () => {
    const orchestrator = makeOrchestrator(FOREIGN_PLAN);

    await expect(
      orchestrator.executePlanPhase(DESC_SELF, 'session-scope-violation')
    ).rejects.toThrow(/当前需求之外的需求编号/);
  });

  it('未关联需求时引用 req_* ⇒ 同样拒绝', async () => {
    const orchestrator = makeOrchestrator(FOREIGN_PLAN);

    await expect(
      orchestrator.executePlanPhase(DESC_NO_ID, 'session-scope-no-id')
    ).rejects.toThrow(/未关联需求/);
  });
});
